-- Migration 0007: Row Level Security Policies
-- Enforces tenant isolation at the database level

-- ====================================================================
-- 1. Enable RLS on All Tenant-Scoped Tables
-- ====================================================================

ALTER TABLE federis_tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_data_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_isolation_boundaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_isolation_test_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_isolation_violations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_control_plane_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_data_connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_operations_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_slo_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_slo_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_backup_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_dr_drills ENABLE ROW LEVEL SECURITY;

-- ====================================================================
-- 2. Create Helper Functions for RLS
-- ====================================================================

-- Get current user's tenant ID from session variable
CREATE OR REPLACE FUNCTION current_user_tenant_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    current_setting('app.current_tenant_id', true),
    'default-system-tenant'
  );
$$;

-- Get current user's role from session variable
CREATE OR REPLACE FUNCTION current_user_role()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    current_setting('app.current_user_role', true),
    'guest'
  );
$$;

-- Check if current user is platform admin
CREATE OR REPLACE FUNCTION is_platform_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT current_user_role() = 'platform-admin';
$$;

-- ====================================================================
-- 3. Tenant Policies
-- ====================================================================

-- Platform admins can see all tenants
CREATE POLICY platform_admin_all_tenants ON federis_tenants
  FOR ALL
  TO PUBLIC
  USING (is_platform_admin());

-- Users can only see their own tenant
CREATE POLICY tenant_isolation_select ON federis_tenants
  FOR SELECT
  TO PUBLIC
  USING (tenant_id = current_user_tenant_id());

-- Only platform admins can insert/update/delete tenants
CREATE POLICY platform_admin_modify_tenants ON federis_tenants
  FOR INSERT
  TO PUBLIC
  WITH CHECK (is_platform_admin());

CREATE POLICY platform_admin_update_tenants ON federis_tenants
  FOR UPDATE
  TO PUBLIC
  USING (is_platform_admin());

CREATE POLICY platform_admin_delete_tenants ON federis_tenants
  FOR DELETE
  TO PUBLIC
  USING (is_platform_admin());

-- ====================================================================
-- 4. Data Domain Policies
-- ====================================================================

-- Select: Users can see domains in their tenant or if platform admin
CREATE POLICY data_domain_tenant_isolation ON federis_data_domains
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Insert: Must be in user's tenant or be platform admin
CREATE POLICY data_domain_insert ON federis_data_domains
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Update: Must be in user's tenant or be platform admin
CREATE POLICY data_domain_update ON federis_data_domains
  FOR UPDATE
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Delete: Must be in user's tenant or be platform admin
CREATE POLICY data_domain_delete ON federis_data_domains
  FOR DELETE
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ====================================================================
-- 5. Control Plane Records Policies
-- ====================================================================

CREATE POLICY control_plane_tenant_isolation ON federis_control_plane_records
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  )
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ====================================================================
-- 6. Data Connectors Policies
-- ====================================================================

CREATE POLICY data_connectors_tenant_isolation ON federis_data_connectors
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  )
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ====================================================================
-- 7. Isolation Test Results Policies
-- ====================================================================

-- Users can only see tests involving their tenant
CREATE POLICY isolation_tests_tenant_isolation ON federis_isolation_test_results
  FOR SELECT
  TO PUBLIC
  USING (
    source_tenant = current_user_tenant_id()
    OR target_tenant = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Only platform admin and devops can insert test results
CREATE POLICY isolation_tests_insert ON federis_isolation_test_results
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    is_platform_admin()
    OR current_user_role() IN ('devops', 'security-admin')
  );

-- ====================================================================
-- 8. Isolation Violations Policies
-- ====================================================================

-- Users can only see violations involving their tenant
CREATE POLICY isolation_violations_tenant_isolation ON federis_isolation_violations
  FOR SELECT
  TO PUBLIC
  USING (
    source_tenant_id = current_user_tenant_id()
    OR target_tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Only system can insert violations
CREATE POLICY isolation_violations_insert ON federis_isolation_violations
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    is_platform_admin()
    OR current_user_role() = 'system'
  );

-- Platform admin can update (remediate) violations
CREATE POLICY isolation_violations_update ON federis_isolation_violations
  FOR UPDATE
  TO PUBLIC
  USING (
    is_platform_admin()
    OR current_user_role() IN ('security-admin', 'devops')
  );

-- ====================================================================
-- 9. Isolation Boundaries Policies
-- ====================================================================

