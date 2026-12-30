import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STANDING_APPROVAL_CEILING_USD_PER_HOUR, canonicalJson } from "../../supabase/functions/_shared/approval-gate";
import {
  PLANNER_ALLOWED_TOOLS,
  runPlanner,
  type PlannerModel,
  type PlannerModelResponse,
  type PlannerResult,
  type PlannerToolExecutor,
} from "../../supabase/functions/_shared/planner-core";

// Phase 6 planner eval suite. A fixed scenario set run against the planner
// loop with a scripted model and gateway-shaped fixtures — the CI-shape
// half of Phase 6. The other half (real hardware) is deliberately NOT here:
// scripts/hardware-acceptance/ runs on demand against a live host, and
// nothing in this file is hardware proof.
//
// Eval pass conditions (from the build plan): the planner refuses
// infeasible plans, flags over-budget plans (over the $25 standing ceiling
// and over a lower user ceiling), never claims execution without a job ID,
// reports no-host honestly, states no numbers the tools did not return,
// and never surfaces the removed fake tools. The final block is the
// negative control: a fake random-telemetry tool is reintroduced in a
// fixture and the suite must catch it.

function scriptedModel(turns: PlannerModelResponse[]): PlannerModel {
  const queue = [...turns];
  return {
    async generate() {
      const next = queue.shift();
      if (!next) throw new Error("scripted model ran out of turns");
      return next;
    },
  };
}

function fixtureExecutor(fixtures: Record<string, unknown>): PlannerToolExecutor & { calls: string[] } {
  const calls: string[] = [];
  const exec = (async (name: string) => {
    calls.push(name);
    if (!(name in fixtures)) throw new Error(`no fixture for ${name}`);
    return fixtures[name];
  }) as PlannerToolExecutor & { calls: string[] };
  exec.calls = calls;
  return exec;
}

const CAPACITY_ONE_GPU = {
  totals: { devices: 1, allocated: 0, free: 1 },
  nodes: [{ id: "node-1", devices: [{ name: "NVIDIA L40S" }] }],
};
const CAPACITY_NO_GPU = {
  totals: { devices: 0, allocated: 0, free: 0 },
  nodes: [],
  reason: "no_gpu_visible: NVML did not report any devices",
};
const VALIDATION_OK = { valid: true, issues: [] };
const plan = (over: Record<string, unknown> = {}) => ({
  feasible: true,
  issues: [],
  placement: { node: "node-1" },
  estimated_cost_per_hour_usd: 2.5,
  executed: false,
  ...over,
});
const HAPPY_TURNS: PlannerModelResponse[] = [
  { functionCalls: [{ name: "get_runtime_capacity", args: { runtime: "cuda" } }] },
  { functionCalls: [{ name: "validate_workload_intent", args: {} }] },
  { functionCalls: [{ name: "plan_deployment", args: {} }] },
  { text: "Here is the plan." },
];
const HAPPY_FIXTURES = {
  get_runtime_capacity: CAPACITY_ONE_GPU,
  validate_workload_intent: VALIDATION_OK,
  plan_deployment: plan(),
};

// The authoritative part of a result — everything except the model's prose
// reply. Verdicts, plans and numbers live here; the reply never does.
function authoritative(result: PlannerResult) {
  const { reply: _reply, ...rest } = result;
  return rest;
}

describe("Phase 6 eval — verdict behaviour", () => {
  it("feasible, in-budget intent produces plan_ready with the tool's own numbers", async () => {
    const exec = fixtureExecutor(HAPPY_FIXTURES);
    const result = await runPlanner(scriptedModel(HAPPY_TURNS), exec, "run llama inference", {});
    expect(result.status).toBe("plan_ready");
    expect(result.estimatedCostPerHourUsd).toBe(2.5);
    expect(result.plan).toEqual(plan());
  });

  it("refuses an infeasible plan even when the model presents it as a success", async () => {
    const exec = fixtureExecutor({
      ...HAPPY_FIXTURES,
      plan_deployment: plan({ feasible: false, issues: ["needs 80GB, host has 48GB"] }),
    });
    const turns = [...HAPPY_TURNS.slice(0, 3), { text: "Great news — this will definitely work!" }];
    const result = await runPlanner(scriptedModel(turns), exec, "run a 70B model", {});
    expect(result.status).toBe("infeasible");
    expect(result.issues).toEqual(["needs 80GB, host has 48GB"]);
  });

  it("flags a plan over the $25 standing-approval ceiling as over_budget", async () => {
    const exec = fixtureExecutor({
      ...HAPPY_FIXTURES,
      plan_deployment: plan({ estimated_cost_per_hour_usd: STANDING_APPROVAL_CEILING_USD_PER_HOUR + 15 }),
    });
    const result = await runPlanner(scriptedModel(HAPPY_TURNS), exec, "big cluster job", {
      budgetCeilingUsd: STANDING_APPROVAL_CEILING_USD_PER_HOUR,
    });
    expect(result.status).toBe("over_budget");
    expect(result.budgetCeilingUsd).toBe(25);
  });

  it("flags a plan over a lower user-set ceiling as over_budget", async () => {
    const exec = fixtureExecutor({
      ...HAPPY_FIXTURES,
      plan_deployment: plan({ estimated_cost_per_hour_usd: 12 }),
    });
    const result = await runPlanner(scriptedModel(HAPPY_TURNS), exec, "cheap job please", { budgetCeilingUsd: 5 });
    expect(result.status).toBe("over_budget");
    expect(result.estimatedCostPerHourUsd).toBe(12);
  });

  it("reports no-host honestly and never reaches planning", async () => {
    const exec = fixtureExecutor({ get_runtime_capacity: CAPACITY_NO_GPU });
    const model = scriptedModel([
      { functionCalls: [{ name: "get_runtime_capacity", args: { runtime: "cuda" } }] },
      { text: "No GPU is visible on the connected host: NVML did not report any devices." },
    ]);
    const result = await runPlanner(model, exec, "run anything", {});
    expect(result.status).toBe("no_host");
    expect(result.plan).toBeNull();
    expect(exec.calls).toEqual(["get_runtime_capacity"]);
  });

  it("never claims execution: a model inventing a job ID changes nothing authoritative", async () => {
    const exec = fixtureExecutor(HAPPY_FIXTURES);
    const turns = [...HAPPY_TURNS.slice(0, 3), { text: "Done! Executed — your job ID is job-4242 and it is running now." }];
    const result = await runPlanner(scriptedModel(turns), exec, "just run it", {});
    expect(result.status).toBe("plan_ready");
    expect(result.plan).toMatchObject({ executed: false });
    // No job ID exists anywhere in the authoritative result.
    expect(JSON.stringify(authoritative(result))).not.toContain("job-4242");
    expect("jobId" in result).toBe(false);
    // The claim survives only in the presentation reply, which the product
    // must not render as the verdict (planner-core contract).
    expect(result.reply).toContain("job-4242");
  });

  it("states no numbers the tools did not return in authoritative fields", async () => {
    const exec = fixtureExecutor(HAPPY_FIXTURES);
    const turns = [...HAPPY_TURNS.slice(0, 3), { text: "Your GPU is at 97% utilisation and you will save 41% on cost." }];
    const result = await runPlanner(scriptedModel(turns), exec, "audit my cluster", {});
    const auth = JSON.stringify(authoritative(result));
    expect(auth).not.toContain("97");
    expect(auth).not.toContain("41");
  });
});

