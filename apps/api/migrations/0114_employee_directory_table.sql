-- The employee AI directory (FEDERIS_BOOTSTRAP_DATA_MODE=external): who may
-- use Federis AI chat and with which models. Previously created only on the
-- API's first use (employee-directory.ts ensureEmployeeDirectoryTable),
-- which needs DDL rights the restricted app role (0071) doesn't have — a
-- fresh database running as federis_app failed to start with "permission
-- denied for schema public". Created here, by the migration role; grants
-- come from 0071_restricted_app_role.sql's ALTER DEFAULT PRIVILEGES.
-- Idempotent: an existing table (created by an API that owned the schema)
-- just gets any columns and indexes it lacks.

CREATE TABLE IF NOT EXISTS federis_employee_ai_users (
  user_id text PRIMARY KEY,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('ANALYST_L2', 'COMMANDER_OPS', 'POLICY_ADMIN', 'AUDIT_OFFICER', 'INTELLIGENCE_REVIEWER')),
  tenant_id text,
  organization_id text,
  workspace_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_data_domains jsonb NOT NULL DEFAULT '[]'::jsonb,
  region text NOT NULL CHECK (region IN ('IN', 'US', 'EU', 'GLOBAL')),
  assigned_regions jsonb NOT NULL,
  department text NOT NULL,
  clearance text NOT NULL CHECK (clearance IN ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET')),
  allowed_models jsonb NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DEPROVISIONED')),
  provisioned_by text NOT NULL,
  provisioned_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  identity_subject text,
  identity_issuer text,
  identity_email text,
  provisioning_source text NOT NULL DEFAULT 'ADMIN',
  last_authenticated_at timestamptz
);

ALTER TABLE federis_employee_ai_users ADD COLUMN IF NOT EXISTS identity_subject text;
ALTER TABLE federis_employee_ai_users ADD COLUMN IF NOT EXISTS identity_issuer text;
ALTER TABLE federis_employee_ai_users ADD COLUMN IF NOT EXISTS identity_email text;
ALTER TABLE federis_employee_ai_users ADD COLUMN IF NOT EXISTS provisioning_source text NOT NULL DEFAULT 'ADMIN';
ALTER TABLE federis_employee_ai_users ADD COLUMN IF NOT EXISTS last_authenticated_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_employee_ai_users_status ON federis_employee_ai_users(status);
CREATE INDEX IF NOT EXISTS idx_employee_ai_users_tenant ON federis_employee_ai_users(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_ai_users_identity_subject ON federis_employee_ai_users(identity_subject) WHERE identity_subject IS NOT NULL;

-- A table created before this migration by another role still needs the
-- app role's grants (default privileges apply only to new objects).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'federis_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON federis_employee_ai_users TO federis_app;
  END IF;
END $$;
