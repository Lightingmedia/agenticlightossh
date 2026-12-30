// LightOS loop state (Phase 5): durable records for the full agent chain —
// intent → plan → approval → job → outcome — plus the two guarantees the
// earlier phases could not make on their own:
//
// 1. Idempotent submission. submitPlanIdempotent() wraps the Phase 3 gate:
//    before submitting it checks a durable dedupe record keyed by
//    (user, idempotency key); after a successful submit it writes that
//    record. A retried submit — network retry, double-click, replayed agent
//    turn — returns the ORIGINAL job ID and never reaches the gateway a
//    second time. The gate itself still refuses a second submit of the same
//    plan (Phase 3 behaviour, unchanged); the dedupe record is what turns a
//    retry into a successful replay of the first result instead of an error
//    or, worse, a second job.
//
// 2. Verified outcomes. verifyOutcome() never trusts the submit response.
//    It re-reads the job status from the gateway and, for a finished job,
//    re-reads capacity/telemetry, then stores an outcome linked to the
//    approved plan by plan ID AND plan hash. A job the gateway reports as
//    failed is recorded as failed. When no gateway/job read is available
//    the outcome is stored as "unverified" — the loop stays visibly open
//    rather than closing on an assumption.
//
// This module is dependency-free and fixture-testable, like planner-core.ts
// and approval-gate.ts. The edge functions inject Supabase-backed stores
// and gateway-backed readers; tests inject fixtures. Persistence targets
// are the tables in drizzle/migrations/0012_loop_state.sql (planner_runs,
// job_submissions, workload_outcomes) plus the existing exchange tables.
import { canonicalJson, hashPlan, type GatePlan, type GateResult, type GateStore, type JobSubmitter, submitPlanThroughGate } from "./approval-gate.ts";
import type { PlannerResult } from "./planner-core.ts";

// ---------------------------------------------------------------------------
// Hashing a free-form plan object (gateway planner output), for linking
// planner runs and outcomes to the exact plan they belong to.
// ---------------------------------------------------------------------------

export async function hashPlanObject(plan: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(plan ?? null));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Planner runs — the durable form of a planner-core PlannerResult. Phase 2
// logged these to the console only; Phase 5 persists them.
// ---------------------------------------------------------------------------

export interface PlannerRunRecord {
  userId: string;
  goal: string;
  status: PlannerResult["status"];
  plan: Record<string, unknown> | null;
  planHash: string | null;
  validation: Record<string, unknown> | null;
  issues: string[];
  estimatedCostPerHourUsd: number | null;
  budgetCeilingUsd: number | null;
  reply: string;
  toolLog: PlannerResult["toolLog"];
  iterations: number;
}

export async function plannerRunRecord(userId: string, goal: string, result: PlannerResult): Promise<PlannerRunRecord> {
  return {
    userId,
    goal,
    status: result.status,
    plan: result.plan,
    planHash: result.plan ? await hashPlanObject(result.plan) : null,
    validation: result.validation,
    issues: result.issues,
    estimatedCostPerHourUsd: result.estimatedCostPerHourUsd,
    budgetCeilingUsd: result.budgetCeilingUsd,
    reply: result.reply,
    toolLog: result.toolLog,
    iterations: result.iterations,
  };
}

// ---------------------------------------------------------------------------
// Idempotent submission
// ---------------------------------------------------------------------------

export interface SubmissionRecord {
  userId: string;
  idempotencyKey: string;
  planId: string;
  planHash: string;
  jobId: string;
}

export interface SubmissionStore {
  findSubmission(userId: string, idempotencyKey: string): Promise<SubmissionRecord | null>;
  recordSubmission(record: SubmissionRecord): Promise<void>;
}

export type IdempotentSubmitResult =
  | (Extract<GateResult, { ok: true }> & { deduplicated: boolean })
  | Extract<GateResult, { ok: false }>;

// Submit a plan through the Phase 3 gate exactly once per idempotency key.
// - A prior record for (user, key) short-circuits: the stored job ID is
//   returned with deduplicated: true and the gateway is never called.
// - Otherwise the gate decides (approval, hash, ceiling — all of Phase 3).
//   On success the dedupe record is written BEFORE returning, so any later
//   retry replays this job ID.
// - The record's plan ID must match the plan being submitted: a key reused
//   for a different plan is a client bug and is refused, never silently
//   mapped onto the other plan's job.
export async function submitPlanIdempotent(
  gateStore: GateStore,
  submissions: SubmissionStore,
  submitter: JobSubmitter,
  args: { planId: string; actorUserId: string; now?: Date; requestedCeilingUsdPerHour?: number | null },
): Promise<IdempotentSubmitResult> {
  const plan = await gateStore.load(args.planId);
  if (!plan) return { ok: false, error: "Plan not found" };
  if (plan.userId !== args.actorUserId) {
    return { ok: false, error: "Only the plan owner can submit this plan", status: plan.status };
  }

  const prior = await submissions.findSubmission(args.actorUserId, plan.idempotencyKey);
  if (prior) {
    if (prior.planId !== plan.id) {
      return { ok: false, error: "Idempotency key was already used for a different plan", status: plan.status };
    }
    if (prior.planHash !== plan.planHash) {
      return { ok: false, error: "Idempotency key record does not match this plan's hash", status: plan.status };
    }
    return { ok: true, plan: { ...plan, status: "submitted", jobId: prior.jobId }, jobId: prior.jobId, deduplicated: true };
  }

  const result = await submitPlanThroughGate(gateStore, submitter, args);
  if (!result.ok) return result;
  await submissions.recordSubmission({
    userId: args.actorUserId,
    idempotencyKey: plan.idempotencyKey,
    planId: plan.id,
    planHash: plan.planHash,
    jobId: result.jobId!,
  });
  return { ...result, deduplicated: false };
}

