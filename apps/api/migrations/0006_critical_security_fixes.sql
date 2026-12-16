-- Migration 0006: Critical Security Fixes
-- Addresses all P0 security issues identified in audit

-- ====================================================================
-- 1. Enable UUID Extension
-- ====================================================================
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ====================================================================
-- 2. Add Default System Tenant
-- ====================================================================
INSERT INTO federis_tenants (
  tenant_id,
  tenant_name,
  tenant_type,
  data_residency,
  max_classification,
  status,
  created_at,
  updated_at
) VALUES (
  'default-system-tenant',
  'Default System Tenant',
  'ENTERPRISE',
  'GLOBAL',
  'TOP_SECRET',
  'ACTIVE',
  now(),
  now()
) ON CONFLICT (tenant_id) DO NOTHING;

-- ====================================================================
-- 3. Backfill NULL tenant_ids
-- ====================================================================

-- Backfill control plane records
UPDATE federis_control_plane_records
SET tenant_id = 'default-system-tenant'
WHERE tenant_id IS NULL;

-- Backfill data connectors
UPDATE federis_data_connectors
SET tenant_id = 'default-system-tenant'
WHERE tenant_id IS NULL;

-- Backfill audit events if table exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'federis_audit_events') THEN
    EXECUTE 'UPDATE federis_audit_events SET tenant_id = ''default-system-tenant'' WHERE tenant_id IS NULL';
  END IF;
END $$;

-- Backfill operations catalog
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'federis_operations_catalog' AND column_name = 'tenant_id') THEN
    EXECUTE 'UPDATE federis_operations_catalog SET tenant_id = ''default-system-tenant'' WHERE tenant_id IS NULL';
  END IF;
END $$;

-- ====================================================================
-- 4. Make tenant_id NOT NULL
-- ====================================================================

ALTER TABLE federis_control_plane_records
ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE federis_data_connectors
ALTER COLUMN tenant_id SET NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'federis_audit_events') THEN
    EXECUTE 'ALTER TABLE federis_audit_events ALTER COLUMN tenant_id SET NOT NULL';
  END IF;
END $$;

-- ====================================================================
-- 5. Update Seed Tenants to Use UUIDs
-- ====================================================================

-- Delete old predictable IDs
DELETE FROM federis_tenants WHERE tenant_id IN ('bharat-gov', 'defense-force', 'finance-ministry', 'bank-hq');
DELETE FROM federis_data_domains WHERE tenant_id IN ('bharat-gov', 'defense-force', 'finance-ministry', 'bank-hq');
DELETE FROM federis_isolation_boundaries WHERE source_tenant_id IN ('bharat-gov', 'defense-force', 'finance-ministry', 'bank-hq');

-- Insert with UUIDs
DO $$
DECLARE
  v_bharat_gov_id TEXT;
  v_defense_force_id TEXT;
  v_finance_ministry_id TEXT;
  v_bank_hq_id TEXT;
