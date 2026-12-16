-- Per-model token usage tracking — closes the gap where token consumption
-- had a user dimension (federis_user_usage) and a department dimension
-- (federis_department_usage) but no model dimension at all, so the Token
-- Usage Analytics admin page's per-model tab (tokensProduced) had no real
-- data source and used illustrative mock data instead. Same rolling
-- day/month counter shape as federis_user_usage, keyed by model_id instead
-- of user_id, written from the same PostgresTokenBudgetGovernor.finalize()
-- call as the user/department counters (see execution-governance.ts).

CREATE TABLE IF NOT EXISTS federis_model_token_usage (
  tenant_id             TEXT NOT NULL,
  model_id              TEXT NOT NULL,
  usage_date            DATE NOT NULL DEFAULT CURRENT_DATE,
  tokens_consumed_day   BIGINT NOT NULL DEFAULT 0,
  tokens_in_day         BIGINT NOT NULL DEFAULT 0,
  tokens_out_day        BIGINT NOT NULL DEFAULT 0,
  requests_day          INTEGER NOT NULL DEFAULT 0,
  tokens_consumed_month BIGINT NOT NULL DEFAULT 0,
  tokens_in_month       BIGINT NOT NULL DEFAULT 0,
  tokens_out_month      BIGINT NOT NULL DEFAULT 0,
  requests_month        INTEGER NOT NULL DEFAULT 0,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, model_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_model_token_usage_tenant_date
  ON federis_model_token_usage(tenant_id, usage_date);

ALTER TABLE federis_model_token_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_token_usage FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS model_token_usage_tenant_policy ON federis_model_token_usage;
CREATE POLICY model_token_usage_tenant_policy
  ON federis_model_token_usage
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_token_usage IS
  'Rolling daily and monthly token/request counters per model, mirroring federis_user_usage''s shape but keyed by model_id. Written asynchronously alongside the user/department counters in PostgresTokenBudgetGovernor.finalize() whenever a real provider usage split is available for the request.';

COMMENT ON COLUMN federis_model_token_usage.usage_date            IS 'Calendar date this row represents. One row per model per day.';
COMMENT ON COLUMN federis_model_token_usage.tokens_consumed_day    IS 'Total tokens produced by this model on usage_date.';
COMMENT ON COLUMN federis_model_token_usage.tokens_consumed_month  IS 'Cumulative tokens produced in the calendar month containing usage_date.';