// ---------------------------------------------------------------------------
// Outcome verification
// ---------------------------------------------------------------------------

export type OutcomeVerification = "verified" | "unverified";
export type OutcomeStatus = "succeeded" | "failed" | "unknown";

export interface OutcomeRecord {
  planId: string;
  planHash: string;
  userId: string;
  jobId: string;
  verification: OutcomeVerification;
  outcome: OutcomeStatus;
  // The gateway's own job status string (queued/running/succeeded/failed/
  // cancelled), or null when the job could not be read at all.
  jobStatus: string | null;
  // Gateway job metrics (duration, cost estimate) when the job finished.
  jobMetrics: Record<string, unknown> | null;
  // Fresh capacity/telemetry read taken at verification time — the values
  // are stored exactly as the gateway returned them, never summarised into
  // existence by the model.
  telemetry: Record<string, unknown> | null;
  note: string;
  checkedAt: string; // ISO timestamp
}

export interface OutcomeStore {
  saveOutcome(outcome: OutcomeRecord): Promise<void>;
  loadOutcome(planId: string): Promise<OutcomeRecord | null>;
}

// Reads against the user's gateway. Implementations must return null (not
// fabricated data) when the gateway is unconfigured or the read fails.
export interface JobReader {
  getJob(jobId: string): Promise<Record<string, unknown> | null>;
  readTelemetry(): Promise<Record<string, unknown> | null>;
}

const TERMINAL_OK = new Set(["succeeded", "completed", "complete", "success"]);
const TERMINAL_BAD = new Set(["failed", "error", "cancelled", "canceled"]);

// Verify the outcome of a submitted plan by reading the gateway back.
// The outcome is linked to the approved plan by ID and by hash: the hash is
// recomputed from the stored plan at verification time, so an outcome can
// never attach to a plan whose contents changed after approval.
export async function verifyOutcome(
  plan: GatePlan,
  reader: JobReader,
  store: OutcomeStore,
  args: { now?: Date } = {},
): Promise<OutcomeRecord> {
  const now = args.now ?? new Date();
  const base: OutcomeRecord = {
    planId: plan.id,
    planHash: plan.planHash,
    userId: plan.userId,
    jobId: plan.jobId ?? "",
    verification: "unverified",
    outcome: "unknown",
    jobStatus: null,
    jobMetrics: null,
    telemetry: null,
    note: "",
    checkedAt: now.toISOString(),
  };

  if (!plan.jobId) {
    base.note = "Plan has no job ID; there is nothing to verify. The loop is open.";
    await store.saveOutcome(base);
    return base;
  }

  const currentHash = await hashPlan(plan);
  if (currentHash !== plan.planHash) {
    base.note = "Plan contents no longer match the approved plan hash; outcome cannot be linked to the approved plan.";
    await store.saveOutcome(base);
    return base;
  }

  let job: Record<string, unknown> | null = null;
  try {
    job = await reader.getJob(plan.jobId);
  } catch {
    job = null;
  }
  if (!job) {
    base.note = "Gateway did not return the job (no gateway configured, or the job read failed). Outcome is unverified — not assumed successful.";
    await store.saveOutcome(base);
    return base;
  }

  const status = typeof job.status === "string" ? job.status.toLowerCase() : null;
  base.jobStatus = status;
  base.jobMetrics = (job.metrics as Record<string, unknown> | undefined) ?? null;

  if (status && TERMINAL_BAD.has(status)) {
    base.verification = "verified";
    base.outcome = "failed";
    base.note = `Gateway reports the job ${status}. Recorded as failed — the submit response alone was never treated as success.`;
    await store.saveOutcome(base);
    return base;
  }

  if (status && TERMINAL_OK.has(status)) {
    let telemetry: Record<string, unknown> | null = null;
    try {
      telemetry = await reader.readTelemetry();
    } catch {
      telemetry = null;
    }
    base.telemetry = telemetry;
    base.verification = "verified";
    base.outcome = "succeeded";
    base.note = telemetry
      ? "Gateway reports the job succeeded; a fresh capacity/telemetry read is stored alongside, exactly as returned."
      : "Gateway reports the job succeeded; the telemetry read-back was unavailable, so only the job record is stored.";
    await store.saveOutcome(base);
    return base;
  }

  // Job exists but has not finished (queued/running/unknown status): the
  // read itself is verified, the outcome is not yet known.
  base.verification = "verified";
  base.outcome = "unknown";
  base.note = `Gateway reports the job in status ${status ?? "unknown"}; it has not finished, so no outcome is claimed yet.`;
  await store.saveOutcome(base);
  return base;
}
