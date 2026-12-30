-- Phase 3: real approval gate for exchange workloads.
-- A plan no longer approves itself: new plans start as awaiting_approval,
-- and an approval is a recorded, hash-bound act (human or standing policy).
ALTER TABLE public.exchange_workloads ALTER COLUMN status SET DEFAULT 'awaiting_approval';
ALTER TABLE public.exchange_workloads ADD COLUMN plan_hash text;
ALTER TABLE public.exchange_workloads ADD COLUMN cost_per_hour_usd numeric;
ALTER TABLE public.exchange_workloads ADD COLUMN approval_kind text;
ALTER TABLE public.exchange_workloads ADD COLUMN approved_by text;
ALTER TABLE public.exchange_workloads ADD COLUMN approved_at timestamp with time zone;
ALTER TABLE public.exchange_workloads ADD COLUMN approved_plan_hash text;
ALTER TABLE public.exchange_workloads ADD COLUMN approved_cost_per_hour_usd numeric;
ALTER TABLE public.exchange_workloads ADD COLUMN approval_ceiling_usd numeric;
ALTER TABLE public.exchange_workloads ADD COLUMN job_id text;