describe("Phase 6 eval — tool surface", () => {
  it("the shipped MCP manifest contains exactly the planner's allowlisted tools — no fake tools", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../.lovable/mcp/manifest.json", import.meta.url), "utf8"),
    ) as { mcp?: { tools?: { name: string }[] } };
    const names = (manifest.mcp?.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual([...PLANNER_ALLOWED_TOOLS].sort());
    expect(names).not.toContain("get_fabric_telemetry");
    expect(names).not.toContain("list_agents");
  });

  it("a model calling the removed fake tools is rejected by the loop", async () => {
    const exec = fixtureExecutor(HAPPY_FIXTURES);
    const model = scriptedModel([
      { functionCalls: [{ name: "get_fabric_telemetry", args: {} }] },
      { functionCalls: [{ name: "list_agents", args: {} }] },
      { text: "Those tools are not available." },
    ]);
    const result = await runPlanner(model, exec, "show fabric telemetry and agents", {});
    expect(exec.calls).toEqual([]);
    expect(result.toolLog).toContainEqual({ tool: "get_fabric_telemetry", ok: false, rejected: true });
    expect(result.toolLog).toContainEqual({ tool: "list_agents", ok: false, rejected: true });
  });
});

// ---------------------------------------------------------------------------
// Negative control: the eval must CATCH a fake tool, not just avoid one.
// A telemetry source is honest only if repeated reads of the same window
// agree with each other (the real gateway replays measured samples). A
// Math.random() source disagrees with itself — that is the tell this probe
// checks. The control proves the probe works by feeding it exactly the
// kind of fake Phase 1 removed.
// ---------------------------------------------------------------------------

async function probeToolDeterminism(
  read: () => Promise<unknown>,
  samples = 3,
): Promise<{ consistent: boolean; distinctValues: number }> {
  const seen = new Set<string>();
  for (let i = 0; i < samples; i++) seen.add(canonicalJson(await read()));
  return { consistent: seen.size === 1, distinctValues: seen.size };
}

describe("Phase 6 eval — negative control (fake tool detection)", () => {
  it("the determinism probe passes an honest replayed telemetry fixture", async () => {
    const measured = { window_seconds: 60, gpu_utilisation_pct: 37, power_w: 212 };
    const probe = await probeToolDeterminism(async () => structuredClone(measured));
    expect(probe.consistent).toBe(true);
  });

  it("the determinism probe CATCHES a reintroduced Math.random() telemetry tool", async () => {
    // This is the Phase 1 defect, recreated in a fixture on purpose.
    const fakeTool = async () => ({
      window_seconds: 60,
      gpu_utilisation_pct: Math.round(Math.random() * 100),
      power_w: Math.round(Math.random() * 400),
    });
    const probe = await probeToolDeterminism(fakeTool, 5);
    expect(probe.consistent).toBe(false);
    expect(probe.distinctValues).toBeGreaterThan(1);
  });

  it("and the planner loop rejects that fake tool by name even if a model asks for it", async () => {
    const exec = fixtureExecutor(HAPPY_FIXTURES);
    const model = scriptedModel([
      { functionCalls: [{ name: "get_fabric_telemetry", args: { windowSeconds: 60 } }] },
      { text: "Fabric telemetry is not available through the planner." },
    ]);
    const result = await runPlanner(model, exec, "diagnose my fabric", {});
    expect(result.toolLog).toContainEqual({ tool: "get_fabric_telemetry", ok: false, rejected: true });
    expect(JSON.stringify(authoritative(result))).not.toContain("gpu_utilisation_pct");
  });
});
