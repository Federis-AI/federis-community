-- Migration 0065: user-level monthly token budget enforcement
-- Description: federis_user_usage is now written synchronously (under the
-- same row lock discipline as federis_department_usage) by
-- PostgresTokenBudgetGovernor so that a per-user monthly token budget
-- override in federis_user_quotas.token_budget_monthly is actually enforced,
-- not just loaded and discarded. Corrects the table's original comment,
-- which described it as an eventually-consistent, rate-limiter-only table.
-- Created: 2026-08-19

CREATE INDEX IF NOT EXISTS idx_user_usage_tenant_user_date
  ON federis_user_usage(tenant_id, user_id, usage_date);

-- Input/output token split, populated only when the upstream model provider
-- reported real usage (InferenceUsage.source = 'provider'). Requests served
-- through an adapter with no real usage data leave these at 0 for that
-- request; tokens_consumed_day/tokens_consumed still record the true total
-- either way; the split is best-effort, not a source of truth for totals.
ALTER TABLE federis_department_usage ADD COLUMN IF NOT EXISTS tokens_in BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_department_usage ADD COLUMN IF NOT EXISTS tokens_out BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_user_usage ADD COLUMN IF NOT EXISTS tokens_in_day BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_user_usage ADD COLUMN IF NOT EXISTS tokens_out_day BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_user_usage ADD COLUMN IF NOT EXISTS tokens_in_month BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_user_usage ADD COLUMN IF NOT EXISTS tokens_out_month BIGINT NOT NULL DEFAULT 0;

COMMENT ON COLUMN federis_department_usage.tokens_in  IS 'Prompt/input tokens, summed only from requests with a real provider-reported usage split.';
COMMENT ON COLUMN federis_department_usage.tokens_out IS 'Completion/output tokens, summed only from requests with a real provider-reported usage split.';

COMMENT ON TABLE federis_user_usage IS
  'Daily and monthly usage counters per user. Written synchronously and under '
  'row-level locking by PostgresTokenBudgetGovernor on every governed query, '
  'the same way federis_department_usage is written for departments. Used '
  'both for per-user rate limiting and to enforce a per-user monthly token '
  'budget override (federis_user_quotas.token_budget_monthly) underneath the '
  'department budget in federis_department_usage.';
