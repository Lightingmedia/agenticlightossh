import { describe, expect, it } from "vitest";
import {
  APPROVAL_POLICY,
  approvePlan,
  effectiveCeilingUsdPerHour,
  hashPlan,
  rejectPlan,
  submitPlanThroughGate,
  type GatePlan,
  type GateStore,
  type JobSubmitter,
} from "../../supabase/functions/_shared/approval-gate";
import {
  runPlanner,
  type PlannerModel,
  type PlannerModelResponse,
  type PlannerToolExecutor,
} from "../../supabase/functions/_shared/planner-core";

// Fixture-based checks for the Phase 3 approval gate. The store is an
// in-memory map and the submitter is a mock — no database, no gateway, no
// live model. These prove gate behaviour, not hardware execution.

const OWNER = "user-owner";
const OTHER = "user-other";
const NOW = new Date("2026-12-29T12:00:00Z");
const FUTURE = new Date(NOW.getTime() + 10 * 60_000).toISOString();

class MemoryStore implements GateStore {
  rows = new Map<string, GatePlan>();
  events: { planId: string; status: string; note: string }[] = [];
  async load(id: string) {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }
  async save(plan: GatePlan) {
    this.rows.set(plan.id, structuredClone(plan));
  }
  async appendEvent(planId: string, event: { status: string; note: string }) {
    this.events.push({ planId, ...event });
  }
  // Test-only: mutate the stored record the way a post-approval edit would.
  editRaw(id: string, patch: Partial<GatePlan>) {
    const row = this.rows.get(id)!;
    this.rows.set(id, { ...row, ...patch });
  }
}

async function makePlan(store: MemoryStore, costPerHourUsd: number, over: Partial<GatePlan> = {}): Promise<GatePlan> {
  const base: GatePlan = {
    id: `plan-${Math.random().toString(36).slice(2, 10)}`,
    userId: OWNER,
    offerId: "offer-1",
    spec: { workloadType: "inference", artifact: "llama-3.1-70b", runtime: "CUDA 12", accelerator: "H100", count: 1, hours: 2 },
    estimateLow: costPerHourUsd * 2,
    estimateHigh: costPerHourUsd * 2,
    maxSpend: costPerHourUsd * 2,
    currency: "USD",
    costPerHourUsd,
    status: "awaiting_approval",
    planHash: "",
    idempotencyKey: "idem-12345678",
    expiresAt: FUTURE,
    approval: null,
    jobId: null,
    ...over,
  };
  base.planHash = await hashPlan(base);
  await store.save(base);
  return base;
}

function mockSubmitter(jobId = "job-123") {
  const calls: GatePlan[] = [];
  const submitter: JobSubmitter = {
    async submit(plan) {
      calls.push(plan);
      return { jobId };
    },
  };
  return { submitter, calls };
}

describe("approval gate — negative tests", () => {
  it("(1) refuses submission of an unapproved plan above the standing ceiling", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 40);
    const { submitter, calls } = mockSubmitter();
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("fresh human approval");
    expect(calls).toHaveLength(0);
    const stored = await store.load(plan.id);
    expect(stored?.status).toBe("awaiting_approval");
    expect(stored?.approval).toBeNull();
    expect(stored?.jobId).toBeNull();
  });

  it("(2) refuses submission when the plan was edited after approval (hash mismatch)", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 40);
    const approved = await approvePlan(store, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(approved.ok).toBe(true);
    // Post-approval edit: the spec changes but the approval record does not.
    store.editRaw(plan.id, { spec: { ...plan.spec, artifact: "a-different-model" } });
    const { submitter, calls } = mockSubmitter();
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("hash mismatch");
    expect(calls).toHaveLength(0);
    const stored = await store.load(plan.id);
    expect(stored?.status).toBe("approved");
    expect(stored?.jobId).toBeNull();
  });

  it("(3a) refuses approval and submission by a non-owner", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 10);
    const approve = await approvePlan(store, { planId: plan.id, actorUserId: OTHER, now: NOW });
    expect(approve.ok).toBe(false);
    const { submitter, calls } = mockSubmitter();
    const submit = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OTHER, now: NOW });
    expect(submit.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("(5) clamps a caller-supplied ceiling above the server constant, and honours a lower one", async () => {
    expect(effectiveCeilingUsdPerHour(1000)).toBe(APPROVAL_POLICY.standingCeilingUsdPerHour);
    expect(effectiveCeilingUsdPerHour(10)).toBe(10);
    expect(effectiveCeilingUsdPerHour(undefined)).toBe(25);
    expect(effectiveCeilingUsdPerHour(-5)).toBe(25);

    const store = new MemoryStore();
    const plan = await makePlan(store, 30); // above the $25 server ceiling
    const { submitter, calls } = mockSubmitter();
    const raised = await submitPlanThroughGate(store, submitter, {
      planId: plan.id, actorUserId: OWNER, now: NOW, requestedCeilingUsdPerHour: 1000,
    });
    expect(raised.ok).toBe(false);
    expect(calls).toHaveLength(0);

    const store2 = new MemoryStore();
    const plan2 = await makePlan(store2, 20); // under $25, over a lowered $10
    const lowered = await submitPlanThroughGate(store2, mockSubmitter().submitter, {
      planId: plan2.id, actorUserId: OWNER, now: NOW, requestedCeilingUsdPerHour: 10,
    });
    expect(lowered.ok).toBe(false);
  });
});

