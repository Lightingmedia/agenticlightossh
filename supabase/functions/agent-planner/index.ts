// LightOS planner (Phase 2): a Gemini agent loop over the real plan-only
// tools. Signed-in users only. The loop lives in _shared/planner-core.ts and
// enforces the tool allowlist in code; this function only wires the model
// and the tool executors. Tool executors call the runtime gateway through
// _shared/runtime-gateway.ts (gatewayFetch) — the same entitlement-checked,
// account-bound path runtime-proxy uses — so the gateway token is resolved
// server-side per user and never reaches the model. There is deliberately
// NO execution tool here: the loop's terminal output is a plan. Since
// Phase 3, this function also accepts a request-level action "submit"
// (below) that relays a workload submission to the exchange-api approval
// gate with the caller's own credentials. That relay is not a tool, the
// model cannot invoke it, and it deliberately does not extend to
// "approve": approval comes only from the standing-policy check in the
// gate or a human action in exchange-api. The gate re-verifies state,
// plan hash, cost and ownership server-side either way.
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3";
import { GoogleGenerativeAI } from "https://esm.sh/@google/generative-ai@0.21.0";
import { gatewayFetch } from "../_shared/runtime-gateway.ts";
import { PROVIDERS } from "../_shared/provider-catalog.ts";
import {
  PLANNER_SYSTEM_INSTRUCTIONS,
  runPlanner,
  type PlannerMessage,
  type PlannerModel,
  type PlannerModelResponse,
  type PlannerToolExecutor,
  type PlannerToolName,
} from "../_shared/planner-core.ts";
import { plannerRunRecord } from "../_shared/loop-state.ts";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// ---------------------------------------------------------------------------
// Tool argument schemas — the same constrained shapes the MCP tools define
// (src/lib/mcp/tools). Model-supplied arguments are validated here before
// anything reaches the gateway.
// ---------------------------------------------------------------------------

const Runtime = z.enum(["cuda", "rocm", "tpu_xla", "oneapi_sycl", "auto"]);
const IntentArgs = z.object({
  workloadClass: z.enum(["inference", "fine_tuning", "batch_training"]),
  model: z.string().trim().min(1).max(160),
  runtime: Runtime,
  objective: z.enum(["lowest_latency", "lowest_cost", "maximum_throughput"]),
  acceleratorCount: z.number().int().min(1).max(1024),
  minimumMemoryGiB: z.number().int().min(1).max(2048),
  region: z.string().trim().min(1).max(80),
  maxCostPerHourUsd: z.number().min(0).max(100000),
}).strict();
const PlanArgs = IntentArgs.extend({
  projectId: z.string().trim().min(1).max(120),
  availabilityTier: z.enum(["standard", "high"]),
  dataLocality: z.string().trim().max(160),
  maxRuntimeMinutes: z.number().int().min(0).max(525600),
  allowedProviders: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
}).strict();
const CapacityArgs = z.object({
  runtime: z.enum(["all", "cuda", "rocm", "tpu_xla", "oneapi_sycl"]),
}).strict();
const FabricStateArgs = z.object({
  view: z.enum(["topology", "telemetry", "events"]),
  windowSeconds: z.number().int().min(1).max(3600),
}).strict();
const ProviderArgs = z.object({
  category: z.enum(["hyperscaler", "nvidia", "gpu_cloud", "inference_api", "self_managed", "any"]).optional(),
  runtime: z.enum(["cuda", "rocm", "tpu_xla", "oneapi_sycl", "neuron", "asic", "any"]).optional(),
  accelerator: z.string().trim().max(40).optional(),
}).strict();
const EchoArgs = z.object({ text: z.string().min(1) }).strict();

