-- Migration: 0150_department_owned_workspaces.sql
-- Description: Department-owned workspaces, a department → workspace → user
--   quota hierarchy, workspace ↔ data-domain links, an audit trail of every
--   quota decision, and Keycloak user invitations.
--
--   * A workspace may be owned by one department of its own tenant
--     (owner_dept_id). The (tenant_id, owner_dept_id) foreign key makes a
--     cross-tenant owner structurally impossible.
--   * A workspace carries its own limits (monthly token budget, requests and
--     tokens per minute, concurrent requests). A request made in a workspace
--     counts against the user, the workspace and the workspace's owning
--     department; the tightest limit wins (quota-engine.ts,
--     execution-governance.ts).
--   * federis_workspace_usage rolls monthly workspace usage up, the way
--     federis_department_usage does for departments.
--   * federis_quota_decisions records each rate-limit and budget decision:
--     which scopes applied, which one decided, and why.
--   * federis_user_invitations tracks an invitation sent through Keycloak
--     (execute-actions e-mail) from PENDING to SENT to ACCEPTED.
--
--   Every new table is tenant-scoped and FORCEs row-level security: their only
--   access paths are written alongside this migration and always set
--   app.current_tenant_id first.
-- Created: 2026-12-17

-- ============================================================================
-- Tenant-qualified keys the composite foreign keys below point at
-- ============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_tenant_dept
  ON federis_departments(tenant_id, dept_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_tenant_workspace
  ON federis_workspaces(tenant_id, workspace_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_data_domains_tenant_domain
  ON federis_data_domains(tenant_id, domain_id);

-- ============================================================================
-- federis_workspaces: owning department and workspace limits
-- ============================================================================

ALTER TABLE federis_workspaces ADD COLUMN IF NOT EXISTS owner_dept_id TEXT;
ALTER TABLE federis_workspaces ADD COLUMN IF NOT EXISTS token_budget_monthly BIGINT NOT NULL DEFAULT 0;
ALTER TABLE federis_workspaces ADD COLUMN IF NOT EXISTS rate_limit_rpm INTEGER;
ALTER TABLE federis_workspaces ADD COLUMN IF NOT EXISTS rate_limit_tokens_per_min INTEGER;
ALTER TABLE federis_workspaces ADD COLUMN IF NOT EXISTS max_concurrent_requests INTEGER;

ALTER TABLE federis_workspaces DROP CONSTRAINT IF EXISTS fk_workspaces_owner_department;
ALTER TABLE federis_workspaces
  ADD CONSTRAINT fk_workspaces_owner_department
  FOREIGN KEY (tenant_id, owner_dept_id)
  REFERENCES federis_departments(tenant_id, dept_id);

ALTER TABLE federis_workspaces DROP CONSTRAINT IF EXISTS ck_workspaces_limits;
ALTER TABLE federis_workspaces
  ADD CONSTRAINT ck_workspaces_limits CHECK (
    token_budget_monthly >= 0
    AND (rate_limit_rpm IS NULL OR rate_limit_rpm > 0)
    AND (rate_limit_tokens_per_min IS NULL OR rate_limit_tokens_per_min > 0)
    AND (max_concurrent_requests IS NULL OR max_concurrent_requests > 0)
  );

CREATE INDEX IF NOT EXISTS idx_workspaces_owner_department
  ON federis_workspaces(tenant_id, owner_dept_id)
  WHERE owner_dept_id IS NOT NULL;

COMMENT ON COLUMN federis_workspaces.owner_dept_id IS
  'Owning department (same tenant). NULL = not owned; quota then rolls up to the requesting user''s own department.';
COMMENT ON COLUMN federis_workspaces.token_budget_monthly IS 'Monthly token ceiling for the workspace. 0 = no workspace ceiling.';
COMMENT ON COLUMN federis_workspaces.rate_limit_rpm IS 'Max requests per minute across the workspace. NULL = no limit.';
COMMENT ON COLUMN federis_workspaces.rate_limit_tokens_per_min IS 'Max tokens per minute across the workspace. NULL = no limit.';
COMMENT ON COLUMN federis_workspaces.max_concurrent_requests IS 'Max in-flight requests across the workspace. NULL = no limit.';

-- The workspace audit log gains the actions this migration introduces.
ALTER TABLE federis_workspace_audit_log DROP CONSTRAINT IF EXISTS federis_workspace_audit_log_action_check;
ALTER TABLE federis_workspace_audit_log
  ADD CONSTRAINT federis_workspace_audit_log_action_check CHECK (action IN (
    'CREATED', 'UPDATED', 'ARCHIVED', 'USER_ASSIGNED', 'USER_REMOVED',
    'OWNER_CHANGED', 'QUOTA_UPDATED', 'DATA_DOMAIN_LINKED', 'DATA_DOMAIN_UNLINKED'
  ));

-- ============================================================================
-- TABLE: federis_workspace_data_domains (workspace ↔ data domain links)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_workspace_data_domains (
  tenant_id    TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  domain_id    TEXT NOT NULL,
  linked_by    TEXT NOT NULL,
  linked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, workspace_id, domain_id),
  CONSTRAINT fk_workspace_data_domains_workspace
    FOREIGN KEY (tenant_id, workspace_id) REFERENCES federis_workspaces(tenant_id, workspace_id),
  CONSTRAINT fk_workspace_data_domains_domain
    FOREIGN KEY (tenant_id, domain_id) REFERENCES federis_data_domains(tenant_id, domain_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_data_domains_domain
  ON federis_workspace_data_domains(tenant_id, domain_id);

COMMENT ON TABLE federis_workspace_data_domains IS
  'Data domains a workspace works with. Both ends must belong to the same tenant (composite foreign keys).';

ALTER TABLE federis_workspace_data_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_workspace_data_domains FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_workspace_data_domains;
CREATE POLICY tenant_isolation ON federis_workspace_data_domains
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- ============================================================================
-- TABLE: federis_workspace_usage (monthly roll-up per workspace)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_workspace_usage (
  tenant_id       TEXT NOT NULL,
  workspace_id    TEXT NOT NULL,
  period_start    DATE NOT NULL,
  tokens_consumed BIGINT NOT NULL DEFAULT 0,
  api_calls       BIGINT NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, workspace_id, period_start),
  CONSTRAINT fk_workspace_usage_workspace
    FOREIGN KEY (tenant_id, workspace_id) REFERENCES federis_workspaces(tenant_id, workspace_id)
);

COMMENT ON TABLE federis_workspace_usage IS
  'Monthly token and request totals per workspace, written under row lock by PostgresTokenBudgetGovernor '
  'in the same transaction as the user and department rows, so the hierarchy always adds up.';

ALTER TABLE federis_workspace_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_workspace_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_workspace_usage;
CREATE POLICY tenant_isolation ON federis_workspace_usage
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- A reservation remembers its workspace so finalize() reconciles the same rows.
ALTER TABLE federis_token_budget_reservations ADD COLUMN IF NOT EXISTS workspace_id TEXT;

-- ============================================================================
-- TABLE: federis_quota_decisions (append-only decision audit)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_quota_decisions (
  decision_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      TEXT NOT NULL,
  request_id     TEXT,
  user_id        TEXT NOT NULL,
  dept_id        TEXT,
  workspace_id   TEXT,
  stage          TEXT NOT NULL CHECK (stage IN ('RATE', 'BUDGET')),
  outcome        TEXT NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED')),
  deciding_scope TEXT CHECK (deciding_scope IN ('DEPARTMENT', 'WORKSPACE', 'USER')),
  limit_type     TEXT,
  reason         TEXT NOT NULL,
  details        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (decision_id)
);

CREATE INDEX IF NOT EXISTS idx_quota_decisions_tenant_created
  ON federis_quota_decisions(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quota_decisions_request
  ON federis_quota_decisions(tenant_id, request_id)
  WHERE request_id IS NOT NULL;

COMMENT ON TABLE federis_quota_decisions IS
  'One row per quota decision. details.scopes lists every scope (department, workspace, user) that applied, '
  'with its limit and usage; deciding_scope names the scope whose limit was tightest when a request was denied.';

-- Append-only for everyone: a trigger, because a later blanket GRANT (0071
-- re-grants every table to federis_app) would undo a REVOKE.
CREATE OR REPLACE FUNCTION federis_quota_decisions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'federis_quota_decisions is append-only';
END $$;
DROP TRIGGER IF EXISTS trg_quota_decisions_append_only ON federis_quota_decisions;
CREATE TRIGGER trg_quota_decisions_append_only
  BEFORE UPDATE OR DELETE ON federis_quota_decisions
  FOR EACH ROW EXECUTE FUNCTION federis_quota_decisions_append_only();

ALTER TABLE federis_quota_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_quota_decisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_quota_decisions;
CREATE POLICY tenant_isolation ON federis_quota_decisions
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- ============================================================================
-- TABLE: federis_user_invitations
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_user_invitations (
  invitation_id     TEXT NOT NULL,
  tenant_id         TEXT NOT NULL,
  email             TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  dept_id           TEXT,
  workspace_ids     JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_domain_ids   JSONB NOT NULL DEFAULT '[]'::jsonb,
  keycloak_user_id  TEXT,
  status            TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING', 'SENT', 'ACCEPTED', 'FAILED', 'EXPIRED', 'REVOKED')),
  last_error        TEXT,
  invited_by        TEXT NOT NULL,
  sent_at           TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ,
  accepted_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (invitation_id),
  CONSTRAINT fk_user_invitations_department
    FOREIGN KEY (tenant_id, dept_id) REFERENCES federis_departments(tenant_id, dept_id)
);

-- One open invitation per address per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_invitations_open_email
  ON federis_user_invitations(tenant_id, lower(email))
  WHERE status IN ('PENDING', 'SENT');
CREATE INDEX IF NOT EXISTS idx_user_invitations_tenant_created
  ON federis_user_invitations(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_invitations_keycloak_user
  ON federis_user_invitations(keycloak_user_id)
  WHERE keycloak_user_id IS NOT NULL;

COMMENT ON TABLE federis_user_invitations IS
  'Users provisioned by invitation. The Keycloak account is created without a password; Keycloak e-mails the '
  'user an execute-actions link (verify e-mail, set password). ACCEPTED once the user has completed those actions '
  'or signed in.';

ALTER TABLE federis_user_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_user_invitations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_user_invitations;
CREATE POLICY tenant_isolation ON federis_user_invitations
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- ============================================================================
-- Grants for the restricted application role (0071)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'federis_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON federis_workspace_data_domains TO federis_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON federis_workspace_usage TO federis_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON federis_user_invitations TO federis_app;
    GRANT SELECT, INSERT ON federis_quota_decisions TO federis_app;
  END IF;
END $$;
