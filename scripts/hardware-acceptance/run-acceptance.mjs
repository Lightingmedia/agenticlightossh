#!/usr/bin/env node
// LightOS real-hardware acceptance run (build plan Phase 6, second half).
//
// This script is ON DEMAND ONLY. It is not part of `npm test`, not part of
// CI, and must never be wired into either: it runs the full agent loop
// against a REAL GPU host connected to a REAL signed-in account —
//   capacity read -> planner plan -> exchange plan -> approval gate ->
//   job submit -> gateway job read-back -> verified outcome
// and archives the evidence as JSON under runs/. Fixture tests passing is
// not hardware proof; a dated, archived PASS from this script is the
// Phase 4 acceptance evidence.
//
// The host can be ANY SSH-reachable NVIDIA GPU machine running the LightOS
// gateway + a local model server (vLLM or NIM) and connected in the
// dashboard (see deploy/AGENTIC_RUNBOOK.md). No specific cloud is assumed.
//
// Required environment (never commit these; the JWT and gateway token are
// the account holder's own credentials, used only from their machine):
//   LIGHTOS_SUPABASE_URL    e.g. https://<project>.supabase.co
//   LIGHTOS_USER_JWT        the signed-in user's access token
//   LIGHTOS_GATEWAY_URL     the connected host's gateway tunnel origin
//   LIGHTOS_GATEWAY_TOKEN   that gateway's token
// Optional:
//   LIGHTOS_MODEL           model artifact for the plan (default below)
//   LIGHTOS_ACCELERATOR     accelerator name the catalog offer must match
//   LIGHTOS_RUNTIME         runtime string the offer must match
//   LIGHTOS_REGION          region the offer must be in (optional filter)
//   LIGHTOS_TIMEOUT_MIN     outcome polling budget (default 15)
// Flags:
//   --approve               if the plan costs more than the $25/hr standing
//                           ceiling, record the owner's human approval via
//                           the exchange approve action. Without this flag
//                           the run stops at the gate and reports
//                           AWAITING_HUMAN_APPROVAL (a valid, honest stop).
//
// Exit code 0 only when every step passed and the outcome is VERIFIED.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const REQUIRED = ["LIGHTOS_SUPABASE_URL", "LIGHTOS_USER_JWT", "LIGHTOS_GATEWAY_URL", "LIGHTOS_GATEWAY_TOKEN"];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing required environment: ${missing.join(", ")}`);
  console.error("See scripts/hardware-acceptance/README.md for setup.");
  process.exit(2);
}

const SUPABASE_URL = env.LIGHTOS_SUPABASE_URL.replace(/\/$/, "");
const JWT = env.LIGHTOS_USER_JWT;
const GATEWAY_URL = env.LIGHTOS_GATEWAY_URL.replace(/\/$/, "");
const GATEWAY_TOKEN = env.LIGHTOS_GATEWAY_TOKEN;
const MODEL = env.LIGHTOS_MODEL ?? "llama-3.1-8b-instruct";
const APPROVE = process.argv.includes("--approve");
const TIMEOUT_MS = (Number(env.LIGHTOS_TIMEOUT_MIN ?? 15) || 15) * 60_000;

const report = { started_at: new Date().toISOString(), steps: [], verdict: "FAIL" };
const step = (name, ok, detail) => {
  report.steps.push({ name, ok, detail, at: new Date().toISOString() });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  return ok;
};