BEGIN
  -- Generate UUIDs
  v_bharat_gov_id := gen_random_uuid()::text;
  v_defense_force_id := gen_random_uuid()::text;
  v_finance_ministry_id := gen_random_uuid()::text;
  v_bank_hq_id := gen_random_uuid()::text;

  -- Insert tenants
  INSERT INTO federis_tenants (tenant_id, tenant_name, tenant_type, data_residency, max_classification, status, created_at, updated_at, metadata)
  VALUES
    (v_bharat_gov_id, 'BharatGov', 'GOVERNMENT', 'IN', 'TOP_SECRET', 'ACTIVE', now() - interval '90 days', now() - interval '7 days', '{"department": "National Security", "contactEmail": "ops@bharat.gov.in", "contractTier": "enterprise"}'::jsonb),
    (v_defense_force_id, 'DefenseForce', 'DEFENSE', 'IN', 'SECRET', 'ACTIVE', now() - interval '60 days', now() - interval '14 days', '{"branch": "Strategic Command", "contactEmail": "ops@defense.mil.in", "contractTier": "defense"}'::jsonb),
    (v_finance_ministry_id, 'FinanceMinistry', 'GOVERNMENT', 'IN', 'SECRET', 'ACTIVE', now() - interval '45 days', now() - interval '21 days', '{"department": "Budget & Planning", "contactEmail": "admin@finance.gov.in", "contractTier": "government"}'::jsonb),
    (v_bank_hq_id, 'BankHQ', 'BANKING', 'IN', 'CONFIDENTIAL', 'ACTIVE', now() - interval '30 days', now() - interval '3 days', '{"bankCode": "BANKHQ", "contactEmail": "security@bankhq.co.in", "contractTier": "enterprise"}'::jsonb);

  -- Insert data domains
  INSERT INTO federis_data_domains (domain_id, tenant_id, domain_name, domain_type, classification, owner_user_id, allowed_users, allowed_roles, created_at, metadata)
  VALUES
    (gen_random_uuid()::text, v_bharat_gov_id, 'Intelligence', 'INTELLIGENCE', 'TOP_SECRET', 'analyst_l3', ARRAY['analyst_l3', 'audit_officer'], ARRAY['ANALYST_L3', 'AUDIT_OFFICER'], now() - interval '85 days', '{"purpose": "National security intelligence analysis", "reviewCycle": "quarterly"}'::jsonb),
    (gen_random_uuid()::text, v_bharat_gov_id, 'Operations', 'OPERATIONS', 'SECRET', 'ops_admin', ARRAY['ops_admin', 'analyst_l2_india'], ARRAY['ANALYST_L2', 'DEVOPS', 'PLATFORM_ADMIN'], now() - interval '85 days', '{"purpose": "Operational intelligence", "reviewCycle": "monthly"}'::jsonb),
    (gen_random_uuid()::text, v_defense_force_id, 'Military Operations', 'OPERATIONS', 'SECRET', 'defense_ops', ARRAY['defense_ops', 'defense_analyst'], ARRAY['DEFENSE_ANALYST', 'DEFENSE_OPS'], now() - interval '55 days', '{"purpose": "Tactical and strategic military operations", "reviewCycle": "weekly"}'::jsonb),
    (gen_random_uuid()::text, v_finance_ministry_id, 'Budget Planning', 'FINANCE', 'CONFIDENTIAL', 'finance_admin', ARRAY['finance_admin', 'finance_analyst'], ARRAY['FINANCE_ANALYST', 'FINANCE_ADMIN'], now() - interval '40 days', '{"purpose": "National budget planning and allocation", "reviewCycle": "quarterly"}'::jsonb),
    (gen_random_uuid()::text, v_bank_hq_id, 'Transaction Monitoring', 'FINANCE', 'CONFIDENTIAL', 'bank_admin', ARRAY['bank_admin', 'bank_analyst'], ARRAY['BANK_ANALYST', 'BANK_ADMIN'], now() - interval '25 days', '{"purpose": "AML and fraud detection", "reviewCycle": "daily"}'::jsonb);

  -- Insert isolation boundaries
  INSERT INTO federis_isolation_boundaries (boundary_id, boundary_type, source_tenant_id, isolation_rules, violation_policy, created_at)
  VALUES
    (
      gen_random_uuid()::text,
      'TENANT_ISOLATION',
      v_bharat_gov_id,
      '[
        {"ruleId": "deny-cross-tenant-data", "ruleType": "DENY_CROSS_TENANT_ACCESS", "scope": {"all_tenants": true}, "enforced": true},
        {"ruleId": "deny-region-export", "ruleType": "DENY_REGION_EXPORT", "scope": {"allowed_regions": ["IN"]}, "enforced": true}
      ]'::jsonb,
      'BLOCK',
      now()
    ),
    (
      gen_random_uuid()::text,
      'TENANT_ISOLATION',
      v_defense_force_id,
      '[
        {"ruleId": "deny-cross-tenant-data", "ruleType": "DENY_CROSS_TENANT_ACCESS", "scope": {"all_tenants": true}, "enforced": true},
        {"ruleId": "deny-classification-leak", "ruleType": "DENY_CLASSIFICATION_LEAK", "scope": {"max_classification": "SECRET"}, "enforced": true}
      ]'::jsonb,
      'BLOCK',
      now()
    );
END $$;

-- ====================================================================
-- 6. Fix Violation ID Generation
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
  -- Use gen_random_uuid() instead of md5(random()::text)
  v_violation_id := gen_random_uuid()::text;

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

-- ====================================================================
-- 7. Add Security Columns to Backup Targets
-- ====================================================================

ALTER TABLE federis_backup_targets
ADD COLUMN IF NOT EXISTS secret_ref TEXT,
ADD COLUMN IF NOT EXISTS encryption_enabled BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS encryption_key_id TEXT;

COMMENT ON COLUMN federis_backup_targets.secret_ref IS 'Reference to secret manager entry (e.g., aws-secretsmanager://backups/postgres-creds)';
COMMENT ON COLUMN federis_backup_targets.encryption_enabled IS 'Whether backup is encrypted at rest';
COMMENT ON COLUMN federis_backup_targets.encryption_key_id IS 'KMS key ID for backup encryption';

-- Update existing backup targets to use secret references
UPDATE federis_backup_targets
SET secret_ref = 'aws-secretsmanager://federis/backups/' || target_id || '-config',
    encryption_enabled = true,
    encryption_key_id = 'arn:aws:kms:ap-south-1:000000000000:key/backup-key'
