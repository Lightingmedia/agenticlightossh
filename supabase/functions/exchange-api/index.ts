// Compute Exchange API: catalog reads, server-validated workload plans with
// cost estimates, and owner-scoped workload tracking.
//
// Phase 3 — the approval gate. A plan is a record in status
// "awaiting_approval"; it NEVER approves itself. Approval is a recorded,
// hash-bound act that comes only from (a) the standing-policy check in
// _shared/approval-gate.ts (plans at or under the $25/hour server ceiling),
// evaluated in server code at submit time, or (b) the authenticated owner
// "approve" action below. Submission goes through the gate and then the one
// real execution path (gateway POST /v1/jobs, inference only, via
// _shared/runtime-gateway.ts with its entitlement checks). When no gateway
// or host is configured the submit fails honestly — no job ID is fabricated.
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3";
import { gatewayFetch } from "../_shared/runtime-gateway.ts";
import {
  approvePlan,
  hashPlan,
  planCostPerHourUsd,
  rejectPlan,
  type GatePlan,
  type GateStore,
  type JobSubmitter,
} from "../_shared/approval-gate.ts";
import {
  submitPlanIdempotent,
  verifyOutcome,
  type JobReader,
  type OutcomeStore,
  type SubmissionStore,
} from "../_shared/loop-state.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, "Content-Type": "application/json" },
});

const Spec = z.object({
  workloadType: z.enum(["inference", "fine_tune", "batch"]),
  artifact: z.string().trim().min(1).max(512),
  runtime: z.string().trim().min(1).max(64),
  accelerator: z.string().trim().min(1).max(64),
  count: z.number().int().min(1).max(1024),
  minMemoryGb: z.number().int().min(0).max(4096),
  allowedRegions: z.array(z.string().trim().min(1).max(64)).max(32),
  budget: z.number().min(0).max(1_000_000),
  currency: z.string().trim().length(3),
  interruptible: z.boolean(),
  checkpoint: z.boolean(),
  hours: z.number().min(0.25).max(8760),
}).strict();

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("catalog") }).strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("plan"), offer_id: z.string().uuid(), spec: Spec, idempotency_key: z.string().trim().min(8).max(128) }).strict(),
  z.object({ action: z.literal("approve"), workload_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal("reject"), workload_id: z.string().uuid() }).strict(),
  // A caller may lower its own standing-approval ceiling for one submit,
  // never raise it above the server constant (enforced in approval-gate.ts).
  z.object({ action: z.literal("submit"), workload_id: z.string().uuid(), ceiling_usd_per_hour: z.number().min(0).max(1_000_000).optional() }).strict(),
  z.object({ action: z.literal("verify_outcome"), workload_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal("cancel"), workload_id: z.string().uuid() }).strict(),
]);

const PLAN_TTL_MS = 10 * 60_000;
const round = (n: number) => Math.round(n * 100) / 100;

// Server-side eligibility + estimate. Mirrors src/lib/exchange/core.ts; the
// server is authoritative because the browser can be bypassed.
function evaluate(spec: z.infer<typeof Spec>, offer: Record<string, unknown>) {
  const reasons: string[] = [];
  if (offer.kind === "unsupported") reasons.push("Integration not supported yet");
  if (offer.kind === "quote_required") reasons.push("Price requires a provider quote");
  if (offer.accelerator !== spec.accelerator) reasons.push(`Accelerator ${offer.accelerator} ≠ requested ${spec.accelerator}`);
  if ((offer.memory_gb as number) < spec.minMemoryGb) reasons.push(`Memory ${offer.memory_gb} GB below required ${spec.minMemoryGb} GB`);
  if ((offer.count as number) < spec.count) reasons.push(`Only ${offer.count} accelerators available, need ${spec.count}`);
  if (spec.allowedRegions.length && !spec.allowedRegions.includes(offer.region as string)) reasons.push(`Region ${offer.region} not allowed`);
  if (offer.runtime !== spec.runtime) reasons.push(`Runtime ${offer.runtime} incompatible with ${spec.runtime}`);
  if (offer.purchase_model === "spot" && !spec.interruptible) reasons.push("Spot capacity requires an interruptible workload");
  if (offer.currency !== spec.currency) reasons.push(`Priced in ${offer.currency}, budget in ${spec.currency}`);

  let estimate: { low: number; high: number } | null = null;
  if (typeof offer.price_per_hour === "number") {
    const base = offer.price_per_hour * spec.count * spec.hours;
    estimate = { low: round(base), high: round(base * 1.25) }; // +25%: queueing, egress, billing lag
    if (reasons.length === 0 && estimate.high > spec.budget) reasons.push(`Upper estimate ${estimate.high} exceeds budget ${spec.budget}`);
  }
  return { eligible: reasons.length === 0, reasons, estimate };
}

