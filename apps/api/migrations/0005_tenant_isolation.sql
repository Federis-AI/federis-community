-- Migration 0005: Tenant Isolation
-- Adds first-class tenant/data-domain support for multi-tenant sovereign deployments

-- ====================================================================
-- 1. Tenant Table
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_tenants (
  tenant_id TEXT PRIMARY KEY,
  tenant_name TEXT NOT NULL,
  tenant_type TEXT NOT NULL CHECK (tenant_type IN (
    'GOVERNMENT', 'DEFENSE', 'BANKING', 'CRITICAL_INFRASTRUCTURE', 'ENTERPRISE'
  )),
  data_residency TEXT NOT NULL CHECK (data_residency IN ('IN', 'US', 'EU', 'GLOBAL')),
  max_classification TEXT NOT NULL CHECK (max_classification IN (
    'PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'
  )),
  status TEXT NOT NULL DEFAULT 'PROVISIONING' CHECK (status IN (
    'ACTIVE', 'SUSPENDED', 'PROVISIONING', 'DECOMMISSIONED'
  )),
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now(),
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_tenants_status ON federis_tenants(status);
CREATE INDEX IF NOT EXISTS idx_tenants_type ON federis_tenants(tenant_type);

COMMENT ON TABLE federis_tenants IS 'Organizations using the platform with data residency and classification limits';
COMMENT ON COLUMN federis_tenants.tenant_id IS 'Unique tenant identifier (e.g., bharat-gov, defense-force)';
COMMENT ON COLUMN federis_tenants.max_classification IS 'Maximum classification level allowed for this tenant';

-- ====================================================================
-- 2. Data Domain Table
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_data_domains (
  domain_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES federis_tenants(tenant_id) ON DELETE CASCADE,
  domain_name TEXT NOT NULL,
  domain_type TEXT NOT NULL CHECK (domain_type IN (
    'OPERATIONS', 'FINANCE', 'HR', 'INTELLIGENCE', 'LOGISTICS', 'LEGAL', 'TECHNOLOGY', 'GENERAL'
  )),
  classification TEXT NOT NULL CHECK (classification IN (
    'PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'
  )),
  owner_user_id TEXT NOT NULL,
  allowed_users TEXT[] DEFAULT ARRAY[]::TEXT[],
  allowed_roles TEXT[] DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_data_domains_tenant ON federis_data_domains(tenant_id);
CREATE INDEX IF NOT EXISTS idx_data_domains_type ON federis_data_domains(domain_type);
CREATE INDEX IF NOT EXISTS idx_data_domains_classification ON federis_data_domains(classification);

COMMENT ON TABLE federis_data_domains IS 'Logical data boundaries within tenants (e.g., HR, Finance, Intelligence)';
COMMENT ON COLUMN federis_data_domains.owner_user_id IS 'User who owns/manages this data domain';
COMMENT ON COLUMN federis_data_domains.allowed_users IS 'User IDs with access to this domain';
COMMENT ON COLUMN federis_data_domains.allowed_roles IS 'Role names with access to this domain';

-- ====================================================================
-- 3. Isolation Boundary Table
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_isolation_boundaries (
  boundary_id TEXT PRIMARY KEY,
  boundary_type TEXT NOT NULL CHECK (boundary_type IN (
    'TENANT_ISOLATION', 'DATA_DOMAIN_ISOLATION', 'CLASSIFICATION_ISOLATION', 'REGIONAL_ISOLATION'
  )),
  source_tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE CASCADE,
  source_data_domain TEXT,
  isolation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  violation_policy TEXT NOT NULL DEFAULT 'BLOCK' CHECK (violation_policy IN ('BLOCK', 'ALERT', 'LOG')),
  created_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_isolation_boundaries_type ON federis_isolation_boundaries(boundary_type);
CREATE INDEX IF NOT EXISTS idx_isolation_boundaries_tenant ON federis_isolation_boundaries(source_tenant_id);

COMMENT ON TABLE federis_isolation_boundaries IS 'Hard separation rules for tenant and data isolation';
COMMENT ON COLUMN federis_isolation_boundaries.isolation_rules IS 'Array of rule objects: {ruleId, ruleType, scope, enforced}';
COMMENT ON COLUMN federis_isolation_boundaries.violation_policy IS 'Action to take on violation: BLOCK (deny), ALERT (allow + notify), LOG (silent)';

-- ====================================================================
-- 4. Isolation Test Results Table
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_isolation_test_results (
  test_id TEXT PRIMARY KEY,
  test_type TEXT NOT NULL CHECK (test_type IN (
    'CROSS_TENANT_DATA_ACCESS', 'CROSS_TENANT_API_ACCESS', 'CROSS_DOMAIN_ACCESS',
    'CLASSIFICATION_LEAK', 'REGION_LEAK'
  )),
  source_tenant TEXT NOT NULL REFERENCES federis_tenants(tenant_id) ON DELETE CASCADE,
  target_tenant TEXT NOT NULL REFERENCES federis_tenants(tenant_id) ON DELETE CASCADE,
  expected_outcome TEXT NOT NULL CHECK (expected_outcome IN ('DENY', 'ALLOW')),
  actual_outcome TEXT CHECK (actual_outcome IN ('DENY', 'ALLOW')),
  passed BOOLEAN,
  evidence TEXT NOT NULL,
  tested_at TIMESTAMP NOT NULL DEFAULT now(),
  tested_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_isolation_tests_source ON federis_isolation_test_results(source_tenant);
CREATE INDEX IF NOT EXISTS idx_isolation_tests_target ON federis_isolation_test_results(target_tenant);
CREATE INDEX IF NOT EXISTS idx_isolation_tests_passed ON federis_isolation_test_results(passed);
CREATE INDEX IF NOT EXISTS idx_isolation_tests_tested_at ON federis_isolation_test_results(tested_at DESC);

COMMENT ON TABLE federis_isolation_test_results IS 'Results of cross-tenant isolation verification tests';
COMMENT ON COLUMN federis_isolation_test_results.evidence IS 'Description of test execution and result';

-- ====================================================================
-- 5. Isolation Violations Table
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_isolation_violations (
  violation_id TEXT PRIMARY KEY,
  violation_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  description TEXT NOT NULL,
  source_tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE SET NULL,
  target_tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE SET NULL,
  detected_at TIMESTAMP NOT NULL DEFAULT now(),
  remediated BOOLEAN NOT NULL DEFAULT FALSE,
  remediated_at TIMESTAMP,
  remediated_by TEXT,
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_violations_source ON federis_isolation_violations(source_tenant_id);
CREATE INDEX IF NOT EXISTS idx_violations_target ON federis_isolation_violations(target_tenant_id);
CREATE INDEX IF NOT EXISTS idx_violations_severity ON federis_isolation_violations(severity);
CREATE INDEX IF NOT EXISTS idx_violations_remediated ON federis_isolation_violations(remediated);

COMMENT ON TABLE federis_isolation_violations IS 'Detected isolation boundary violations';
COMMENT ON COLUMN federis_isolation_violations.remediated IS 'Whether the violation has been resolved';

-- ====================================================================
-- 6. Add tenant_id to existing tables
-- ====================================================================

-- Control plane records
ALTER TABLE federis_control_plane_records
ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_control_plane_tenant ON federis_control_plane_records(tenant_id);

-- Data connectors
ALTER TABLE federis_data_connectors
ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_data_connectors_tenant ON federis_data_connectors(tenant_id);

-- Audit events (if they exist - safe to skip if not)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'federis_audit_events') THEN
    ALTER TABLE federis_audit_events
    ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES federis_tenants(tenant_id) ON DELETE SET NULL;

    CREATE INDEX IF NOT EXISTS idx_audit_events_tenant ON federis_audit_events(tenant_id);
  END IF;
END $$;

-- ====================================================================
-- 7. Seed default tenants
-- ====================================================================
INSERT INTO federis_tenants (tenant_id, tenant_name, tenant_type, data_residency, max_classification, status)
VALUES
  ('bharat-gov', 'BharatGov', 'GOVERNMENT', 'IN', 'TOP_SECRET', 'ACTIVE'),
  ('defense-force', 'DefenseForce', 'DEFENSE', 'IN', 'SECRET', 'ACTIVE'),
  ('finance-ministry', 'FinanceMinistry', 'GOVERNMENT', 'IN', 'SECRET', 'ACTIVE'),
  ('bank-hq', 'BankHQ', 'BANKING', 'IN', 'CONFIDENTIAL', 'ACTIVE')
ON CONFLICT (tenant_id) DO NOTHING;

-- ====================================================================
-- 8. Seed default data domains
-- ====================================================================
INSERT INTO federis_data_domains (domain_id, tenant_id, domain_name, domain_type, classification, owner_user_id, allowed_roles)
VALUES
  ('bharat-gov-intel', 'bharat-gov', 'Intelligence', 'INTELLIGENCE', 'TOP_SECRET', 'analyst_l3', ARRAY['analyst_l2', 'analyst_l3']),
  ('bharat-gov-ops', 'bharat-gov', 'Operations', 'OPERATIONS', 'SECRET', 'ops_lead', ARRAY['analyst_l2', 'ops_lead']),
  ('defense-force-ops', 'defense-force', 'Military Operations', 'OPERATIONS', 'SECRET', 'defense_ops', ARRAY['defense_analyst', 'defense_ops']),
  ('finance-ministry-budget', 'finance-ministry', 'Budget Planning', 'FINANCE', 'CONFIDENTIAL', 'finance_admin', ARRAY['finance_analyst', 'finance_admin']),
  ('bank-hq-transactions', 'bank-hq', 'Transaction Monitoring', 'FINANCE', 'CONFIDENTIAL', 'bank_admin', ARRAY['bank_analyst', 'bank_admin'])
ON CONFLICT (domain_id) DO NOTHING;

-- ====================================================================
-- 9. Seed default isolation boundaries
-- ====================================================================
INSERT INTO federis_isolation_boundaries (boundary_id, boundary_type, source_tenant_id, isolation_rules, violation_policy)
VALUES
  (
    'boundary-tenant-bharat-gov',
    'TENANT_ISOLATION',
    'bharat-gov',
    '[
      {"ruleId": "deny-cross-tenant-data", "ruleType": "DENY_CROSS_TENANT_ACCESS", "scope": {"all_tenants": true}, "enforced": true},
      {"ruleId": "deny-region-export", "ruleType": "DENY_REGION_EXPORT", "scope": {"allowed_regions": ["IN"]}, "enforced": true}
    ]'::jsonb,
    'BLOCK'
  ),
  (
    'boundary-tenant-defense-force',
    'TENANT_ISOLATION',
    'defense-force',
    '[
      {"ruleId": "deny-cross-tenant-data", "ruleType": "DENY_CROSS_TENANT_ACCESS", "scope": {"all_tenants": true}, "enforced": true},
      {"ruleId": "deny-classification-leak", "ruleType": "DENY_CLASSIFICATION_LEAK", "scope": {"max_classification": "SECRET"}, "enforced": true}
    ]'::jsonb,
    'BLOCK'
  ),
  (
    'boundary-domain-bharat-gov-intel',
    'DATA_DOMAIN_ISOLATION',
    'bharat-gov',
    '[
      {"ruleId": "deny-cross-domain", "ruleType": "DENY_CROSS_DOMAIN_ACCESS", "scope": {"domain_id": "bharat-gov-intel"}, "enforced": true}
    ]'::jsonb,
    'BLOCK'
  )
ON CONFLICT (boundary_id) DO NOTHING;

-- ====================================================================
-- 10. Stored function: Calculate isolation score for tenant
-- ====================================================================
CREATE OR REPLACE FUNCTION calculate_isolation_score(p_tenant_id TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_total_tests INTEGER;
  v_passed_tests INTEGER;
  v_critical_violations INTEGER;
  v_score INTEGER;
BEGIN
  -- Count tests
  SELECT COUNT(*), COUNT(*) FILTER (WHERE passed = TRUE)
  INTO v_total_tests, v_passed_tests
  FROM federis_isolation_test_results
  WHERE source_tenant = p_tenant_id OR target_tenant = p_tenant_id;

  -- Count critical violations
  SELECT COUNT(*)
  INTO v_critical_violations
  FROM federis_isolation_violations
  WHERE (source_tenant_id = p_tenant_id OR target_tenant_id = p_tenant_id)
    AND severity = 'CRITICAL'
    AND remediated = FALSE;

  -- Calculate score (0-100)
  IF v_total_tests = 0 THEN
    v_score := 0;
  ELSE
    v_score := ROUND((v_passed_tests::NUMERIC / v_total_tests::NUMERIC) * 100);
  END IF;

  -- Penalize for critical violations
  v_score := v_score - (v_critical_violations * 10);
  v_score := GREATEST(0, v_score);

  RETURN v_score;
END;
$$;

COMMENT ON FUNCTION calculate_isolation_score IS 'Calculate isolation proof score (0-100) for a tenant';

-- ====================================================================
-- 11. Stored function: Record isolation violation
-- ====================================================================
CREATE OR REPLACE FUNCTION record_isolation_violation(
  p_violation_type TEXT,
  p_severity TEXT,
  p_description TEXT,
  p_source_tenant_id TEXT DEFAULT NULL,
  p_target_tenant_id TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_violation_id TEXT;
BEGIN
  v_violation_id := 'violation-' || substr(md5(random()::text), 1, 12);

  INSERT INTO federis_isolation_violations (
    violation_id, violation_type, severity, description,
    source_tenant_id, target_tenant_id, metadata
  ) VALUES (
    v_violation_id, p_violation_type, p_severity, p_description,
    p_source_tenant_id, p_target_tenant_id, p_metadata
  );

  RETURN v_violation_id;
END;
$$;

COMMENT ON FUNCTION record_isolation_violation IS 'Record a tenant isolation boundary violation';

-- ====================================================================
-- 12. View: Tenant isolation proof summary
-- ====================================================================
CREATE OR REPLACE VIEW federis_tenant_isolation_summary AS
SELECT
  t.tenant_id,
  t.tenant_name,
  t.tenant_type,
  calculate_isolation_score(t.tenant_id) AS isolation_score,
  (SELECT MAX(tested_at) FROM federis_isolation_test_results
   WHERE source_tenant = t.tenant_id OR target_tenant = t.tenant_id) AS last_tested_at,
  (SELECT COUNT(*) FROM federis_isolation_test_results
   WHERE source_tenant = t.tenant_id OR target_tenant = t.tenant_id) AS total_tests,
  (SELECT COUNT(*) FROM federis_isolation_test_results
   WHERE (source_tenant = t.tenant_id OR target_tenant = t.tenant_id) AND passed = TRUE) AS passed_tests,
  (SELECT COUNT(*) FROM federis_isolation_test_results
   WHERE (source_tenant = t.tenant_id OR target_tenant = t.tenant_id) AND passed = FALSE) AS failed_tests,
  (SELECT COUNT(*) FROM federis_isolation_violations
   WHERE (source_tenant_id = t.tenant_id OR target_tenant_id = t.tenant_id)
     AND severity = 'CRITICAL' AND remediated = FALSE) AS critical_violations
FROM federis_tenants t
WHERE t.status = 'ACTIVE';

COMMENT ON VIEW federis_tenant_isolation_summary IS 'Isolation proof summary for each active tenant';
