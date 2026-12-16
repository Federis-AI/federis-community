-- Migration: 0066_tenant_audit_log.sql
-- Description: Audit log for tenant lifecycle transitions (create/status-change/decommission),
--   mirroring the existing federis_department_audit_log pattern for departments.
-- Created: 2026-08-20

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- TABLE: federis_tenant_audit_log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_tenant_audit_log (
  event_id   UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id  TEXT NOT NULL REFERENCES federis_tenants(tenant_id),
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('CREATED', 'STATUS_CHANGED', 'DECOMMISSIONED')),
  details    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id)
);

CREATE INDEX IF NOT EXISTS idx_tenant_audit_log_tenant
  ON federis_tenant_audit_log(tenant_id);

COMMENT ON TABLE federis_tenant_audit_log IS
  'Append-only audit trail for tenant lifecycle transitions. No RLS: the tenant '
  'itself is the root scoping unit, not a tenant-scoped child entity.';
COMMENT ON COLUMN federis_tenant_audit_log.action IS
  'CREATED on tenant creation, STATUS_CHANGED for any non-terminal transition, '
  'DECOMMISSIONED specifically for the terminal soft-delete transition.';