// ---------------------------------------------------------------------------
// Gate persistence over exchange_workloads / exchange_workload_events — the
// existing tables are the audit trail; every transition writes an event.
// ---------------------------------------------------------------------------

type Db = ReturnType<typeof createClient>;

function rowToGatePlan(row: Record<string, any>): GatePlan {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    offerId: String(row.offer_id),
    spec: row.spec as Record<string, unknown>,
    estimateLow: Number(row.estimate_low),
    estimateHigh: Number(row.estimate_high),
    maxSpend: Number(row.max_spend),
    currency: String(row.currency),
    costPerHourUsd: Number(row.cost_per_hour_usd ?? 0),
    status: row.status,
    planHash: String(row.plan_hash ?? ""),
    idempotencyKey: String(row.idempotency_key),
    expiresAt: String(row.expires_at),
    approval: row.approval_kind
      ? {
          kind: row.approval_kind,
          by: String(row.approved_by ?? ""),
          at: String(row.approved_at ?? ""),
          planHash: String(row.approved_plan_hash ?? ""),
          costPerHourUsd: Number(row.approved_cost_per_hour_usd ?? 0),
          ceilingUsdPerHour: row.approval_ceiling_usd == null ? null : Number(row.approval_ceiling_usd),
        }
      : null,
    jobId: row.job_id ?? null,
  };
}

function makeStore(db: Db): GateStore {
  return {
    async load(id) {
      const { data, error } = await db.from("exchange_workloads").select("*").eq("id", id).maybeSingle();
      if (error || !data) return null;
      return rowToGatePlan(data as Record<string, any>);
    },
    async save(plan) {
      const { error } = await db.from("exchange_workloads").update({
        status: plan.status,
        plan_hash: plan.planHash,
        cost_per_hour_usd: plan.costPerHourUsd,
        approval_kind: plan.approval?.kind ?? null,
        approved_by: plan.approval?.by ?? null,
        approved_at: plan.approval?.at ?? null,
        approved_plan_hash: plan.approval?.planHash ?? null,
        approved_cost_per_hour_usd: plan.approval?.costPerHourUsd ?? null,
        approval_ceiling_usd: plan.approval?.ceilingUsdPerHour ?? null,
        job_id: plan.jobId,
        updated_at: new Date().toISOString(),
      }).eq("id", plan.id);
      if (error) throw new Error("Could not persist plan state");
    },
    async appendEvent(planId, event) {
      await db.from("exchange_workload_events").insert({ workload_id: planId, status: event.status, note: event.note });
    },
  };
}

// The one real execution path. Only inference workloads can run on the
// gateway's /v1/jobs today; anything else is refused honestly rather than
// mapped onto a job it is not.
function makeSubmitter(user: { id: string; email?: string }): JobSubmitter {
  return {
    async submit(plan) {
      const spec = plan.spec as { workloadType?: string; artifact?: string };
      if (spec.workloadType !== "inference") {
        throw new Error(`Workload type ${spec.workloadType ?? "unknown"} cannot be submitted: the gateway job path supports inference only`);
      }
      const res = await gatewayFetch("/v1/jobs", user, {
        method: "POST",
        body: {
          kind: "inference_request",
          payload: {
            model: spec.artifact ?? "",
            messages: [],
            lightos_plan: { workload_id: plan.id, plan_hash: plan.planHash, cost_per_hour_usd: plan.costPerHourUsd },
          },
        },
        headers: { "Idempotency-Key": plan.idempotencyKey },
      });
      const jobId = (res as Record<string, unknown>)?.job_id;
      if (typeof jobId !== "string" || !jobId) throw new Error("Runtime gateway returned no job ID");
      return { jobId };
    },
  };
}

// ---------------------------------------------------------------------------
// Phase 5 persistence: idempotent submissions and verified outcomes over
// the 0012 tables. The dedupe record is checked before the gate runs and
// written after it succeeds, so a retried submit replays the original job
// ID. Outcomes are stored from a fresh gateway read, never inferred.
// ---------------------------------------------------------------------------

