-- Migration: 0067_workspaces.sql
-- Description: First-class, tenant-scoped Workspace entity. Workspace is a sibling of
--   Department under Tenant (Tenant owns many Workspaces), but unlike Department it is
--   many-to-many with User: a user may hold several workspace memberships, and a
--   resource (workflow/connector) declares exactly one workspace it belongs to.
-- Created: 2026-08-20

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- TABLE: federis_workspaces
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_workspaces (
  workspace_id TEXT NOT NULL,
  tenant_id    TEXT NOT NULL,
  name         TEXT NOT NULL,
  code         TEXT NOT NULL,           -- slug, e.g. "banking-operations"
  description  TEXT,
  status       TEXT NOT NULL DEFAULT 'ACTIVE'
                 CHECK (status IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id),
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_workspaces_tenant
  ON federis_workspaces(tenant_id);

COMMENT ON TABLE federis_workspaces IS
  'Access-entitlement scopes within a tenant. Sibling of federis_departments under '
  'Tenant; membership is many-to-many via federis_user_workspaces, not 1:1 like department.';
COMMENT ON COLUMN federis_workspaces.workspace_id IS 'Opaque primary key — caller-supplied string.';
COMMENT ON COLUMN federis_workspaces.tenant_id    IS 'Owning tenant. Used for RLS enforcement.';
COMMENT ON COLUMN federis_workspaces.code         IS 'URL-safe slug unique within the tenant.';

ALTER TABLE federis_workspaces ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_workspaces;
CREATE POLICY tenant_isolation ON federis_workspaces
  USING (tenant_id = current_setting('app.current_tenant_id', true));

-- ============================================================================
-- TABLE: federis_user_workspaces (many-to-many junction)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_user_workspaces (
  tenant_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES federis_workspaces(workspace_id),
  granted_by   TEXT NOT NULL,
  granted_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_user_workspaces_user
  ON federis_user_workspaces(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_user_workspaces_workspace
  ON federis_user_workspaces(tenant_id, workspace_id);

COMMENT ON TABLE federis_user_workspaces IS
  'Junction table for the many-to-many relationship between users and workspaces. '
  'A user holding no rows here has zero workspace entitlements.';

ALTER TABLE federis_user_workspaces ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_user_workspaces;
CREATE POLICY tenant_isolation ON federis_user_workspaces
  USING (tenant_id = current_setting('app.current_tenant_id', true));

-- ============================================================================
-- TABLE: federis_workspace_audit_log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_workspace_audit_log (
  event_id     UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id    TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN
                 ('CREATED', 'UPDATED', 'ARCHIVED', 'USER_ASSIGNED', 'USER_REMOVED')),
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_audit_tenant
  ON federis_workspace_audit_log(tenant_id, workspace_id);

ALTER TABLE federis_workspace_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_workspace_audit_log;
CREATE POLICY tenant_isolation ON federis_workspace_audit_log
  USING (tenant_id = current_setting('app.current_tenant_id', true));
