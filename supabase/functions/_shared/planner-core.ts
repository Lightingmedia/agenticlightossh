// LightOS planner core (Phase 2): a server-side agent loop whose only job is
// to turn a user's intent into a validated, costed PLAN. It cannot execute
// anything. Execution lives behind the Phase 3 approval gate
// (_shared/approval-gate.ts, enforced in exchange-api), which the loop has
// no route to — so no execution tool is on the allowlist below, and the
// loop enforces that allowlist in code: a tool call the model invents is
// rejected and logged, never executed.
//
// This module is deliberately dependency-free and provider-agnostic. The edge
// function (supabase/functions/agent-planner) injects a Gemini-backed model
// adapter and tool executors that call the runtime gateway through
// _shared/runtime-gateway.ts (gatewayFetch), so the gateway token never
// reaches the model and entitlements stay enforced server-side. Tests inject
// scripted fixtures instead — see src/test/planner-core.test.ts.

export const PLANNER_ALLOWED_TOOLS = [
  "echo",
  "get_runtime_capacity",
  "get_fabric_state",
  "validate_workload_intent",
  "plan_deployment",
  "list_compute_providers",
] as const;

export type PlannerToolName = (typeof PLANNER_ALLOWED_TOOLS)[number];

export function isPlannerTool(name: string): name is PlannerToolName {
  return (PLANNER_ALLOWED_TOOLS as readonly string[]).includes(name);
}

export interface PlannerFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export type PlannerMessage =
  | { kind: "user"; text: string }
  | { kind: "model"; text?: string; functionCalls?: PlannerFunctionCall[] }
  | { kind: "tool_result"; name: string; ok: boolean; result: unknown };

export interface PlannerModelResponse {
  functionCalls?: PlannerFunctionCall[];
  text?: string;
}

// The model adapter translates PlannerMessage history into the provider's
// native format and one model turn back into this shape.
export interface PlannerModel {
  generate(history: PlannerMessage[]): Promise<PlannerModelResponse>;
}

export type PlannerToolExecutor = (
  name: PlannerToolName,
  args: Record<string, unknown>,
) => Promise<unknown>;

export type PlannerLogEvent =
  | { event: "planner_tool_call"; tool: string }
  | { event: "planner_tool_result"; tool: string; ok: boolean }
  | { event: "planner_tool_rejected"; tool: string; reason: string }
  | { event: "planner_verdict"; status: PlannerStatus }
  | { event: "planner_loop_end"; status: PlannerStatus; iterations: number };

export type PlannerStatus =
  | "plan_ready"
  | "infeasible"
  | "over_budget"
  | "no_host"
  | "no_plan";

export interface PlannerToolLogEntry {
  tool: string;
  ok: boolean;
  rejected?: boolean;
}

export interface PlannerResult {
  status: PlannerStatus;
  // The exact object plan_deployment returned, or null when no plan exists.
  // The verdict fields below are computed here, in code, from tool results —
  // never taken from the model's prose.
  plan: Record<string, unknown> | null;
  validation: Record<string, unknown> | null;
  issues: string[];
  estimatedCostPerHourUsd: number | null;
  budgetCeilingUsd: number | null;
  // Model-written summary. It is presentation only; status/plan/issues are
  // authoritative and are what a UI must render as the verdict.
  reply: string;
  toolLog: PlannerToolLogEntry[];
  iterations: number;
}

export interface PlannerOptions {
  maxIterations?: number;
  // The user's budget ceiling for this plan, USD/hour. When the plan tool
  // returns a higher estimated cost, the verdict is over_budget and the plan
  // is surfaced as such — the loop never presents it as feasible.
  budgetCeilingUsd?: number | null;
  logger?: (event: PlannerLogEvent) => void;
}

export const PLANNER_SYSTEM_INSTRUCTIONS = `You are the LightOS planner. You turn a user's workload intent into a validated, costed deployment PLAN by calling tools. You cannot execute anything: there is no execution tool available to you, and execution requires a separate human approval step that happens outside this conversation.

Required order:
1. Call get_runtime_capacity first to see what hardware is actually visible.
2. Call validate_workload_intent with the user's constrained intent.
3. Call plan_deployment to produce the plan.
You may also call get_fabric_state or list_compute_providers when they help interpret capacity or providers.

Hard rules:
- State numbers ONLY from tool results. Never estimate, round into existence, or carry over a number from training data or from the user's message.
- If get_runtime_capacity shows no GPU visible (devices = 0 or a reason is returned), report that reason and stop. Do not produce a plan.
- Never claim anything was executed, submitted, deployed, or scheduled. Never invent a job ID. Your output is a plan awaiting human approval.
- Never state energy or cost savings figures. If you mention the LightOS utilisation figure at all, present it exactly as "a claimed 20-30% utilisation gain (a claim, not a measured result)".
- If validation returns issues or plan_deployment returns feasible: false, present the plan as infeasible and list the issues verbatim. Do not negotiate the constraints down or reframe an infeasible plan as feasible.
- Keep the final summary short and tied to the tool results: placement, estimated cost per hour as returned, and the issues list if any.`;