CREATE POLICY isolation_boundaries_tenant_isolation ON federis_isolation_boundaries
  FOR ALL
  TO PUBLIC
  USING (
    source_tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  )
  WITH CHECK (
    source_tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ====================================================================
-- 10. Operations Catalog Policies
-- ====================================================================

CREATE POLICY operations_catalog_tenant_isolation ON federis_operations_catalog
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
    OR current_user_role() IN ('devops', 'audit-officer')
  );

CREATE POLICY operations_catalog_insert ON federis_operations_catalog
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ====================================================================
-- 11. SLO Policies
-- ====================================================================

-- Users can see SLOs for their tenant
CREATE POLICY slo_status_tenant_isolation ON federis_slo_status
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
    OR current_user_role() IN ('devops', 'sre')
  );

CREATE POLICY slo_history_tenant_isolation ON federis_slo_history
  FOR SELECT
  TO PUBLIC
  USING (
    slo_id IN (
      SELECT slo_id FROM federis_slo_status
      WHERE tenant_id = current_user_tenant_id()
    )
    OR is_platform_admin()
    OR current_user_role() IN ('devops', 'sre')
  );

-- ====================================================================
-- 12. Backup & DR Policies
-- ====================================================================

CREATE POLICY backup_targets_tenant_isolation ON federis_backup_targets
  FOR SELECT
  TO PUBLIC
  USING (
    is_platform_admin()
    OR current_user_role() IN ('devops', 'sre')
  );

CREATE POLICY dr_drills_tenant_isolation ON federis_dr_drills
  FOR SELECT
  TO PUBLIC
  USING (
    is_platform_admin()
    OR current_user_role() IN ('devops', 'sre')
  );

-- ====================================================================
-- 13. Grant Necessary Permissions
-- ====================================================================

-- Ensure authenticated users can execute RLS helper functions
GRANT EXECUTE ON FUNCTION current_user_tenant_id() TO PUBLIC;
GRANT EXECUTE ON FUNCTION current_user_role() TO PUBLIC;
GRANT EXECUTE ON FUNCTION is_platform_admin() TO PUBLIC;
GRANT EXECUTE ON FUNCTION validate_tenant_isolation(TEXT, TEXT, TEXT[]) TO PUBLIC;

-- ====================================================================
-- 14. Add Audit Logging for RLS Violations
-- ====================================================================

-- Create function to log RLS violations
CREATE OR REPLACE FUNCTION log_rls_violation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  -- Log attempt to access data outside tenant
  INSERT INTO federis_operations_catalog (
    operation_id,
    operation_type,
    actor_id,
    actor_role,
    action,
    target_type,
    target_id,
    details,
    created_at
  ) VALUES (
    gen_random_uuid()::text,
    'security_violation',
    current_setting('app.current_user_id', true),
    current_user_role(),
    'RLS_VIOLATION_ATTEMPT',
    TG_TABLE_NAME,
    COALESCE(NEW.tenant_id, OLD.tenant_id, 'unknown'),
    jsonb_build_object(
      'table', TG_TABLE_NAME,
      'operation', TG_OP,
      'user_tenant', current_user_tenant_id(),
      'resource_tenant', COALESCE(NEW.tenant_id, OLD.tenant_id)
    ),
    now()
  );

  -- Block the operation
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION log_rls_violation IS 'Logs and blocks RLS policy violations';

-- ====================================================================
-- 15. Add Security Context Documentation
-- ====================================================================

COMMENT ON FUNCTION current_user_tenant_id IS 'Returns current user tenant ID from session variable app.current_tenant_id';
COMMENT ON FUNCTION current_user_role IS 'Returns current user role from session variable app.current_user_role';
COMMENT ON FUNCTION is_platform_admin IS 'Returns true if current user has platform-admin role';

-- ====================================================================
-- 16. Verify RLS is Working
-- ====================================================================

-- Create verification function
CREATE OR REPLACE FUNCTION verify_rls_enabled()
RETURNS TABLE(
  table_name TEXT,
  rls_enabled BOOLEAN,
  policy_count INTEGER
)
LANGUAGE sql
AS $$
  SELECT
    c.relname::TEXT as table_name,
    c.relrowsecurity as rls_enabled,
    COUNT(p.polname)::INTEGER as policy_count
  FROM pg_class c
  LEFT JOIN pg_policy p ON p.polrelid = c.oid
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind = 'r'
    AND c.relname LIKE 'federis_%'
  GROUP BY c.relname, c.relrowsecurity
  ORDER BY c.relname;
$$;

COMMENT ON FUNCTION verify_rls_enabled IS 'Verifies RLS is enabled on all federis tables';
