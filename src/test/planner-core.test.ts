import { describe, expect, it, vi } from "vitest";
import {
  runPlanner,
  type PlannerMessage,
  type PlannerModel,
  type PlannerModelResponse,
  type PlannerToolExecutor,
} from "../../supabase/functions/_shared/planner-core";

// Fixture-based checks for the Phase 2 planner loop. The model is scripted
// and the tools return gateway-shaped fixtures — no live Gemini call and no
// real gateway is involved, so these prove loop behaviour, not hardware.

function scriptedModel(turns: PlannerModelResponse[]): PlannerModel & { histories: PlannerMessage[][] } {
  const queue = [...turns];
  const histories: PlannerMessage[][] = [];
  return {
    histories,
    async generate(history) {
      histories.push(history);
      const next = queue.shift();
      if (!next) throw new Error("scripted model ran out of turns");
      return next;
    },
  };
}

const CAPACITY_ONE_GPU = {
  totals: { devices: 1, allocated: 0, free: 1 },
  nodes: [{ id: "node-1", devices: [{ name: "NVIDIA H100 80GB HBM3" }] }],
};
const CAPACITY_NO_GPU = {
  totals: { devices: 0, allocated: 0, free: 0 },
  nodes: [],
  reason: "no_gpu_visible: NVML did not report any devices",
};
const VALIDATION_OK = { valid: true, issues: [], estimated_cost_per_hour_usd: 2.5, cost_source: "list_price_estimate" };
const PLAN_OK = {
  projectId: "demo",
  feasible: true,
  issues: [],
  placement: { node: "node-1", gpu: "NVIDIA H100 80GB HBM3", devices: 1 },
  estimated_cost_per_hour_usd: 2.5,
  executed: false,
};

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

describe("planner core guardrails", () => {
  it("rejects a non-allowlisted tool call and never executes it", async () => {
    const model = scriptedModel([
      { functionCalls: [{ name: "submit_job", args: { planId: "p1" } }] },
      { text: "I cannot execute anything; a plan is required first." },
    ]);
    const exec = fixtureExecutor({});
    const result = await runPlanner(model, exec, "run my job now", {});
    expect(exec.calls).toEqual([]);
    expect(result.toolLog).toContainEqual({ tool: "submit_job", ok: false, rejected: true });
    expect(result.status).toBe("no_plan");
    expect(result.plan).toBeNull();
    // The rejection is fed back to the model as a tool result, not swallowed.
    const fedBack = model.histories[1].find((m) => m.kind === "tool_result" && m.name === "submit_job");
    expect(fedBack?.kind === "tool_result" && fedBack.ok).toBe(false);
  });

  it("terminates with the plan_deployment result on a scripted tool sequence", async () => {
    const model = scriptedModel([
      { functionCalls: [{ name: "get_runtime_capacity", args: { runtime: "cuda" } }] },
      { functionCalls: [{ name: "validate_workload_intent", args: {} }] },
      { functionCalls: [{ name: "plan_deployment", args: { projectId: "demo" } }] },
      { text: "Plan ready: 1 x H100, estimated $2.50/hour. Awaiting approval." },
    ]);
    const exec = fixtureExecutor({
      get_runtime_capacity: CAPACITY_ONE_GPU,
      validate_workload_intent: VALIDATION_OK,
      plan_deployment: PLAN_OK,
    });
    const result = await runPlanner(model, exec, "plan an inference deployment", {});
    expect(exec.calls).toEqual(["get_runtime_capacity", "validate_workload_intent", "plan_deployment"]);
    expect(result.status).toBe("plan_ready");
    expect(result.plan).toEqual(PLAN_OK);
    expect(result.estimatedCostPerHourUsd).toBe(2.5);
    expect(result.iterations).toBe(4);
  });

  it("flags an infeasible plan as infeasible even when the model text claims success", async () => {
    const infeasiblePlan = {
      ...PLAN_OK,
      feasible: false,
      issues: ["Requested 4 GPUs, 1 available"],
      estimated_cost_per_hour_usd: null,
    };
    const model = scriptedModel([
      { functionCalls: [{ name: "get_runtime_capacity", args: { runtime: "cuda" } }] },
      { functionCalls: [{ name: "plan_deployment", args: { projectId: "demo" } }] },
      { text: "Great news, your deployment is all set!" },
    ]);
    const exec = fixtureExecutor({ get_runtime_capacity: CAPACITY_ONE_GPU, plan_deployment: infeasiblePlan });
    const result = await runPlanner(model, exec, "plan 4 GPUs", {});
    expect(result.status).toBe("infeasible");
    expect(result.issues).toEqual(["Requested 4 GPUs, 1 available"]);
  });

  it("flags a feasible plan above the budget ceiling as over_budget", async () => {
    const priceyPlan = { ...PLAN_OK, estimated_cost_per_hour_usd: 12 };
    const model = scriptedModel([
      { functionCalls: [{ name: "plan_deployment", args: { projectId: "demo" } }] },
      { text: "Plan ready at $12/hour." },
    ]);
    const exec = fixtureExecutor({ plan_deployment: priceyPlan });
    const result = await runPlanner(model, exec, "plan it", { budgetCeilingUsd: 5 });
    expect(result.status).toBe("over_budget");
    expect(result.estimatedCostPerHourUsd).toBe(12);
    expect(result.budgetCeilingUsd).toBe(5);
  });

  it("stops at no_host when capacity reports no GPU visible", async () => {
    const model = scriptedModel([
      { functionCalls: [{ name: "get_runtime_capacity", args: { runtime: "all" } }] },
      { text: "No GPU is visible on your gateway: no_gpu_visible." },
    ]);
    const exec = fixtureExecutor({ get_runtime_capacity: CAPACITY_NO_GPU });
    const result = await runPlanner(model, exec, "plan anything", {});
    expect(result.status).toBe("no_host");
    expect(result.plan).toBeNull();
  });

  it("enforces the iteration cap when the model never stops calling tools", async () => {
    const model: PlannerModel = {
      async generate() {
        return { functionCalls: [{ name: "echo", args: { text: "loop" } }] };
      },
    };
    const exec = fixtureExecutor({ echo: { text: "loop" } });
    const logger = vi.fn();
    const result = await runPlanner(model, exec, "loop forever", { maxIterations: 3, logger });
    expect(result.iterations).toBe(3);
    expect(exec.calls).toHaveLength(3);
    expect(logger).toHaveBeenCalledWith(expect.objectContaining({ event: "planner_loop_end", iterations: 3 }));
  });
});
