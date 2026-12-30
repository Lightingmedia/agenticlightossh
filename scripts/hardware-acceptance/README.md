# Real-hardware acceptance suite (Phase 6, on demand only)

`run-acceptance.mjs` runs the full LightOS agent loop once against a real
GPU host connected to a real account, and archives the evidence as JSON in
`runs/`. It is the Phase 4 acceptance test from the agentic build plan.

**It is deliberately not part of `npm test` or CI.** Fixture tests prove
loop behaviour; only an archived PASS from this script proves the loop ran
on hardware. Do not wire it into an automated pipeline — it spends real
money (a real GPU host, a real job) and needs a human's credentials.

## Before you run it

Follow `deploy/AGENTIC_RUNBOOK.md` end to end: a GPU host (any provider or
your own hardware — Brev is not required) running the LightOS gateway and a
local model server, connected in Dashboard → Gateway Setup, with live
measured readings visible.

## Running it

```bash
LIGHTOS_SUPABASE_URL=https://<project>.supabase.co \
LIGHTOS_USER_JWT=<signed-in user access token> \
LIGHTOS_GATEWAY_URL=<gateway tunnel origin> \
LIGHTOS_GATEWAY_TOKEN=<gateway token> \
node scripts/hardware-acceptance/run-acceptance.mjs
```

- The JWT is the account holder's own session token (Supabase dashboard or
  browser session). Never commit it, never paste it into chat or an issue.
- If the plan the run creates costs more than the $25/hour standing
  ceiling, the run stops at the approval gate and reports
  `AWAITING_HUMAN_APPROVAL`. Re-run with `--approve` only when the account
  holder has seen the plan and wants the script to record their approval.
- Optional filters: `LIGHTOS_MODEL`, `LIGHTOS_ACCELERATOR`,
  `LIGHTOS_RUNTIME`, `LIGHTOS_REGION`, `LIGHTOS_TIMEOUT_MIN`.

## What a PASS means

Every step passed in order: gateway capacity read with real devices →
planner `plan_ready` → exchange plan in `awaiting_approval` with a plan
hash → gate submission returning a job ID → an idempotent retry replaying
the same job ID → a **verified** outcome whose job status was re-read from
the gateway (Phase 5 `verify_outcome`) → an independent direct gateway job
read matching that status. The archived JSON in `runs/` is the evidence:
keep it with the release record.
