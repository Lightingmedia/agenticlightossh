# Changelog

## Agentic build — Phases 0.5–7 (Dec 29–30, 2026)

The build that turns LightOS from a workspace with agent parts into an
agent with a complete, gated loop in code:
intent → capacity → plan → approval → execution → verified outcome.

- **Phase 0.5 — machine-readable entry points.** `public/llms.txt` and
  `public/llms-full.txt`: grounded, claims-labelled descriptions of LightOS
  for external agents.
- **Phase 1 — fake tools removed.** The two demonstration MCP tools (a
  hard-coded agent list, a random-number fabric telemetry tool) were
  deleted from the MCP surface, handlers, source and manifest. The surface
  is now exactly six real tools.
- **Phase 2 — Gemini planner.** `agent-planner` edge function +
  `_shared/planner-core.ts`: a Gemini loop over the real plan-only tools.
  The verdict (plan_ready / infeasible / over_budget / no_host) is computed
  in code from tool results; the tool allowlist is enforced in code; the
  planner has no execution tool and never sees a gateway token.
- **Phase 3 — approval gate.** `_shared/approval-gate.ts` + exchange-api:
  plans start as `awaiting_approval` (self-approval removed); approvals are
  recorded and bound to the plan's SHA-256 hash; standing approval for
  plans at or under **$25/hour**, fresh human approval above; submission
  re-verifies owner, state, hash and cost at submit time.
- **Phase 5 — persistent loop state.** Migration `0012_loop_state.sql`
  (`planner_runs`, `job_submissions`, `workload_outcomes`); planner runs
  are persisted, not just logged; submission is idempotent per idempotency
  key (a retry returns the original job ID); outcomes are verified by
  re-reading the gateway's job record and telemetry and are stored as
  `unverified` when no read is available.
- **Phase 6 — evals + hardware acceptance.** `src/test/planner-evals.test.ts`:
  fixture eval suite (refuses infeasible, flags over-budget at the standing
  and user ceilings, never claims execution without a job ID, honest
  no-host, exact MCP surface) including a negative control that catches a
  reintroduced `Math.random()` telemetry tool.
  `scripts/hardware-acceptance/`: the on-demand real-hardware suite —
  deliberately not part of `npm test` or CI.
- **Phase 7 — release hygiene.** `.env`, `.env.development` and
  `.env.production` removed from the tree (they held only public
  VITE_/publishable values and placeholder keys — no secret rotation
  needed); `.env.example` now lists variable names only; `.gitignore`
  blocks real env files. `skills/lightos-cluster-audit/SKILL.md` ships.
- **Phase 4 — prepared, not run.** The live loop needs one connected GPU
  host. `deploy/AGENTIC_RUNBOOK.md` is provider-agnostic (own hardware
  first, then any pay-per-hour rental — Brev optional/legacy) and ends at
  the founder's steps: create/fund a host, connect it, run the acceptance
  suite. **No live run has happened yet; nothing in this changelog claims
  hardware proof.**

### Pending founder decisions

- **Licence:** not selected. The README's stance stands — the repository
  is not licensed for redistribution as open source until the founder
  picks a licence.
- **Phase 4 host:** see above.
