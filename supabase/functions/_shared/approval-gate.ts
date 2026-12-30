// LightOS approval gate (Phase 3): the only path from a plan to a submitted
// job. This module is dependency-free and provider-agnostic, like
// planner-core.ts — the exchange-api edge function injects a Supabase-backed
// store and a gateway-backed submitter; tests inject fixtures.
//
// Policy (product decision, Dec 29, 2026): standing approval under a budget.
// A plan whose cost is at or under the standing ceiling may be submitted
// without a per-plan human approval; the approval is still RECORDED, with
// approver "standing-policy" and the ceiling it was granted under. A plan
// above the ceiling requires a recorded fresh human approval of that exact
// plan before submission. The ceiling is a server-side constant below —
// a request may lower it for itself, never raise it.
//
// An approval binds the exact plan: it records the SHA-256 hash of the
// canonical plan object, the approver, the timestamp and the plan cost.
// Submission re-verifies at submit time: state is approved, the plan hash
// still matches the approved hash exactly (an edited plan cannot ride an
// earlier approval), a standing-policy approval's cost is re-checked
// against the ceiling, and the submitter is the plan's owner.
//
// Nothing in this module can approve on a model's say-so: there is no
// caller-supplied "approved" flag anywhere in the API. Approval comes only
// from (a) the standing-policy check in this file, or (b) approvePlan(),
// which the edge function exposes only as an authenticated human action.

export const STANDING_APPROVAL_CEILING_USD_PER_HOUR = 25;

export const APPROVAL_POLICY = {
  standingCeilingUsdPerHour: STANDING_APPROVAL_CEILING_USD_PER_HOUR,
  standingApprover: "standing-policy",
} as const;

export type GateStatus =
  | "plan_ready"
  | "awaiting_approval"
  | "approved"
  | "submitted"
  | "rejected"
  | "expired"
  | "cancelled";

export type ApprovalKind = "standing_policy" | "human";

export interface ApprovalRecord {
  kind: ApprovalKind;
  // The authenticated user id for a human approval, or "standing-policy".
  by: string;
  at: string; // ISO timestamp
  planHash: string;
  costPerHourUsd: number;
  // Set only for standing-policy approvals: the ceiling it was granted under.
  ceilingUsdPerHour: number | null;
}

// The gate's view of a plan record (one exchange_workloads row). The hashed
// "plan object" is the subset in hashablePlan() — cost/spec fields only, so
// status transitions never change the hash, but any edit to what would run
// or what it costs does.
export interface GatePlan {
  id: string;
  userId: string;
  offerId: string;
  spec: Record<string, unknown>;
  estimateLow: number;
  estimateHigh: number;
  maxSpend: number;
  currency: string;
  costPerHourUsd: number;
  status: GateStatus;
  planHash: string;
  idempotencyKey: string;
  expiresAt: string; // ISO timestamp
  approval: ApprovalRecord | null;
  jobId: string | null;
}

export interface GateEvent {
  status: string;
  note: string;
}

// Persistence is injected so the gate logic is testable without a database.
// Implementations must scope load() to the acting user where the caller
// requires owner-only access; the gate ALSO checks record ownership itself
// in approve/reject/submit (defence in depth).
export interface GateStore {
  load(id: string): Promise<GatePlan | null>;
  save(plan: GatePlan): Promise<void>;
  appendEvent(planId: string, event: GateEvent): Promise<void>;
}

// The one real execution path: POST /v1/jobs on the user's gateway
// (inference only). Implementations must throw or return { error } when the
// gateway is unconfigured or refuses (e.g. 501) — the gate never fabricates
// a job ID.
export interface JobSubmitter {
  submit(plan: GatePlan): Promise<{ jobId: string }>;
}

export type GateResult =
  | { ok: true; plan: GatePlan; jobId?: string }
  | { ok: false; error: string; status?: GateStatus };

// ---------------------------------------------------------------------------
// Hashing: canonical JSON (sorted keys, recursively) + SHA-256. Available in
// Deno, Bun and Node via crypto.subtle — no dependency needed.
// ---------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function hashablePlan(plan: Pick<GatePlan, "offerId" | "spec" | "estimateLow" | "estimateHigh" | "maxSpend" | "currency" | "costPerHourUsd">) {
  return {
    offerId: plan.offerId,
    spec: plan.spec,
    estimateLow: plan.estimateLow,
    estimateHigh: plan.estimateHigh,
    maxSpend: plan.maxSpend,
    currency: plan.currency,
    costPerHourUsd: plan.costPerHourUsd,
  };
}

