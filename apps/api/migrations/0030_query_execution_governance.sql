-- Migration 0030: atomic token budgets and human release approvals

CREATE TABLE IF NOT EXISTS federis_token_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  dept_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  period_start DATE NOT NULL,
  estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0),
  actual_tokens INTEGER CHECK (actual_tokens >= 0),
  status TEXT NOT NULL DEFAULT 'RESERVED'
    CHECK (status IN ('RESERVED', 'FINALIZED', 'RELEASED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_token_reservations_tenant_period
  ON federis_token_budget_reservations(tenant_id, period_start DESC);

CREATE TABLE IF NOT EXISTS federis_query_approvals (
  approval_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  requester_user_id TEXT NOT NULL,
  approver_user_id TEXT,
  release_mode TEXT NOT NULL
    CHECK (release_mode IN ('CUSTOMER_FACING', 'REGULATED_ACTION')),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED')),
  reason TEXT NOT NULL,
  decision_reason TEXT,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  CHECK (approver_user_id IS NULL OR approver_user_id <> requester_user_id)
);

CREATE INDEX IF NOT EXISTS idx_query_approvals_tenant_requester
  ON federis_query_approvals(tenant_id, requester_user_id, status, expires_at DESC);

-- Demo deployments receive explicit, finite budgets for the already-seeded
-- operator departments. Real tenants must provision their own quotas.
INSERT INTO federis_departments (
  dept_id, tenant_id, name, code, head_name, status, metadata
)
SELECT
  'dept-' || substr(md5(tenant_id || ':' || department), 1, 20),
  tenant_id,
  department,
  upper(substr(regexp_replace(department, '[^A-Za-z0-9]+', '-', 'g'), 1, 48)),
  'Tenant administrator',
  'ACTIVE',
  jsonb_build_object('source', 'seeded-platform-users')
FROM federis_platform_users
WHERE tenant_id IS NOT NULL AND department IS NOT NULL AND department <> ''
ON CONFLICT (tenant_id, code) DO NOTHING;

INSERT INTO federis_departments (
  dept_id, tenant_id, name, code, head_name, status, metadata
) VALUES
  ('dept-bank-ai-platform', 'tenant_bankhq_demo', 'AI Platform Office', 'AI-PLATFORM', 'Tenant administrator', 'ACTIVE', '{"source":"bankhq-demo"}'::jsonb),
  ('dept-bank-ai-engineering', 'tenant_bankhq_demo', 'AI Platform Engineering', 'AI-ENGINEERING', 'Tenant administrator', 'ACTIVE', '{"source":"bankhq-demo"}'::jsonb),
  ('dept-bank-digital-channels', 'tenant_bankhq_demo', 'Digital Channels Engineering', 'DIGITAL-CHANNELS', 'Tenant administrator', 'ACTIVE', '{"source":"bankhq-demo"}'::jsonb),
  ('dept-bank-fraud-risk', 'tenant_bankhq_demo', 'Fraud Risk Operations', 'FRAUD-RISK', 'Tenant administrator', 'ACTIVE', '{"source":"bankhq-demo"}'::jsonb),
  ('dept-bank-compliance-risk', 'tenant_bankhq_demo', 'Compliance and Model Risk', 'COMPLIANCE-RISK', 'Tenant administrator', 'ACTIVE', '{"source":"bankhq-demo"}'::jsonb)
ON CONFLICT (tenant_id, code) DO NOTHING;

-- federis_department_quotas was later merged into federis_departments
-- directly (0075_merge_department_quotas.sql dropped the table once its
-- columns/data were migrated) — guard this insert so a replay against an
-- already-merged database doesn't fail with "relation does not exist"
-- instead of the plain, unconditional INSERT this originally was.
DO $$
BEGIN
  IF to_regclass('federis_department_quotas') IS NOT NULL THEN
    INSERT INTO federis_department_quotas (
      tenant_id, dept_id, token_budget_monthly, rate_limit_rpm,
      rate_limit_tokens_per_min, max_concurrent_requests, max_concurrent_users
    )
    SELECT tenant_id, dept_id, 10000000, 120, 250000, 20, 100
    FROM federis_departments
    WHERE metadata->>'source' IN ('seeded-platform-users', 'bankhq-demo')
    ON CONFLICT (dept_id) DO NOTHING;
  END IF;
END $$;

DO $$
DECLARE
  table_name TEXT;
  policy_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'federis_token_budget_reservations',
    'federis_query_approvals'
  ]
  LOOP
    policy_name := table_name || '_tenant_isolation';
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', policy_name, table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true))',
      policy_name,
      table_name
    );
  END LOOP;
END $$;

COMMENT ON TABLE federis_token_budget_reservations IS
  'Atomic, tenant-scoped reservations that prevent concurrent query spend from exceeding department budgets.';
COMMENT ON TABLE federis_query_approvals IS
  'Maker-checker evidence required before customer-facing or regulated query output can be released.';
