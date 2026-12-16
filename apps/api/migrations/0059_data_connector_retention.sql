-- 0059: Real retention/TTL enforcement for federis_data_connectors.
-- The `retention` column has always been a free-text display label (e.g.
-- "7 Years") with nothing anywhere parsing or enforcing it. This adds a
-- structured `retention_days` column that the new purgeExpiredConnectors
-- job actually reads to transition expired connectors to status='EXPIRED'
-- (a governance-state change, not a deletion, so approval_history is kept).

BEGIN;

ALTER TABLE federis_data_connectors
  ADD COLUMN IF NOT EXISTS retention_days INTEGER;

ALTER TABLE federis_data_connectors
  DROP CONSTRAINT IF EXISTS federis_data_connectors_status_chk;

ALTER TABLE federis_data_connectors
  ADD CONSTRAINT federis_data_connectors_status_chk
    CHECK (status IN ('ACTIVE', 'INACTIVE', 'DEGRADED', 'EXPIRED'));

COMMIT;