async function callJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}
const fn = (name, body) =>
  callJson(`${SUPABASE_URL}/functions/v1/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${JWT}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const gw = (path) =>
  callJson(`${GATEWAY_URL}${path}`, { headers: { Authorization: `Bearer ${GATEWAY_TOKEN}`, Accept: "application/json" } });

async function main() {
  // 1. Real capacity read, straight from the gateway on the host.
  const cap = await gw("/v1/fabric/capacity?runtime=cuda");
  const devices = cap.body?.totals?.devices ?? 0;
  if (!step("gateway capacity read", cap.status === 200 && devices > 0,
    cap.status === 200 ? `${devices} GPU device(s) visible` : `gateway returned ${cap.status}: ${cap.body?.reason ?? "no reason given"}`)) return;

  // 2. Planner: intent -> validated, costed plan (Phase 2 loop).
  const planner = await fn("agent-planner", {
    goal: `Acceptance run: plan a small inference deployment of ${MODEL} on the connected host.`,
    intent: {
      workloadClass: "inference", model: MODEL, runtime: "cuda", objective: "lowest_cost",
      acceleratorCount: 1, minimumMemoryGiB: 16, region: "local", maxCostPerHourUsd: 25,
    },
  });
  if (!step("planner produces a plan", planner.status === 200 && planner.body?.status === "plan_ready",
    `planner status: ${planner.body?.status ?? planner.status}`)) return;
  report.planner = { status: planner.body.status, estimated_cost_per_hour_usd: planner.body.estimatedCostPerHourUsd, executed: planner.body.executed };

  // 3. Exchange plan: pick the first catalog offer matching the host spec.
  const catalog = await fn("exchange-api", { action: "catalog" });
  const offers = catalog.body?.offers ?? [];
  const offer = offers.find((o) =>
    o.kind !== "unsupported" && o.kind !== "quote_required" &&
    typeof o.price_per_hour === "number" &&
    (!env.LIGHTOS_ACCELERATOR || o.accelerator === env.LIGHTOS_ACCELERATOR) &&
    (!env.LIGHTOS_RUNTIME || o.runtime === env.LIGHTOS_RUNTIME) &&
    (!env.LIGHTOS_REGION || o.region === env.LIGHTOS_REGION));
  if (!step("catalog has an eligible offer for this host", !!offer,
    offer ? `offer ${offer.id} (${offer.accelerator}, $${offer.price_per_hour}/hr)` : `${offers.length} offers, none eligible — set LIGHTOS_ACCELERATOR/LIGHTOS_RUNTIME to match the host`)) return;

  const spec = {
    workloadType: "inference", artifact: MODEL, runtime: offer.runtime, accelerator: offer.accelerator,
    count: 1, minMemoryGb: Math.min(16, offer.memory_gb ?? 16), allowedRegions: [offer.region],
    budget: 100, currency: offer.currency ?? "USD", interruptible: true, checkpoint: false, hours: 1,
  };
  const idempotencyKey = `acceptance-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const planned = await fn("exchange-api", { action: "plan", offer_id: offer.id, spec, idempotency_key: idempotencyKey });
  const workload = planned.body?.workload;
  if (!step("exchange plan recorded as awaiting_approval", planned.status === 201 && workload?.status === "awaiting_approval",
    `plan ${workload?.id ?? "?"} at $${workload?.cost_per_hour_usd ?? "?"}/hr, hash ${String(workload?.plan_hash ?? "").slice(0, 12)}…`)) return;
  report.workload_id = workload.id;
  report.plan_hash = workload.plan_hash;
  report.cost_per_hour_usd = workload.cost_per_hour_usd;

  // 4. Submit through the gate. Under the $25 standing ceiling this records
  //    a standing-policy approval; above it, a human approval is required —
  //    recorded only when the account holder runs this with --approve.
  let submitted = await fn("exchange-api", { action: "submit", workload_id: workload.id });
  if (submitted.status !== 200 && Number(workload.cost_per_hour_usd) > 25) {
    if (!APPROVE) {
      step("approval gate", true, `plan is above the $25/hr standing ceiling and no --approve flag was given; stopped at the gate as designed (AWAITING_HUMAN_APPROVAL)`);
      report.verdict = "AWAITING_HUMAN_APPROVAL";
      return;
    }
    const approved = await fn("exchange-api", { action: "approve", workload_id: workload.id });
    if (!step("human approval recorded", approved.status === 200, `approve -> ${approved.status}`)) return;
    submitted = await fn("exchange-api", { action: "submit", workload_id: workload.id });
  }
  if (!step("job submitted through the gate", submitted.status === 200 && !!submitted.body?.job_id,
    submitted.status === 200 ? `job ${submitted.body.job_id}` : `submit -> ${submitted.status}: ${submitted.body?.error ?? ""}`)) return;
  report.job_id = submitted.body.job_id;

  // 4b. Idempotency: an immediate retry must replay the same job ID.
  const retry = await fn("exchange-api", { action: "submit", workload_id: workload.id });
  step("idempotent retry replays the same job", retry.status === 200 && retry.body?.job_id === report.job_id,
    retry.status === 200 ? `retry job ${retry.body.job_id}, deduplicated=${retry.body.deduplicated}` : `retry -> ${retry.status}`);

  // 5. Outcome verification: poll until the gateway's own job record closes
  //    the loop (Phase 5 verify_outcome), never the submit response.
  const deadline = Date.now() + TIMEOUT_MS;
  let outcome = null;
  while (Date.now() < deadline) {
    const checked = await fn("exchange-api", { action: "verify_outcome", workload_id: workload.id });
    outcome = checked.body?.outcome ?? null;
    if (outcome && outcome.verification === "verified" && outcome.outcome !== "unknown") break;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const okOutcome = !!outcome && outcome.verification === "verified" && outcome.outcome === "succeeded";
  step("verified outcome from gateway read-back", okOutcome,
    outcome ? `verification=${outcome.verification} outcome=${outcome.outcome} job_status=${outcome.jobStatus}` : "no outcome returned");
  if (outcome) report.outcome = outcome;

  // 6. Independent cross-check: read the job straight from the gateway.
  const direct = await gw(`/v1/jobs/${encodeURIComponent(report.job_id)}`);
  step("gateway job record matches", direct.status === 200 && direct.body?.status === outcome?.jobStatus,
    `gateway reports job status ${direct.body?.status ?? direct.status}`);

  report.verdict = report.steps.every((s) => s.ok) && okOutcome ? "PASS" : "FAIL";
}

main()
  .catch((e) => {
    step("run completed without harness error", false, e instanceof Error ? e.message : String(e));
    report.verdict = "FAIL";
  })
  .finally(() => {
    report.finished_at = new Date().toISOString();
    const dir = join(dirname(fileURLToPath(import.meta.url)), "runs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${report.started_at.replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(`\nVerdict: ${report.verdict}`);
    console.log(`Evidence archived: ${file}`);
    process.exit(report.verdict === "PASS" ? 0 : 1);
  });
