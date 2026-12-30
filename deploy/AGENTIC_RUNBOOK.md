# Agentic first-loop runbook (Phase 4) — provider-agnostic

This runbook takes LightOS from "agent built in code" to "agent proven on
hardware": one full loop — intent → real capacity read → plan → approval
record → job ID → telemetry read-back — on one real GPU host, with the
evidence archived. It is the only step of the agentic build that needs a
host and money, and both are the founder's actions, listed at the end.

**No specific cloud is required.** The gateway + vLLM need exactly one
thing: an SSH-reachable Linux host with an NVIDIA GPU, Docker, and the
NVIDIA Container Toolkit. Brev is **not** the path — the material under
`deploy/brev/` is kept for the website-hosting case it was written for and
is optional/legacy for this runbook.

## Host options, in order of preference

### 1. A GPU host you already control (no new spend)

Your own NVIDIA hardware, or a cluster you already have access to. If the
host is already connected in Dashboard → Gateway Setup (the per-account
encrypted connection path), skip to step 3 — the loop can run against it
as soon as a model server is up (step 2).

### 2. A pay-per-hour GPU rental (not Brev)

Any provider that gives you an SSH-reachable instance with Docker works.
Single modest GPUs, all far under the $25/hour standing-approval ceiling.
Prices below were read from the providers' own public pricing pages on
**Dec 30, 2026** and are subject to change — confirm the live rate at
sign-up:

| Provider | Instance | Price (checked Dec 30, 2026) | Source |
|---|---|---|---|
| RunPod | 1× L40S 48GB (Secure Cloud) | $1.09/hr | runpod.io/pricing |
| RunPod | 1× L4 24GB | $0.69/hr | runpod.io/pricing |
| RunPod | 1× RTX 4090 24GB | $0.89/hr | runpod.io/pricing |
| Lambda | 1× A100 40GB | $1.99/GPU/hr | lambda.ai/pricing |
| Lambda | 1× Tesla V100 16GB | $0.79/GPU/hr | lambda.ai/pricing |
| Vast.ai | marketplace, per-second billing | no fixed list price — live rate shown in the console at rental time | vast.ai/pricing |

Recommendation for the first loop: **RunPod 1× L40S 48GB at $1.09/hr** —
48GB runs a small vLLM model comfortably, per-second billing, and a full
acceptance run (an hour of host time, generously) costs on the order of
**$1–2 of host time**. Sign-up, payment method, and instance creation are
the founder's steps; nothing in this repo creates accounts or spends.

> Cost exposure note: the exposure is the host's hourly rate for as long
> as it runs — stop/delete the instance when the run is done. The plan the
> agent submits is separately capped by the approval gate: plans at or
> under $25/hour proceed under standing approval, above it a human must
> approve. The host rate above is an estimate from public pricing, labelled
> as such; the plan cost the gate checks comes from the exchange catalog,
> not from this table.

### 3. Brev (optional / legacy)

Still works — the gateway README's quick start was written against it —
but it is one option among many, not a dependency. Do not block the first
loop on Brev credits.

## Steps

### 1. Get a host (founder)

Pick option 1 or 2 above. You need: SSH access, an NVIDIA GPU visible to
`nvidia-smi`, Docker + NVIDIA Container Toolkit installed (most GPU rental
images ship both; verify with `docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi`).

### 2. Stand up the gateway + model server on the host

Follow `gateway/README.md` — the steps are host-generic despite the Brev
heading on its quick start:

```bash
# on the host, from a clone/copy of this repo
cd gateway
cp .env.example .env
sed -i "s/^LIGHTOS_GATEWAY_TOKEN=<redacted> rand -hex 24)/" .env
# enable the local vLLM model server so /v1/jobs can run:
#   set COMPOSE_PROFILES=quick,inference and VLLM_URL=http://vllm:8000 in .env
docker compose up -d --build
```

Verify locally on the host before connecting anything:

```bash
set -a; . ./.env; set +a
URL=$(docker compose logs tunnel-quick 2>/dev/null | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1)
curl -s "$URL/healthz"   # expect gpu_count >= 1
curl -s -H "Authorization: Bearer $LIGHTOS_GATEWAY_TOKEN" "$URL/v1/fabric/capacity?runtime=cuda"
# expect totals.devices >= 1 with measured readings — a `reason` and 0
# devices means the container has no GPU access; fix that first
# (gateway/README.md troubleshooting table).
```

(NIM instead of vLLM is supported — `gateway/NIM.md` — and needs your NGC
key entered **on the host only**. Never paste keys into chat, issues, or
this repo.)

### 3. Connect the host to your account

In the LightOS app: Dashboard → Gateway Setup. Either save the gateway URL
+ token through the secure secret form (deployment connection), or use the
per-account encrypted connection / `lightos cuda` setup-code flow — both
already exist; this runbook adds no new connection machinery. Confirm
**Test connection** passes and the *Live GPU usage & cost* panel shows
measured readings from the host.

### 4. Run the acceptance suite

From `scripts/hardware-acceptance/README.md`, on your own machine with
your own session token:

```bash
LIGHTOS_SUPABASE_URL=https://<project>.supabase.co \
LIGHTOS_USER_JWT=<your signed-in access token> \
LIGHTOS_GATEWAY_URL=<gateway tunnel origin> \
LIGHTOS_GATEWAY_TOKEN=<gateway token> \
node scripts/hardware-acceptance/run-acceptance.mjs
```

Set `LIGHTOS_ACCELERATOR` / `LIGHTOS_RUNTIME` / `LIGHTOS_REGION` to match
the host if the catalog pick needs help. If the plan lands above $25/hour
it stops at the gate with `AWAITING_HUMAN_APPROVAL` — re-run with
`--approve` only after you've seen the plan and want your approval
recorded.

### 5. Stop the spend

Delete/stop the rental instance (or leave your own host running — your
call). Keep the archived report.

## Success evidence — what a completed first loop looks like

The acceptance run archives `scripts/hardware-acceptance/runs/<timestamp>.json`
with verdict PASS only when **all** of these are present, in order:

1. **Intent** — the planner request recorded in the report.
2. **Real capacity read** — gateway `/v1/fabric/capacity` returning
   `totals.devices >= 1` with measured readings from the actual host.
3. **Plan** — planner verdict `plan_ready` and an exchange plan in
   `awaiting_approval` with a plan hash and a $/hour cost.
4. **Approval record** — standing-policy (≤ $25/hr) or human, bound to
   that plan hash, in `exchange_workload_events`.
5. **Job ID** — returned by the gateway's `POST /v1/jobs` through the
   gate; an idempotent retry replays the same ID.
6. **Telemetry read-back** — a Phase 5 `verify_outcome` record with
   `verification: "verified"` whose job status was re-read from the
   gateway, cross-checked by a direct `GET /v1/jobs/<id>`.

Anything less is not a completed loop: fixture tests passing is not
hardware proof, and a submit response without the read-back is not an
outcome.

## What remains for the founder (the only blockers)

1. Choose/create the host (option 1 or 2 above) — account, payment, and
   instance creation are yours; estimated first-run cost $1–2 of host time
   at the recommended instance.
2. If using NIM: place the NGC key on the host (vLLM avoids this).
3. Provide your signed-in session token to the acceptance script locally
   at run time (never shared, never committed).
4. Afterwards: the repo licence decision (Phase 7) — unrelated to the
   loop, still yours.
