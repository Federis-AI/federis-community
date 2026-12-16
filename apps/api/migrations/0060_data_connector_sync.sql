-- 0060: Real sync-pipeline tracking for federis_data_connectors.
-- Until now a Data Connector was purely a registration/approval/health-check
-- record — nothing ever pulled its data into the retrieval index. This adds
-- columns to record the outcome of the real sync pipeline (connector-sync.ts)
-- so the catalog can show whether — and how successfully — a connector has
-- ever actually delivered content, not just whether it's reachable.

BEGIN;

ALTER TABLE federis_data_connectors
  ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;

ALTER TABLE federis_data_connectors
  ADD COLUMN IF NOT EXISTS last_sync_result JSONB;

COMMIT;