function makeSubmissionStore(db: Db): SubmissionStore {
  return {
    async findSubmission(userId, idempotencyKey) {
      const { data } = await db.from("job_submissions")
        .select("user_id, idempotency_key, workload_id, plan_hash, job_id")
        .eq("user_id", userId).eq("idempotency_key", idempotencyKey).maybeSingle();
      if (!data) return null;
      return {
        userId: String(data.user_id),
        idempotencyKey: String(data.idempotency_key),
        planId: String(data.workload_id),
        planHash: String(data.plan_hash),
        jobId: String(data.job_id),
      };
    },
    async recordSubmission(record) {
      const { error } = await db.from("job_submissions").insert({
        user_id: record.userId,
        workload_id: record.planId,
        idempotency_key: record.idempotencyKey,
        plan_hash: record.planHash,
        job_id: record.jobId,
      });
      // A unique-constraint race means another in-flight submit recorded the
      // same key first; the caller re-reads via findSubmission on retry.
      if (error && error.code !== "23505") throw new Error("Could not record submission");
    },
  };
}

function makeOutcomeStore(db: Db): OutcomeStore {
  return {
    async saveOutcome(outcome) {
      const { error } = await db.from("workload_outcomes").insert({
        workload_id: outcome.planId,
        user_id: outcome.userId,
        job_id: outcome.jobId,
        plan_hash: outcome.planHash,
        verification: outcome.verification,
        outcome: outcome.outcome,
        job_status: outcome.jobStatus,
        job_metrics: outcome.jobMetrics,
        telemetry: outcome.telemetry,
        note: outcome.note,
        checked_at: outcome.checkedAt,
      });
      if (error) throw new Error("Could not record outcome");
    },
    async loadOutcome(planId) {
      const { data } = await db.from("workload_outcomes")
        .select("*").eq("workload_id", planId).order("checked_at", { ascending: false }).limit(1).maybeSingle();
      if (!data) return null;
      return {
        planId: String(data.workload_id),
        planHash: String(data.plan_hash),
        userId: String(data.user_id),
        jobId: String(data.job_id),
        verification: data.verification,
        outcome: data.outcome,
        jobStatus: data.job_status ?? null,
        jobMetrics: data.job_metrics ?? null,
        telemetry: data.telemetry ?? null,
        note: String(data.note ?? ""),
        checkedAt: String(data.checked_at),
      };
    },
  };
}