function parseArgs<T>(schema: z.ZodType<T>, args: Record<string, unknown>, tool: string): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw new Error(`Invalid arguments for ${tool}: ${parsed.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Tool executors — every tool reaches the gateway through gatewayFetch, which
// resolves the caller's own encrypted host connection and enforces
// entitlements (authorizeRuntimePath). No raw gateway token exists in this
// process's model-visible surface.
// ---------------------------------------------------------------------------

function makeExecutor(user: { id: string; email?: string }): PlannerToolExecutor {
  return async (name: PlannerToolName, args: Record<string, unknown>) => {
    switch (name) {
      case "echo": {
        const { text } = parseArgs(EchoArgs, args, name);
        return { text };
      }
      case "get_runtime_capacity": {
        const { runtime } = parseArgs(CapacityArgs, args, name);
        return await gatewayFetch(`/v1/fabric/capacity?runtime=${encodeURIComponent(runtime)}`, user);
      }
      case "get_fabric_state": {
        const { view, windowSeconds } = parseArgs(FabricStateArgs, args, name);
        return await gatewayFetch(`/v1/fabric/${view}?window_seconds=${windowSeconds}`, user);
      }
      case "validate_workload_intent": {
        const intent = parseArgs(IntentArgs, args, name);
        return await gatewayFetch("/v1/intents/validate", user, { method: "POST", body: { intent } });
      }
      case "plan_deployment": {
        const { projectId, ...intent } = parseArgs(PlanArgs, args, name);
        return await gatewayFetch("/v1/deployments/plan", user, { method: "POST", body: { projectId, intent } });
      }
      case "list_compute_providers": {
        const { category, runtime, accelerator } = parseArgs(ProviderArgs, args, name);
        const acc = accelerator?.toLowerCase();
        return {
          providers: PROVIDERS
            .filter((p) => !category || category === "any" || p.category === category)
            .filter((p) => !runtime || runtime === "any" || (p.runtimes as string[]).includes(runtime))
            .filter((p) => !acc || p.accelerators.some((a) => a.toLowerCase().includes(acc)))
            .map(({ id, name: n, category: c, accelerators, runtimes, capabilities, validation, phase }) =>
              ({ id, name: n, category: c, accelerators, runtimes, capabilities, validation, phase })),
        };
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Gemini adapter. Function declarations mirror the tool schemas above; the
// allowlist in planner-core is still the enforcement point — a declaration
// the model hallucinates beyond this list is rejected by the loop.
// ---------------------------------------------------------------------------

const INTENT_PROPERTIES = {
  workloadClass: { type: "string", enum: ["inference", "fine_tuning", "batch_training"] },
  model: { type: "string", description: "Model name, e.g. llama-3.1-70b" },
  runtime: { type: "string", enum: ["cuda", "rocm", "tpu_xla", "oneapi_sycl", "auto"] },
  objective: { type: "string", enum: ["lowest_latency", "lowest_cost", "maximum_throughput"] },
  acceleratorCount: { type: "number" },
  minimumMemoryGiB: { type: "number" },
  region: { type: "string" },
  maxCostPerHourUsd: { type: "number" },
};
const INTENT_REQUIRED = Object.keys(INTENT_PROPERTIES);

const FUNCTION_DECLARATIONS = [
  {
    name: "get_runtime_capacity",
    description: "Read verified accelerator capacity from the user's connected LightOS host. Call this first.",
    parameters: {
      type: "object",
      properties: { runtime: { type: "string", enum: ["all", "cuda", "rocm", "tpu_xla", "oneapi_sycl"] } },
      required: ["runtime"],
    },
  },
  {
    name: "get_fabric_state",
    description: "Read live fabric topology, telemetry, or recent policy events from the user's connected host.",
    parameters: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["topology", "telemetry", "events"] },
        windowSeconds: { type: "number" },
      },
      required: ["view", "windowSeconds"],
    },
  },
  {
    name: "validate_workload_intent",
    description: "Validate a constrained workload intent against capacity and policy without executing it.",
    parameters: { type: "object", properties: INTENT_PROPERTIES, required: INTENT_REQUIRED },
  },
  {
    name: "plan_deployment",
    description: "Produce a policy-controlled placement and cost estimate for the intent. Never executes anything.",
    parameters: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        ...INTENT_PROPERTIES,
        availabilityTier: { type: "string", enum: ["standard", "high"] },
        dataLocality: { type: "string" },
        maxRuntimeMinutes: { type: "number" },
        allowedProviders: { type: "array", items: { type: "string" } },
      },
      required: ["projectId", ...INTENT_REQUIRED, "availabilityTier", "dataLocality", "maxRuntimeMinutes"],
    },
  },
  {
    name: "list_compute_providers",
    description: "List compute providers LightOS can place workloads on. Never returns credentials.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["hyperscaler", "nvidia", "gpu_cloud", "inference_api", "self_managed", "any"] },
        runtime: { type: "string", enum: ["cuda", "rocm", "tpu_xla", "oneapi_sycl", "neuron", "asic", "any"] },
        accelerator: { type: "string" },
      },
    },
  },
  {
    name: "echo",
    description: "Echo text back. Connectivity check only.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

// Stateful adapter: planner-core calls generate() with the full history each
// turn; this adapter forwards only the entries it has not yet sent to the
// Gemini chat session.
class GeminiPlannerModel implements PlannerModel {
  private chat: ReturnType<ReturnType<GoogleGenerativeAI["getGenerativeModel"]>["startChat"]> | null = null;
  private consumed = 0;

  constructor(apiKey: string, modelName: string) {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
      model: modelName,
      systemInstruction: PLANNER_SYSTEM_INSTRUCTIONS,
      tools: [{ functionDeclarations: FUNCTION_DECLARATIONS as never }],
    });
    this.chat = model.startChat({ history: [] });
  }

  async generate(history: PlannerMessage[]): Promise<PlannerModelResponse> {
    if (!this.chat) throw new Error("Planner model not initialised");
    const fresh = history.slice(this.consumed);
    this.consumed = history.length;
    const toolResults = fresh.filter((m) => m.kind === "tool_result");
    let result;
    if (toolResults.length > 0) {
      result = await this.chat.sendMessage(
        toolResults.map((m) => ({
          functionResponse: {
            name: m.kind === "tool_result" ? m.name : "",
            response: { ok: m.kind === "tool_result" ? m.ok : false, result: m.kind === "tool_result" ? m.result : null },
          },
        })) as never,
      );
    } else {
      const userEntry = fresh.find((m) => m.kind === "user");
      if (!userEntry || userEntry.kind !== "user") throw new Error("Planner model received no new input");
      result = await this.chat.sendMessage(userEntry.text);
    }
    const response = result.response;
    const functionCalls = (response.functionCalls() ?? []).map((c) => ({
      name: c.name,
      args: (c.args ?? {}) as Record<string, unknown>,
    }));
    if (functionCalls.length > 0) return { functionCalls };
    return { text: response.text() };
  }
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

const Body = z.object({
  action: z.enum(["plan", "submit"]).optional(),
  goal: z.string().trim().min(1).max(2000).optional(),
  intent: IntentArgs.optional(),
  projectId: z.string().trim().min(1).max(120).optional(),
  budgetCeilingUsd: z.number().min(0).max(100000).optional(),
  workload_id: z.string().uuid().optional(),
}).strict();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return json({ error: "Sign in to use the planner." }, 401);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data, error } = await sb.auth.getClaims(auth.slice(7));
  if (error || !data?.claims?.sub) return json({ error: "Sign in to use the planner." }, 401);
  const user = { id: String(data.claims.sub), email: typeof data.claims.email === "string" ? data.claims.email : undefined };

  let raw: unknown;
  try { raw = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return json({ error: "Invalid request", fields: parsed.error.flatten().fieldErrors }, 400);
  const { goal, intent, projectId, budgetCeilingUsd } = parsed.data;

  // Request-level submit relay (Phase 3): a client acting for the signed-in
  // user may ask for a workload to be submitted; the exchange-api approval
  // gate decides. This is not part of the planner loop, no model turn is
  // involved, and there is intentionally no matching "approve" relay.
  if (parsed.data.action === "submit") {
    if (!parsed.data.workload_id) return json({ error: "workload_id is required for submit" }, 400);
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")!}/functions/v1/exchange-api`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "submit", workload_id: parsed.data.workload_id }),
    });
    const out = await res.json().catch(() => ({ error: "Approval gate unavailable" }));
    return json(out, res.status);
  }
  if (!goal) return json({ error: "goal is required" }, 400);

  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  if (!geminiKey) return json({ error: "Planner model is not configured." }, 500);

  const lines = [goal];
  if (intent) {
    lines.push(
      "Constrained intent — use these exact values for validate_workload_intent, and for plan_deployment add " +
      `projectId "${projectId ?? "lightos-planner"}", availabilityTier "standard", dataLocality "" and maxRuntimeMinutes 0 unless the goal states otherwise:\n` +
      JSON.stringify(intent),
    );
  }
  if (budgetCeilingUsd !== undefined) lines.push(`The user's budget ceiling is ${budgetCeilingUsd} USD per hour. Do not present a plan above it as feasible.`);

  // Logging is structured server log lines (console.log JSON), one per tool
  // call/result/rejection plus a final verdict line, all tagged with the
  // user id. Since Phase 5 the completed run is ALSO persisted to the
  // planner_runs table (0012_loop_state.sql) — the durable chain record.
  const logger = (event: { event: string; [k: string]: unknown }) =>
    console.log(JSON.stringify({ ...event, userId: user.id, fn: "agent-planner" }));

  try {
    const model = new GeminiPlannerModel(geminiKey, Deno.env.get("GEMINI_PLANNER_MODEL") ?? "gemini-1.5-flash");
    const result = await runPlanner(model, makeExecutor(user), lines.join("\n\n"), {
      budgetCeilingUsd: budgetCeilingUsd ?? intent?.maxCostPerHourUsd ?? null,
      logger,
    });
    logger({
      event: "planner_plan",
      status: result.status,
      estimatedCostPerHourUsd: result.estimatedCostPerHourUsd,
      issues: result.issues,
      toolCalls: result.toolLog.length,
      iterations: result.iterations,
    });
    // Phase 5: persist the run. Best-effort by design — a failed insert is
    // logged and must not fail a plan the user is waiting on — but the
    // record is the loop's memory, so the failure is never silent.
    try {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (serviceKey) {
        const record = await plannerRunRecord(user.id, goal, result);
        const svc = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey);
        const { error: insertError } = await svc.from("planner_runs").insert({
          user_id: record.userId,
          goal: record.goal,
          status: record.status,
          plan: record.plan,
          plan_hash: record.planHash,
          validation: record.validation,
          issues: record.issues,
          estimated_cost_per_hour_usd: record.estimatedCostPerHourUsd,
          budget_ceiling_usd: record.budgetCeilingUsd,
          reply: record.reply,
          tool_log: record.toolLog,
          iterations: record.iterations,
        });
        if (insertError) logger({ event: "planner_run_persist_failed", detail: insertError.message });
      } else {
        logger({ event: "planner_run_persist_skipped", detail: "no service role key configured" });
      }
    } catch (e) {
      logger({ event: "planner_run_persist_failed", detail: e instanceof Error ? e.message : "unknown" });
    }
    return json({
      status: result.status,
      plan: result.plan,
      validation: result.validation,
      issues: result.issues,
      estimatedCostPerHourUsd: result.estimatedCostPerHourUsd,
      budgetCeilingUsd: result.budgetCeilingUsd,
      reply: result.reply,
      toolLog: result.toolLog,
      executed: false,
    });
  } catch (e) {
    console.error("agent-planner failure", e);
    return json({ error: "The planner is unavailable. Try again shortly." }, 502);
  }
});