export async function hashPlan(plan: Parameters<typeof hashablePlan>[0]): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(hashablePlan(plan)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The effective ceiling for one request: the server constant, lowered by a
// caller-supplied value when that value is a finite non-negative number,
// never raised above the server constant.
export function effectiveCeilingUsdPerHour(requested?: number | null): number {
  if (typeof requested === "number" && Number.isFinite(requested) && requested >= 0) {
    return Math.min(APPROVAL_POLICY.standingCeilingUsdPerHour, requested);
  }
  return APPROVAL_POLICY.standingCeilingUsdPerHour;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Cost basis for the gate: the plan's upper estimate spread over its hours,
// i.e. the worst-case hourly rate the plan was approved at.
export function planCostPerHourUsd(estimateHigh: number, hours: number): number {
  return round2(estimateHigh / hours);
}

function isExpired(plan: GatePlan, now: Date): boolean {
  return now.getTime() > new Date(plan.expiresAt).getTime();
}

async function expireIfNeeded(store: GateStore, plan: GatePlan, now: Date): Promise<boolean> {
  if ((plan.status === "awaiting_approval" || plan.status === "approved") && isExpired(plan, now)) {
    plan.status = "expired";
    await store.save(plan);
    await store.appendEvent(plan.id, { status: "expired", note: "Plan expired before submission; a fresh plan is required." });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Human approval. Only an authenticated owner action in the edge function
// may call this — the planner has no route to it.
// ---------------------------------------------------------------------------

export async function approvePlan(
  store: GateStore,
  args: { planId: string; actorUserId: string; now?: Date },
): Promise<GateResult> {
  const now = args.now ?? new Date();
  const plan = await store.load(args.planId);
  if (!plan) return { ok: false, error: "Plan not found" };
  if (plan.userId !== args.actorUserId) return { ok: false, error: "Only the plan owner can approve this plan", status: plan.status };
  if (await expireIfNeeded(store, plan, now)) return { ok: false, error: "Plan has expired; create a fresh plan", status: "expired" };
  if (plan.status !== "awaiting_approval") {
    return { ok: false, error: `Cannot approve a plan in status ${plan.status}`, status: plan.status };
  }
  const currentHash = await hashPlan(plan);
  if (currentHash !== plan.planHash) {
    return { ok: false, error: "Plan contents do not match the recorded plan hash; create a fresh plan", status: plan.status };
  }
  plan.approval = {
    kind: "human",
    by: args.actorUserId,
    at: now.toISOString(),
    planHash: plan.planHash,
    costPerHourUsd: plan.costPerHourUsd,
    ceilingUsdPerHour: null,
  };
  plan.status = "approved";
  await store.save(plan);
  await store.appendEvent(plan.id, {
    status: "approved",
    note: `Approved by owner (human approval). Plan hash ${plan.planHash.slice(0, 12)}…, cost $${plan.costPerHourUsd.toFixed(2)}/hour.`,
  });
  return { ok: true, plan };
}

export async function rejectPlan(
  store: GateStore,
  args: { planId: string; actorUserId: string; now?: Date },
): Promise<GateResult> {
  const plan = await store.load(args.planId);
  if (!plan) return { ok: false, error: "Plan not found" };
  if (plan.userId !== args.actorUserId) return { ok: false, error: "Only the plan owner can reject this plan", status: plan.status };
  if (plan.status !== "awaiting_approval" && plan.status !== "approved") {
    return { ok: false, error: `Cannot reject a plan in status ${plan.status}`, status: plan.status };
  }
  plan.status = "rejected";
  await store.save(plan);
  await store.appendEvent(plan.id, { status: "rejected", note: "Rejected by owner." });
  return { ok: true, plan };
}

// ---------------------------------------------------------------------------
// Submission. The ONLY route to a job. Verifies, in order: ownership,
// terminal/expiry state, approval (standing policy evaluated here for
// under-ceiling plans still awaiting approval; a recorded approval
// otherwise), hash binding, and — for standing-policy approvals — a fresh
// cost check at submit time. Only then is the submitter invoked, and the
// plan becomes "submitted" only with a real job ID back from the gateway.
// ---------------------------------------------------------------------------

export async function submitPlanThroughGate(
  store: GateStore,
  submitter: JobSubmitter,
  args: { planId: string; actorUserId: string; now?: Date; requestedCeilingUsdPerHour?: number | null },
): Promise<GateResult> {
  const now = args.now ?? new Date();
  const plan = await store.load(args.planId);
  if (!plan) return { ok: false, error: "Plan not found" };
  if (plan.userId !== args.actorUserId) return { ok: false, error: "Only the plan owner can submit this plan", status: plan.status };
  if (plan.status === "submitted") {
    return { ok: false, error: "Plan has already been submitted", status: plan.status };
  }
  if (await expireIfNeeded(store, plan, now)) return { ok: false, error: "Plan has expired; create a fresh plan", status: "expired" };

  if (plan.status === "awaiting_approval") {
    // Standing policy: evaluated in server code, never by the caller. The
    // effective ceiling can only be at or below the server constant.
    const ceiling = effectiveCeilingUsdPerHour(args.requestedCeilingUsdPerHour);
    if (plan.costPerHourUsd > ceiling) {
      return {
        ok: false,
        error: `Plan costs $${plan.costPerHourUsd.toFixed(2)}/hour, above the $${ceiling.toFixed(2)}/hour standing-approval ceiling. A fresh human approval for this exact plan is required before submission.`,
        status: plan.status,
      };
    }
    const currentHash = await hashPlan(plan);
    if (currentHash !== plan.planHash) {
      return { ok: false, error: "Plan contents do not match the recorded plan hash; create a fresh plan", status: plan.status };
    }
    plan.approval = {
      kind: "standing_policy",
      by: APPROVAL_POLICY.standingApprover,
      at: now.toISOString(),
      planHash: plan.planHash,
      costPerHourUsd: plan.costPerHourUsd,
      ceilingUsdPerHour: ceiling,
    };
    plan.status = "approved";
    await store.save(plan);
    await store.appendEvent(plan.id, {
      status: "approved",
      note: `Approved by standing policy (cost $${plan.costPerHourUsd.toFixed(2)}/hour at or under the $${ceiling.toFixed(2)}/hour ceiling). Plan hash ${plan.planHash.slice(0, 12)}….`,
    });
  }

  if (plan.status !== "approved" || !plan.approval) {
    return { ok: false, error: `Plan in status ${plan.status} has no recorded approval and cannot be submitted`, status: plan.status };
  }

  // Hash binding, re-verified at submit time: the plan that runs must be
  // the plan that was approved, byte for byte.
  const currentHash = await hashPlan(plan);
  if (currentHash !== plan.planHash || currentHash !== plan.approval.planHash) {
    return { ok: false, error: "Plan was changed after approval (hash mismatch); re-approval of the changed plan is required", status: plan.status };
  }

  // Standing-policy approvals are re-checked at submit time: if the cost
  // no longer fits the ceiling it was granted under (or the server ceiling
  // has since dropped), the auto-approval does not carry.
  if (plan.approval.kind === "standing_policy") {
    const ceilingNow = Math.min(
      plan.approval.ceilingUsdPerHour ?? APPROVAL_POLICY.standingCeilingUsdPerHour,
      effectiveCeilingUsdPerHour(args.requestedCeilingUsdPerHour),
    );
    if (plan.costPerHourUsd > ceilingNow) {
      return { ok: false, error: "Plan cost no longer fits the standing-approval ceiling; a fresh human approval is required", status: plan.status };
    }
  }

  let jobId: string;
  try {
    const submitted = await submitter.submit(plan);
    jobId = submitted.jobId;
    if (!jobId) throw new Error("Execution path returned no job ID");
  } catch (e) {
    // Honest failure: no job exists, the plan stays approved (not
    // submitted), and the failure is on the audit trail.
    await store.appendEvent(plan.id, {
      status: "submit_failed",
      note: `Submission attempted and failed: ${e instanceof Error ? e.message : "unknown error"}. No job was created.`,
    });
    return { ok: false, error: e instanceof Error ? e.message : "Submission failed", status: plan.status };
  }

  plan.status = "submitted";
  plan.jobId = jobId;
  await store.save(plan);
  await store.appendEvent(plan.id, { status: "submitted", note: `Submitted through the approval gate. Job ID ${jobId}.` });
  return { ok: true, plan, jobId };
}
