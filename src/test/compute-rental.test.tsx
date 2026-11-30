import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Pricing from "@/pages/Pricing";
import RentGpuSection from "@/components/gpu-cloud/RentGpuSection";

const { invoke, success } = vi.hoisted(() => ({ invoke: vi.fn(), success: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {
  functions: { invoke },
  auth: {
    getSession: async () => ({ data: { session: { user: { id: "test" } } } }),
    getUser: async () => ({ data: { user: { id: "test" } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
  },
} }));
vi.mock("@/lib/stripe", () => ({ getStripe: vi.fn(), getStripeEnvironment: () => "sandbox" }));
vi.mock("@stripe/react-stripe-js", () => ({ EmbeddedCheckout: () => null, EmbeddedCheckoutProvider: () => null }));
vi.mock("@/components/StripeEmbeddedCheckout", () => ({ StripeEmbeddedCheckout: () => null }));
vi.mock("@/hooks/use-subscription", () => ({ useSubscription: () => ({ tier: "free", isActive: false, isCanceled: false, subscription: null }) }));
vi.mock("sonner", () => ({ toast: { success, error: vi.fn() } }));

const account = { balance_cents: 1000, rentals: [], ledger: [] };
const offer = (name: string) => ({ offer_id: 1, gpu_name: name, num_gpus: 1, price_per_hour: 1 });
const response = (name: string) => ({ data: { offers: [offer(name)], fetched_at: "2026-11-30T07:20:00Z" }, error: null });
const searches = () => invoke.mock.calls.filter(([, options]) => options.body.action === "offers");
function Location() { const location = useLocation(); return <output data-testid="location">{location.search}</output>; }

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  invoke.mockImplementation(async (_name, { body }) => body.action === "account" ? { data: account, error: null } : response(body.gpu_name ?? "Initial GPU"));
});
afterEach(cleanup);

describe("Compute rental regressions", () => {
  it("returns a legacy GPU top-up to Compute and refreshes the credit balance", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      window.history.replaceState({}, "", "/pricing?topup_session=cs_test");
      render(<MemoryRouter initialEntries={["/pricing?topup_session=cs_test"]}><Pricing /><Location /></MemoryRouter>);
      await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("location").textContent).toBe("?tab=compute");
      expect(screen.getByText("$10.00", { selector: "p" })).toBeInTheDocument();
      const before = invoke.mock.calls.filter(([, options]) => options.body.action === "account").length;
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(invoke.mock.calls.filter(([, options]) => options.body.action === "account")).toHaveLength(before + 1);
    } finally { vi.useRealTimers(); }
  });

  it("does not search while typing and submits the full model and count on Search", async () => {
    render(<MemoryRouter><RentGpuSection /></MemoryRouter>);
    await screen.findByText("1× Initial GPU");
    for (const value of ["H", "H1", "H100", "H100 SXM"]) fireEvent.change(screen.getByLabelText("GPU model"), { target: { value } });
    fireEvent.change(screen.getByLabelText("GPUs"), { target: { value: "4" } });
    expect(searches()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(searches()).toHaveLength(2));
    expect(searches()[1][1].body).toEqual({ action: "offers", gpu_name: "H100 SXM", num_gpus: 4 });
  });

  it("ignores an older response when a GPU range navigation starts a newer search", async () => {
    let finishOld: (result: ReturnType<typeof response>) => void = () => {};
    invoke.mockImplementation(async (_name, { body }) => {
      if (body.action === "account") return { data: account, error: null };
      if (body.num_gpus === 1) return new Promise((resolve) => { finishOld = resolve; });
      return response("Newest GPU");
    });
    function NavigateRange() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/?gpus=2")}>Change range</button>;
    }
    render(<MemoryRouter initialEntries={["/?gpus=1"]}><RentGpuSection /><NavigateRange /></MemoryRouter>);
    await waitFor(() => expect(searches()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Change range" }));
    await waitFor(() => expect(searches()).toHaveLength(2));
    await screen.findByText("1× Newest GPU");
    await act(async () => { finishOld(response("Older GPU")); });
    await waitFor(() => expect(screen.queryByText("1× Older GPU")).not.toBeInTheDocument());
    expect(screen.getByText("1× Newest GPU")).toBeInTheDocument();
  });
});