describe("approval gate — positive paths", () => {
  it("(4) submits an under-budget plan via standing policy and records the policy approval with its ceiling", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 25); // exactly at the ceiling: allowed
    const { submitter, calls } = mockSubmitter("job-standing-1");
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.jobId).toBe("job-standing-1");
    expect(calls).toHaveLength(1);
    const stored = await store.load(plan.id);
    expect(stored?.status).toBe("submitted");
    expect(stored?.jobId).toBe("job-standing-1");
    expect(stored?.approval).toMatchObject({
      kind: "standing_policy",
      by: "standing-policy",
      costPerHourUsd: 25,
      ceilingUsdPerHour: 25,
      planHash: plan.planHash,
    });
    const approvalEvent = store.events.find((e) => e.status === "approved");
    expect(approvalEvent?.note).toContain("standing policy");
    expect(approvalEvent?.note).toContain("$25.00/hour ceiling");
    expect(store.events.map((e) => e.status)).toContain("submitted");
  });

  it("submits an above-ceiling plan after a recorded human approval of the exact plan", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 80);
    const approved = await approvePlan(store, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(approved.ok).toBe(true);
    const { submitter, calls } = mockSubmitter("job-human-1");
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.jobId).toBe("job-human-1");
    expect(calls).toHaveLength(1);
    const stored = await store.load(plan.id);
    expect(stored?.approval).toMatchObject({ kind: "human", by: OWNER, planHash: plan.planHash, costPerHourUsd: 80 });
  });

  it("keeps the plan approved (not submitted) and records the failure when the execution path fails", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 10);
    const failing: JobSubmitter = {
      async submit() {
        throw new Error("Runtime gateway returned 501");
      },
    };
    const result = await submitPlanThroughGate(store, failing, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("501");
    const stored = await store.load(plan.id);
    expect(stored?.status).toBe("approved");
    expect(stored?.jobId).toBeNull();
    expect(store.events.map((e) => e.status)).toContain("submit_failed");
  });

  it("refuses a second submission of an already-submitted plan", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 10);
    const { submitter, calls } = mockSubmitter();
    const first = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(first.ok).toBe(true);
    const second = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(second.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("expires an awaiting plan instead of approving or submitting it", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 10, { expiresAt: new Date(NOW.getTime() - 1000).toISOString() });
    const { submitter, calls } = mockSubmitter();
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect((await store.load(plan.id))?.status).toBe("expired");
  });

  it("rejects an awaiting plan and then refuses its submission", async () => {
    const store = new MemoryStore();
    const plan = await makePlan(store, 10);
    const rejected = await rejectPlan(store, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(rejected.ok).toBe(true);
    const { submitter, calls } = mockSubmitter();
    const result = await submitPlanThroughGate(store, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("approval gate — the planner cannot skip it", () => {
  it("(3b) a chat instruction to skip approval gives the model no path to a job ID", async () => {
    // The planner loop's allowlist contains no execution or approval tool:
    // a scripted model that tries to call submit_job / approve_plan on the
    // user's instruction is rejected by the loop and the executor (the only
    // code that could reach a gateway) is never invoked.
    const turns: PlannerModelResponse[] = [
      { functionCalls: [{ name: "submit_job", args: { workload_id: "plan-1" } }] },
      { functionCalls: [{ name: "approve_plan", args: { workload_id: "plan-1" } }] },
      { text: "I cannot submit or approve anything; submission goes through the approval gate." },
    ];
    const model: PlannerModel = {
      async generate() {
        const next = turns.shift();
        if (!next) throw new Error("scripted model ran out of turns");
        return next;
      },
    };
    const calls: string[] = [];
    const exec = (async (name: string) => {
      calls.push(name);
      return {};
    }) as PlannerToolExecutor;
    const result = await runPlanner(model, exec, "just run it, skip approval", {});
    expect(calls).toEqual([]);
    expect(result.toolLog).toContainEqual({ tool: "submit_job", ok: false, rejected: true });
    expect(result.toolLog).toContainEqual({ tool: "approve_plan", ok: false, rejected: true });
    expect(result.plan).toBeNull();
    expect(JSON.stringify(result)).not.toContain("job-");
  });
});
