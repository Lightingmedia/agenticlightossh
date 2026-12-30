-- Phase 5: durable loop state — planner runs, idempotent submissions,
-- verified outcomes. The chain intent -> plan -> approval -> job -> outcome
-- becomes queryable history instead of console logs and in-memory state.
-- Tables follow the exchange pattern from 0006: RLS on, owner-only reads;
-- writes happen through the service-role edge functions.

CREATE TABLE public.planner_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  goal text NOT NULL,
  status text NOT NULL,
  plan jsonb,
  plan_hash text,
  validation jsonb,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  estimated_cost_per_hour_usd numeric,
  budget_ceiling_usd numeric,
  reply text,
  tool_log jsonb NOT NULL DEFAULT '[]'::jsonb,
  iterations integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.planner_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own planner runs" ON public.planner_runs FOR SELECT TO authenticated USING (user_id = auth.uid());

-- One row per (user, idempotency key): the dedupe record that makes a
-- retried submit return the original job ID instead of creating a second
-- job. The unique constraint is the enforcement; the edge function checks
-- it before submitting and writes it after a successful submit.
CREATE TABLE public.job_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  workload_id uuid NOT NULL REFERENCES public.exchange_workloads(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  plan_hash text NOT NULL,
  job_id text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT job_submissions_user_key_unique UNIQUE (user_id, idempotency_key)
);
ALTER TABLE public.job_submissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own job submissions" ON public.job_submissions FOR SELECT TO authenticated USING (user_id = auth.uid());

-- The verified outcome of a submitted plan, linked by workload id AND plan
-- hash. verification stays 'unverified' until the gateway itself has been
-- re-read; a submit response alone never closes the loop.
CREATE TABLE public.workload_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workload_id uuid NOT NULL REFERENCES public.exchange_workloads(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  job_id text NOT NULL,
  plan_hash text NOT NULL,
  verification text NOT NULL,
  outcome text NOT NULL,
  job_status text,
  job_metrics jsonb,
  telemetry jsonb,
  note text,
  checked_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.workload_outcomes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own workload outcomes" ON public.workload_outcomes FOR SELECT TO authenticated USING (user_id = auth.uid());
