-- Merge federis_department_quotas into federis_departments.
--
-- The relationship between the two tables was always genuinely 1:1 (one
-- quota row per department, never many) — splitting quota into its own
-- table bought no real normalization benefit, and cost real correctness:
-- every read query had to INNER JOIN the two tables (department-admin.ts,
-- quota-admin.ts, quota-engine.ts, execution-governance.ts), and nothing
-- enforced that a department row could never exist without a matching
-- quota row except each call site remembering to insert both together in
-- one transaction. Migration 0050's directory backfill didn't, producing
-- departments that exist (and block their code from being reused) but are
-- permanently invisible in every admin listing because the INNER JOIN
-- silently excludes them. Merging the columns onto federis_departments
-- makes that class of bug structurally impossible.
alter table federis_departments
  add column if not exists token_budget_monthly bigint not null default 0,
  add column if not exists gpu_mig_slices integer not null default 0,
  add column if not exists gpu_priority_class text not null default 'BEST_EFFORT',
  add column if not exists gpu_burst_limit integer not null default 0,
  add column if not exists gpu_scheduling_weight integer not null default 50,
  add column if not exists gpu_preemption_policy text not null default 'NEVER',
  add column if not exists gpu_share_percent numeric(5,2) not null default 0,
  add column if not exists rate_limit_rpm integer not null default 60,
  add column if not exists rate_limit_tokens_per_min integer not null default 100000,
  add column if not exists max_concurrent_requests integer not null default 10,
  add column if not exists max_concurrent_users integer not null default 50,
  add column if not exists monthly_gpu_hours_budget numeric(10,2) not null default 0,
  add column if not exists cost_rate_per_hour numeric(10,2) not null default 850.00,
  add column if not exists effective_from timestamptz,
  add column if not exists effective_until timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'federis_departments_gpu_priority_class_chk') then
    alter table federis_departments
      add constraint federis_departments_gpu_priority_class_chk
      check (gpu_priority_class in ('GUARANTEED', 'BURSTABLE', 'BEST_EFFORT'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'federis_departments_gpu_preemption_policy_chk') then
    alter table federis_departments
      add constraint federis_departments_gpu_preemption_policy_chk
      check (gpu_preemption_policy in ('NEVER', 'LOWER_PRIORITY', 'AFTER_GRACE_PERIOD'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'federis_departments_gpu_scheduling_weight_chk') then
    alter table federis_departments
      add constraint federis_departments_gpu_scheduling_weight_chk
      check (gpu_scheduling_weight between 1 and 100);
  end if;
end $$;

-- Backfill from the existing quota table wherever a matching row exists.
-- This migration drops federis_department_quotas below once the backfill
-- runs, so a replay (this file re-executes on every boot, same as every
-- other migration) would otherwise fail with "relation does not exist" the
-- moment the table is already gone from a prior successful run. Guarded
-- dynamically since UPDATE ... FROM can't reference a table conditionally
-- in plain SQL the way ALTER TABLE IF EXISTS or INSERT-with-a-guard-column
-- can.
do $$
begin
  if to_regclass('federis_department_quotas') is not null then
    update federis_departments d
    set token_budget_monthly = q.token_budget_monthly,
        gpu_mig_slices = q.gpu_mig_slices,
        gpu_priority_class = q.gpu_priority_class,
        gpu_burst_limit = q.gpu_burst_limit,
        gpu_scheduling_weight = coalesce(q.gpu_scheduling_weight, d.gpu_scheduling_weight),
        gpu_preemption_policy = coalesce(q.gpu_preemption_policy, d.gpu_preemption_policy),
        gpu_share_percent = q.gpu_share_percent,
        rate_limit_rpm = coalesce(q.rate_limit_rpm, d.rate_limit_rpm),
        rate_limit_tokens_per_min = coalesce(q.rate_limit_tokens_per_min, d.rate_limit_tokens_per_min),
        max_concurrent_requests = coalesce(q.max_concurrent_requests, d.max_concurrent_requests),
        max_concurrent_users = q.max_concurrent_users,
        monthly_gpu_hours_budget = coalesce(q.monthly_gpu_hours_budget, d.monthly_gpu_hours_budget),
        cost_rate_per_hour = coalesce(q.cost_rate_per_hour, d.cost_rate_per_hour),
        effective_from = q.effective_from,
        effective_until = q.effective_until
    from federis_department_quotas q
    where q.dept_id = d.dept_id;
  end if;
end $$;

-- Any department row with no matching quota row (this is the actual bug
-- that motivated this migration — e.g. tenant_id='federis-bank',
-- code='federis-department') keeps the column defaults added above:
-- visible immediately with sane fallback quota values, instead of being
-- permanently hidden by an INNER JOIN that never matched.

drop table if exists federis_department_quotas;