// Outcome reads go back to the gateway: job status by ID, then a fresh
// capacity read. Any failure returns null so verifyOutcome records the
// outcome as unverified instead of guessing.
function makeJobReader(user: { id: string; email?: string }): JobReader {
  return {
    async getJob(jobId) {
      try {
        return await gatewayFetch(`/v1/jobs/${encodeURIComponent(jobId)}`, user);
      } catch {
        return null;
      }
    },
    async readTelemetry() {
      try {
        return await gatewayFetch("/v1/fabric/capacity?runtime=cuda", user);
      } catch {
        return null;
      }
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const base = Deno.env.get("SUPABASE_URL"), anon = Deno.env.get("SUPABASE_ANON_KEY"), service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !anon || !service) return json({ error: "Exchange service unavailable" }, 503);
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return json({ error: "Sign in to use the exchange" }, 401);
  const client = createClient(base, anon, { global: { headers: { Authorization: auth } } });
  const { data, error } = await client.auth.getClaims(auth.slice(7));
  if (error || !data?.claims?.sub) return json({ error: "Unauthorized" }, 401);
  const userId = String(data.claims.sub);
  const userEmail = typeof data.claims.email === "string" ? data.claims.email : undefined;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "Invalid request" }, 400);
  const body = parsed.data;
  const db = createClient(base, service);
  const store = makeStore(db);

  if (body.action === "catalog") {
    const { data: offers, error: readError } = await db.from("exchange_offers").select("*").order("provider");
    if (readError) return json({ error: "Could not read catalog" }, 503);
    return json({ offers });
  }

  if (body.action === "list") {
    const { data: workloads, error: readError } = await db.from("exchange_workloads")
      .select("*, exchange_workload_events(status, note, created_at)")
      .eq("user_id", userId).order("created_at", { ascending: false }).limit(100);
    if (readError) return json({ error: "Could not read workloads" }, 503);
    return json({ workloads });
  }

  if (body.action === "cancel") {
    const { data: wl, error: readError } = await db.from("exchange_workloads")
      .select("id,status").eq("id", body.workload_id).eq("user_id", userId).maybeSingle();
    if (readError || !wl) return json({ error: "Workload not found" }, 404);
    if (wl.status !== "approved" && wl.status !== "awaiting_approval") {
      return json({ error: `Cannot cancel a workload in status ${wl.status}` }, 409);
    }
    const { error: updateError } = await db.from("exchange_workloads")
      .update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", wl.id);
    if (updateError) return json({ error: "Could not cancel workload" }, 503);
    await db.from("exchange_workload_events").insert({ workload_id: wl.id, status: "cancelled", note: "Cancelled by owner" });
    return json({ status: "cancelled" });
  }

  if (body.action === "approve" || body.action === "reject") {
    // Human approval/rejection: an authenticated owner action. There is no
    // other route to approvePlan — the planner cannot call it (see
    // agent-planner, which relays only "submit", never "approve").
    const result = body.action === "approve"
      ? await approvePlan(store, { planId: body.workload_id, actorUserId: userId })
      : await rejectPlan(store, { planId: body.workload_id, actorUserId: userId });
    if (!result.ok) return json({ error: result.error, status: result.status }, result.error === "Plan not found" ? 404 : 409);
    return json({ status: result.plan.status, workload_id: result.plan.id });
  }

  if (body.action === "submit") {
    // Phase 5: submission is idempotent per plan idempotency key — a retry
    // returns the original job ID (deduplicated: true) and never creates a
    // second job. The Phase 3 gate still decides every first submission.
    const result = await submitPlanIdempotent(store, makeSubmissionStore(db), makeSubmitter({ id: userId, email: userEmail }), {
      planId: body.workload_id,
      actorUserId: userId,
      requestedCeilingUsdPerHour: body.ceiling_usd_per_hour ?? null,
    });
    if (!result.ok) return json({ error: result.error, status: result.status, executed: false }, result.error === "Plan not found" ? 404 : 409);
    return json({ status: "submitted", workload_id: result.plan.id, job_id: result.jobId, executed: true, deduplicated: result.deduplicated });
  }

  if (body.action === "verify_outcome") {
    // Phase 5: close the loop only from a fresh gateway read. The outcome
    // is linked to the plan by ID and hash; without a readable gateway it
    // is stored as unverified, never assumed.
    const plan = await store.load(body.workload_id);
    if (!plan) return json({ error: "Plan not found" }, 404);
    if (plan.userId !== userId) return json({ error: "Only the plan owner can verify this outcome" }, 403);
    const outcome = await verifyOutcome(plan, makeJobReader({ id: userId, email: userEmail }), makeOutcomeStore(db));
    await store.appendEvent(plan.id, {
      status: `outcome_${outcome.outcome}`,
      note: `Outcome check: ${outcome.verification}. ${outcome.note}`,
    });
    return json({ outcome });
  }

  // action === "plan"
  const { data: offer, error: offerError } = await db.from("exchange_offers").select("*").eq("id", body.offer_id).maybeSingle();
  if (offerError || !offer) return json({ error: "Offer not found" }, 404);
  const result = evaluate(body.spec, offer);
  if (!result.eligible || !result.estimate) return json({ error: "Offer is not eligible for this workload", reasons: result.reasons }, 422);

  const costPerHourUsd = planCostPerHourUsd(result.estimate.high, body.spec.hours);
  const planHash = await hashPlan({
    offerId: String(offer.id),
    spec: body.spec as unknown as Record<string, unknown>,
    estimateLow: result.estimate.low,
    estimateHigh: result.estimate.high,
    maxSpend: result.estimate.high,
    currency: body.spec.currency,
    costPerHourUsd,
  });

  const now = new Date();
  const { data: workload, error: insertError } = await db.from("exchange_workloads").insert({
    user_id: userId,
    offer_id: offer.id,
    spec: body.spec,
    estimate_low: result.estimate.low,
    estimate_high: result.estimate.high,
    max_spend: result.estimate.high,
    currency: body.spec.currency,
    status: "awaiting_approval",
    plan_hash: planHash,
    cost_per_hour_usd: costPerHourUsd,
    idempotency_key: body.idempotency_key,
    expires_at: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
  }).select("id, status, estimate_low, estimate_high, max_spend, currency, cost_per_hour_usd, plan_hash, expires_at, created_at").single();
  if (insertError) {
    if (insertError.code === "23505") return json({ error: "This plan was already submitted", duplicate: true }, 409);
    return json({ error: "Could not record plan" }, 503);
  }
  await db.from("exchange_workload_events").insert({
    workload_id: workload.id, status: "awaiting_approval",
    note: `Plan recorded and awaiting approval. Cost $${costPerHourUsd.toFixed(2)}/hour; plan hash ${planHash.slice(0, 12)}…. No resources were provisioned.`,
  });
  return json({ workload, note: "Plan recorded. It is awaiting approval — nothing has been provisioned or submitted." }, 201);
});
