import { describe, expect, it } from "vitest";
import {
  hashPlan,
  type GatePlan,
  type GateStore,
  type JobSubmitter,
} from "../../supabase/functions/_shared/approval-gate";
import {
  submitPlanIdempotent,
  verifyOutcome,
  type JobReader,
  type OutcomeRecord,
  type OutcomeStore,
  type SubmissionRecord,
  type SubmissionStore,
} from "../../supabase/functions/_shared/loop-state";

// Fixture-based checks for Phase 5 loop state: idempotent submission and
// verified outcomes. Stores are in-memory, the gateway reader is scripted —
// no database, no gateway, no live model. These prove record behaviour,
// not hardware execution.

const OWNER = "user-owner";
const NOW = new Date("2026-12-30T12:00:00Z");
const FUTURE = new Date(NOW.getTime() + 10 * 60_000).toISOString();

class MemoryGateStore implements GateStore {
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
}

class MemorySubmissionStore implements SubmissionStore {
  records = new Map<string, SubmissionRecord>();
  async findSubmission(userId: string, idempotencyKey: string) {
    return this.records.get(`${userId}:${idempotencyKey}`) ?? null;
  }
  async recordSubmission(record: SubmissionRecord) {
    const key = `${record.userId}:${record.idempotencyKey}`;
    if (this.records.has(key)) throw new Error("duplicate key");
    this.records.set(key, record);
  }
}

class MemoryOutcomeStore implements OutcomeStore {
  outcomes: OutcomeRecord[] = [];
  async saveOutcome(outcome: OutcomeRecord) {
    this.outcomes.push(structuredClone(outcome));
  }
  async loadOutcome(planId: string) {
    return this.outcomes.filter((o) => o.planId === planId).at(-1) ?? null;
  }
}

let seq = 0;
async function makePlan(store: MemoryGateStore, costPerHourUsd = 10): Promise<GatePlan> {
  const plan: GatePlan = {
    id: `plan-${++seq}`,
    userId: OWNER,
    offerId: "offer-1",
    spec: { workloadType: "inference", artifact: "llama-3.1-8b", runtime: "CUDA 12", accelerator: "L40S", count: 1, hours: 1 },
    estimateLow: costPerHourUsd,
    estimateHigh: costPerHourUsd,
    maxSpend: costPerHourUsd,
    currency: "USD",
    costPerHourUsd,
    status: "awaiting_approval",
    planHash: "",
    idempotencyKey: `idem-key-${seq}-abcdefgh`,
    expiresAt: FUTURE,
    approval: null,
    jobId: null,
  };
  plan.planHash = await hashPlan(plan);
  await store.save(plan);
  return plan;
}

function countingSubmitter() {
  const calls: GatePlan[] = [];
  const submitter: JobSubmitter = {
    async submit(plan) {
      calls.push(plan);
      return { jobId: `job-${calls.length}` };
    },
  };
  return { submitter, calls };
}

describe("Phase 5 — idempotent submission", () => {
  it("a retried submit with the same idempotency key returns the original job ID and never creates a second job", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const plan = await makePlan(gate);
    const { submitter, calls } = countingSubmitter();

    const first = await submitPlanIdempotent(gate, subs, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.jobId).toBe("job-1");
      expect(first.deduplicated).toBe(false);
    }
    expect(calls).toHaveLength(1);

    // The retry: same plan, same key — e.g. the first response was lost.
    const retry = await submitPlanIdempotent(gate, subs, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.jobId).toBe("job-1");
      expect(retry.deduplicated).toBe(true);
    }
    expect(calls).toHaveLength(1); // gateway submitter never ran twice
    expect(subs.records.size).toBe(1);
  });

  it("refuses an idempotency key that was already used for a different plan", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const planA = await makePlan(gate);
    const planB = await makePlan(gate);
    // Force the collision a buggy client would create: same key, two plans.
    const storedB = await gate.load(planB.id);
    storedB!.idempotencyKey = planA.idempotencyKey;
    storedB!.planHash = await hashPlan(storedB!);
    await gate.save(storedB!);

    const { submitter, calls } = countingSubmitter();
    const first = await submitPlanIdempotent(gate, subs, submitter, { planId: planA.id, actorUserId: OWNER, now: NOW });
    expect(first.ok).toBe(true);
    const clash = await submitPlanIdempotent(gate, subs, submitter, { planId: planB.id, actorUserId: OWNER, now: NOW });
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.error).toContain("different plan");
    expect(calls).toHaveLength(1);
  });

  it("a failed first submit writes no dedupe record, so a later retry can still succeed", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const plan = await makePlan(gate);
    const failing: JobSubmitter = { async submit() { throw new Error("Runtime gateway returned 501"); } };
    const failed = await submitPlanIdempotent(gate, subs, failing, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(failed.ok).toBe(false);
    expect(subs.records.size).toBe(0);

    const { submitter } = countingSubmitter();
    const retried = await submitPlanIdempotent(gate, subs, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    expect(retried.ok).toBe(true);
    expect(subs.records.size).toBe(1);
  });
});

