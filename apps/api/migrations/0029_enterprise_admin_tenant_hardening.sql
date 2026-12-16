-- Migration 0029: tenant hardening and schema repair for enterprise admin APIs

ALTER TABLE federis_departments
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
-- federis_department_quotas was later merged into federis_departments and
-- dropped (0075_merge_department_quotas.sql) — IF EXISTS keeps a replay
-- against an already-merged database from failing with "relation does not
-- exist" instead of the plain ALTER TABLE this originally was.
ALTER TABLE IF EXISTS federis_department_quotas
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant',
  ADD COLUMN IF NOT EXISTS gpu_share_percent NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE federis_department_usage
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_department_audit_log
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_directory_connectors
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant',
  ADD COLUMN IF NOT EXISTS bind_secret_ref TEXT;
ALTER TABLE federis_scim_config
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_scim_clients
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_directory_attribute_mappings
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_directory_sync_events
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_gpu_quotas
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_gpu_mig_instances
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_gpu_consumption
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_gpu_audit_log
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';

CREATE TABLE IF NOT EXISTS federis_gpu_nodes (
  tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant',
  node_name TEXT NOT NULL,
  gpu_product TEXT NOT NULL,
  gpu_count INTEGER NOT NULL DEFAULT 0,
  allocated_count INTEGER NOT NULL DEFAULT 0,
  gpu_memory_mb INTEGER NOT NULL DEFAULT 0,
  mig_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DRAINING', 'OFFLINE')),
  labels JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, node_name)
);

ALTER TABLE federis_gpu_mig_instances
  DROP CONSTRAINT IF EXISTS federis_gpu_mig_instances_status_check;
ALTER TABLE federis_gpu_mig_instances
  ADD CONSTRAINT federis_gpu_mig_instances_status_check
  CHECK (status IN ('PROVISIONING', 'ACTIVE', 'IDLE', 'RESERVED', 'FAILED', 'TERMINATED'));

ALTER TABLE federis_departments
  DROP CONSTRAINT IF EXISTS federis_departments_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_tenant_code
  ON federis_departments(tenant_id, code);
CREATE INDEX IF NOT EXISTS idx_departments_tenant
  ON federis_departments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_directory_connectors_tenant
  ON federis_directory_connectors(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gpu_quotas_tenant
  ON federis_gpu_quotas(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gpu_mig_tenant
  ON federis_gpu_mig_instances(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gpu_consumption_tenant
  ON federis_gpu_consumption(tenant_id, period_date DESC);

ALTER TABLE federis_scim_config
  DROP CONSTRAINT IF EXISTS federis_scim_config_pkey;
ALTER TABLE federis_scim_config
  ADD CONSTRAINT federis_scim_config_pkey PRIMARY KEY (tenant_id, config_id);

DO $$
DECLARE
  table_name TEXT;
  policy_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'federis_departments',
    'federis_department_quotas',
    'federis_department_usage',
    'federis_department_audit_log',
    'federis_directory_connectors',
    'federis_scim_config',
    'federis_scim_clients',
    'federis_directory_attribute_mappings',
    'federis_directory_sync_events',
    'federis_gpu_nodes',
    'federis_gpu_quotas',
    'federis_gpu_mig_instances',
    'federis_gpu_consumption',
    'federis_gpu_audit_log'
  ]
  LOOP
    -- federis_department_quotas was later merged into federis_departments
    -- and dropped (0075_merge_department_quotas.sql) — skip any table in
    -- this list that no longer exists rather than failing the whole
    -- migration on replay against an already-merged database.
    CONTINUE WHEN to_regclass(table_name) IS NULL;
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

COMMENT ON COLUMN federis_directory_connectors.bind_secret_ref IS
  'Opaque reference to a credential held by the configured external secret provider.';
