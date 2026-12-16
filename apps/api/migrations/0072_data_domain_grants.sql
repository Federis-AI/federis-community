-- Migration: 0072_data_domain_grants.sql
-- Description: Real, admin-managed data-domain entitlement, mirroring
--   federis_user_workspaces (migration 0067) exactly. Data domains
--   (federis_data_domains, migration 0005) already exist as a first-class
--   entity with an admin CRUD API (tenant-admin.ts), but nothing let an
--   admin dynamically grant/revoke a *user's* access to one after
--   creation — allowedDataDomains was only ever set once, at account
--   provisioning time, via a plain JSONB column with no update path. This
--   junction table is the source of truth going forward; the legacy JSONB
--   column is still read (see employee-directory.ts's toUser()) so no
--   existing grant is silently dropped, but new grants/revocations happen
--   here.
-- Created: 2026-08-24

CREATE TABLE IF NOT EXISTS federis_user_data_domains (
  tenant_id  TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  domain_id  TEXT NOT NULL REFERENCES federis_data_domains(domain_id),
  granted_by TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, domain_id)
);

CREATE INDEX IF NOT EXISTS idx_user_data_domains_user
  ON federis_user_data_domains(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_user_data_domains_domain
  ON federis_user_data_domains(tenant_id, domain_id);

COMMENT ON TABLE federis_user_data_domains IS
  'Junction table for the many-to-many relationship between users and data '
  'domains. A user holding no rows here (and no legacy JSONB entries) has '
  'zero data-domain entitlements.';

ALTER TABLE federis_user_data_domains ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_user_data_domains;
CREATE POLICY tenant_isolation ON federis_user_data_domains
  USING (tenant_id = current_setting('app.current_tenant_id', true));

-- Safe to FORCE immediately (unlike the blanket audit called out in
-- migration 0070) — this table is new as of this migration, and its only
-- access path (data-domain-admin.ts) is written from scratch alongside it
-- to always set app.current_tenant_id before querying it.
ALTER TABLE federis_user_data_domains FORCE ROW LEVEL SECURITY;

-- ============================================================================
-- TABLE: federis_data_domain_audit_log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_data_domain_audit_log (
  event_id   UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id  TEXT NOT NULL,
  domain_id  TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('USER_ASSIGNED', 'USER_REMOVED')),
  details    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id)
);

CREATE INDEX IF NOT EXISTS idx_data_domain_audit_tenant
  ON federis_data_domain_audit_log(tenant_id, domain_id);

ALTER TABLE federis_data_domain_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_data_domain_audit_log;
CREATE POLICY tenant_isolation ON federis_data_domain_audit_log
  USING (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE federis_data_domain_audit_log FORCE ROW LEVEL SECURITY;