WHERE secret_ref IS NULL;

-- Remove plaintext destinations from config (keep only non-sensitive metadata)
UPDATE federis_backup_targets
SET config = jsonb_strip_nulls(
  config
  - 'destination'
  - 'url'
  - 'endpoint'
  - 'connectionString'
  - 'password'
  - 'token'
  - 'apiKey'
)
WHERE config IS NOT NULL;

-- ====================================================================
-- 8. Fix SLO Breach Counter Race Condition
-- ====================================================================

CREATE OR REPLACE FUNCTION update_slo_breach_counts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_slo_id text;
BEGIN
  -- Use SELECT FOR UPDATE to prevent race condition
  IF NEW.breach_status = 'BREACH' AND (OLD.breach_status IS NULL OR OLD.breach_status != 'BREACH') THEN
    -- First lock the row
    SELECT slo_id INTO v_slo_id
    FROM federis_slo_status
    WHERE slo_id = NEW.slo_id
    FOR UPDATE;

    -- Then update
    UPDATE federis_slo_status
    SET
      current_breach_count = current_breach_count + 1,
      last_breach_at = NEW.measured_at
    WHERE slo_id = NEW.slo_id;
  END IF;

  RETURN NEW;
END;
$$;

-- Recreate trigger
DROP TRIGGER IF EXISTS slo_breach_counter ON federis_slo_history;
CREATE TRIGGER slo_breach_counter
  AFTER INSERT ON federis_slo_history
  FOR EACH ROW
  EXECUTE FUNCTION update_slo_breach_counts();

-- ====================================================================
-- 9. Add Missing Indexes
-- ====================================================================

-- Status transitions: component + time range queries
CREATE INDEX IF NOT EXISTS idx_status_transitions_component_created
ON federis_status_transitions(component_id, created_at DESC);

-- Isolation violations: remediated + detected time
CREATE INDEX IF NOT EXISTS idx_isolation_violations_remediated_detected
ON federis_isolation_violations(remediated, detected_at DESC)
WHERE NOT remediated;

-- Partial indexes on tenant_id (exclude NULLs for better performance)
CREATE INDEX IF NOT EXISTS idx_control_plane_tenant_partial
ON federis_control_plane_records(tenant_id)
WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_data_connectors_tenant_partial
ON federis_data_connectors(tenant_id)
WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_data_domains_tenant_partial
ON federis_data_domains(tenant_id)
WHERE tenant_id IS NOT NULL;

-- Composite indexes for common queries
CREATE INDEX IF NOT EXISTS idx_isolation_tests_source_tested
ON federis_isolation_test_results(source_tenant, tested_at DESC);

CREATE INDEX IF NOT EXISTS idx_isolation_tests_target_tested
ON federis_isolation_test_results(target_tenant, tested_at DESC);

-- Unique constraint on isolation tests
CREATE UNIQUE INDEX IF NOT EXISTS idx_isolation_test_unique
ON federis_isolation_test_results(source_tenant, target_tenant, test_type, tested_at);

-- Data domain unique constraint
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_domain_tenant_name_unique
ON federis_data_domains(tenant_id, domain_name);

-- ====================================================================
-- 10. Add tenant_id to operations_catalog
-- ====================================================================

ALTER TABLE federis_operations_catalog
ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES federis_tenants(tenant_id);

-- Backfill operations with default tenant
UPDATE federis_operations_catalog
SET tenant_id = 'default-system-tenant'
WHERE tenant_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_operations_catalog_tenant
ON federis_operations_catalog(tenant_id);

-- ====================================================================
-- 11. Add tenant_id to SLO tables
-- ====================================================================

ALTER TABLE federis_slo_status
ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES federis_tenants(tenant_id);

-- Backfill SLOs with default tenant (global SLOs)
UPDATE federis_slo_status
SET tenant_id = 'default-system-tenant'
WHERE tenant_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_slo_status_tenant
ON federis_slo_status(tenant_id);

-- ====================================================================
-- 12. Add Security Functions
-- ====================================================================

-- Function to validate tenant isolation
CREATE OR REPLACE FUNCTION validate_tenant_isolation(
  p_user_tenant_id TEXT,
  p_resource_tenant_id TEXT,
  p_user_roles TEXT[]
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  -- Platform admins can access everything
  IF 'platform-admin' = ANY(p_user_roles) THEN
    RETURN TRUE;
  END IF;

  -- Same tenant access allowed
  IF p_user_tenant_id = p_resource_tenant_id THEN
    RETURN TRUE;
  END IF;

  -- Cross-tenant denied
  RETURN FALSE;
END;
$$;

COMMENT ON FUNCTION validate_tenant_isolation IS 'Validates if user can access resource based on tenant isolation rules';