describe("Phase 5 — outcome verification", () => {
  async function submittedPlan(gate: MemoryGateStore, subs: MemorySubmissionStore): Promise<GatePlan> {
    const plan = await makePlan(gate);
    const { submitter } = countingSubmitter();
    const res = await submitPlanIdempotent(gate, subs, submitter, { planId: plan.id, actorUserId: OWNER, now: NOW });
    if (!res.ok) throw new Error("setup submit failed");
    return (await gate.load(plan.id))!;
  }

  it("records a succeeded outcome linked to the plan hash, with the telemetry read-back stored as returned", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const outcomes = new MemoryOutcomeStore();
    const plan = await submittedPlan(gate, subs);
    const telemetry = { totals: { devices: 1 }, devices: [{ name: "L40S", utilisation_pct: 12 }] };
    const reader: JobReader = {
      async getJob(jobId) {
        expect(jobId).toBe("job-1");
        return { job_id: jobId, status: "succeeded", metrics: { duration_s: 1.25, gpu_cost_usd: 0.001 } };
      },
      async readTelemetry() { return telemetry; },
    };
    const outcome = await verifyOutcome(plan, reader, outcomes, { now: NOW });
    expect(outcome.verification).toBe("verified");
    expect(outcome.outcome).toBe("succeeded");
    expect(outcome.planId).toBe(plan.id);
    expect(outcome.planHash).toBe(plan.planHash);
    expect(outcome.telemetry).toEqual(telemetry);
    expect(outcome.jobMetrics).toEqual({ duration_s: 1.25, gpu_cost_usd: 0.001 });
    expect(await outcomes.loadOutcome(plan.id)).toEqual(outcome);
  });

  it("records a failed job as failed — the submit response alone never marks success", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const outcomes = new MemoryOutcomeStore();
    const plan = await submittedPlan(gate, subs);
    const reader: JobReader = {
      async getJob(jobId) { return { job_id: jobId, status: "failed", error: "model server exited" }; },
      async readTelemetry() { throw new Error("must not be needed for a failed job"); },
    };
    const outcome = await verifyOutcome(plan, reader, outcomes, { now: NOW });
    expect(outcome.verification).toBe("verified");
    expect(outcome.outcome).toBe("failed");
    expect(outcome.jobStatus).toBe("failed");
  });

  it("leaves the outcome unverified when no gateway read is available", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const outcomes = new MemoryOutcomeStore();
    const plan = await submittedPlan(gate, subs);
    const reader: JobReader = {
      async getJob() { return null; }, // gateway unconfigured / unreachable
      async readTelemetry() { return null; },
    };
    const outcome = await verifyOutcome(plan, reader, outcomes, { now: NOW });
    expect(outcome.verification).toBe("unverified");
    expect(outcome.outcome).toBe("unknown");
    expect(outcome.note).toContain("unverified");
  });

  it("refuses to link an outcome when the plan contents changed after approval (hash mismatch)", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const outcomes = new MemoryOutcomeStore();
    const plan = await submittedPlan(gate, subs);
    const tampered: GatePlan = { ...plan, spec: { ...plan.spec, artifact: "a-different-model" } };
    const reader: JobReader = {
      async getJob() { throw new Error("reader must not be consulted for a tampered plan"); },
      async readTelemetry() { return null; },
    };
    const outcome = await verifyOutcome(tampered, reader, outcomes, { now: NOW });
    expect(outcome.verification).toBe("unverified");
    expect(outcome.outcome).toBe("unknown");
    expect(outcome.note).toContain("hash");
  });

  it("a still-running job is read-verified but claims no outcome yet", async () => {
    const gate = new MemoryGateStore();
    const subs = new MemorySubmissionStore();
    const outcomes = new MemoryOutcomeStore();
    const plan = await submittedPlan(gate, subs);
    const reader: JobReader = {
      async getJob(jobId) { return { job_id: jobId, status: "running" }; },
      async readTelemetry() { return null; },
    };
    const outcome = await verifyOutcome(plan, reader, outcomes, { now: NOW });
    expect(outcome.verification).toBe("verified");
    expect(outcome.outcome).toBe("unknown");
    expect(outcome.jobStatus).toBe("running");
  });
});