const DEFAULT_MAX_ITERATIONS = 8;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringIssues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function capacityHasNoGpu(result: unknown): boolean {
  const rec = asRecord(result);
  if (!rec) return false;
  const totals = asRecord(rec.totals);
  if (totals && numberOrNull(totals.devices) === 0) return true;
  return typeof rec.reason === "string" && rec.reason.length > 0 && (!totals || numberOrNull(totals.devices) === 0);
}

export async function runPlanner(
  model: PlannerModel,
  executeTool: PlannerToolExecutor,
  userText: string,
  options: PlannerOptions = {},
): Promise<PlannerResult> {
  const maxIterations = Math.max(1, Math.min(32, options.maxIterations ?? DEFAULT_MAX_ITERATIONS));
  const budgetCeilingUsd = options.budgetCeilingUsd ?? null;
  const log = options.logger ?? (() => {});
  const history: PlannerMessage[] = [{ kind: "user", text: userText }];
  const toolLog: PlannerToolLogEntry[] = [];

  let plan: Record<string, unknown> | null = null;
  let validation: Record<string, unknown> | null = null;
  let sawCapacity = false;
  let capacityEmpty = false;
  let modelText = "";
  let iterations = 0;

  const finalize = (): PlannerResult => {
    let status: PlannerStatus;
    let issues: string[] = [];
    let cost: number | null = null;
    if (plan) {
      issues = stringIssues(plan.issues);
      cost = numberOrNull(plan.estimated_cost_per_hour_usd);
      if (plan.feasible !== true) {
        status = "infeasible";
      } else if (budgetCeilingUsd !== null && cost !== null && cost > budgetCeilingUsd) {
        status = "over_budget";
      } else {
        status = "plan_ready";
      }
    } else if (validation && validation.valid !== true) {
      status = "infeasible";
      issues = stringIssues(validation.issues);
      cost = numberOrNull(validation.estimated_cost_per_hour_usd);
    } else if (sawCapacity && capacityEmpty) {
      status = "no_host";
    } else {
      status = "no_plan";
    }
    log({ event: "planner_verdict", status });
    log({ event: "planner_loop_end", status, iterations });
    return {
      status,
      plan,
      validation,
      issues,
      estimatedCostPerHourUsd: cost,
      budgetCeilingUsd,
      reply: modelText,
      toolLog,
      iterations,
    };
  };

  while (iterations < maxIterations) {
    iterations++;
    const response = await model.generate(history);
    const calls = response.functionCalls ?? [];
    if (calls.length === 0) {
      modelText = response.text ?? "";
      history.push({ kind: "model", text: modelText });
      break;
    }
    history.push({ kind: "model", functionCalls: calls });
    for (const call of calls) {
      if (!isPlannerTool(call.name)) {
        // Guardrail, enforced here rather than in the prompt: unknown or
        // execution tool calls are rejected and logged, never executed.
        log({ event: "planner_tool_rejected", tool: call.name, reason: "not_on_allowlist" });
        toolLog.push({ tool: call.name, ok: false, rejected: true });
        history.push({
          kind: "tool_result",
          name: call.name,
          ok: false,
          result: {
            error:
              `Tool "${call.name}" is not available to the LightOS planner. ` +
              "The planner is plan-only: execution requires a separate human approval step. " +
              `Available tools: ${PLANNER_ALLOWED_TOOLS.join(", ")}.`,
          },
        });
        continue;
      }
      log({ event: "planner_tool_call", tool: call.name });
      let ok = true;
      let result: unknown;
      try {
        result = await executeTool(call.name, call.args ?? {});
      } catch (e) {
        ok = false;
        result = { error: e instanceof Error ? e.message : "Tool call failed" };
      }
      log({ event: "planner_tool_result", tool: call.name, ok });
      toolLog.push({ tool: call.name, ok });
      if (ok) {
        const rec = asRecord(result);
        if (call.name === "plan_deployment" && rec) plan = rec;
        if (call.name === "validate_workload_intent" && rec) validation = rec;
        if (call.name === "get_runtime_capacity") {
          sawCapacity = true;
          capacityEmpty = capacityHasNoGpu(result);
        }
      }
      history.push({ kind: "tool_result", name: call.name, ok, result });
    }
  }

  return finalize();
}
