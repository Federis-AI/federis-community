-- Migration: 0078_fix_exception_approvals_schema.sql
-- Description: Repairs a confirmed P0 defect — model-risk-governance.ts's
--   POST/GET /api/models/:modelId/governance/exception-approval(s) handlers
--   read/write columns (id, override_value, active) that migration 0049
--   never created on federis_model_exception_approvals (the real PK is
--   exception_id, there is no active column — status TEXT is used instead
--   — and approved_at is NOT NULL with no default, never supplied by the
--   route). On any real PostgreSQL-backed deployment the INSERT throws;
--   the route's own try/catch then returns 503 DURABLE_STORE_UNAVAILABLE
--   outside local-demo, so exceptions could never actually be granted.
--
--   Two genuinely missing columns are added rather than papering over the
--   route with the migration's existing shape:
--     - override_value: EXPLAINABILITY_THRESHOLD exceptions require this
--       (the route enforces it in application code) but nowhere in the
--       original schema was there a column to persist it.
--     - tenant_id: every sibling table in this same migration file
--       (federis_consumer_grievances, created directly above this one)
--       has tenant_id NOT NULL; this table inexplicably didn't. Added for
--       future tenant isolation — NOT wired to RLS/set_config in this
--       migration, since 0070's own finding is that ENABLE ROW LEVEL
--       SECURITY is inert against this deployment's DB role without
--       FORCE, and FORCE is only safe once the route code actually sets
--       app.current_tenant_id before every query (it doesn't yet). That
--       remains a separate, tracked follow-up — this migration only adds
--       the column and backfills a default so existing rows stay valid.
--
--   The route itself (model-risk-governance.ts) is fixed in the same
--   change to use exception_id/status/tenant_id/override_value and to
--   actually supply approved_at.
-- Created: 2026-09-03

BEGIN;

ALTER TABLE federis_model_exception_approvals
  ADD COLUMN IF NOT EXISTS override_value DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';

-- Drop the default after backfill so new rows are forced to supply a real
-- tenant_id explicitly (matches federis_consumer_grievances' own NOT NULL,
-- no-default column right above it in migration 0049).
ALTER TABLE federis_model_exception_approvals
  ALTER COLUMN tenant_id DROP DEFAULT;

CREATE INDEX IF NOT EXISTS idx_fmea_tenant_id
  ON federis_model_exception_approvals (tenant_id);

COMMENT ON COLUMN federis_model_exception_approvals.override_value IS
  'Numeric override value for EXPLAINABILITY_THRESHOLD exceptions (the route requires this when exceptionType=EXPLAINABILITY_THRESHOLD). Null for other exception types.';
COMMENT ON COLUMN federis_model_exception_approvals.tenant_id IS
  'Bank/institution tenant identifier. Column added in 0078 after being missing from the original 0049 table — NOT yet enforced via RLS, see this migration''s header comment.';

COMMIT;
