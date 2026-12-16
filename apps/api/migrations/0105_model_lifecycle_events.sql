-- Immutable model lifecycle event log (roadmap item #10). Every place
-- ApprovedModelRecord.status or mrmf.lifecycleState changes writes a row
-- here — admin-registry.ts's catalog upsert/suspension/decommission,
-- model-builds.ts's PROPOSED stub creation, and the AI Studio
-- upsertCandidate() write-back. Append-only by convention (no repository
-- method here ever issues UPDATE/DELETE against this table), same as this
-- codebase's other audit-trail tables.

CREATE TABLE IF NOT EXISTS model_lifecycle_events (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT,
  model_id                 TEXT NOT NULL,
  from_status              TEXT,
  to_status                TEXT NOT NULL,
  from_lifecycle_state     TEXT,
  to_lifecycle_state       TEXT,
  actor_id                 TEXT,
  reason                   TEXT,
  approval_reference       TEXT,
  occurred_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_lifecycle_events_model ON model_lifecycle_events(model_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_model_lifecycle_events_tenant ON model_lifecycle_events(tenant_id, occurred_at DESC);

COMMENT ON TABLE model_lifecycle_events IS
  'Immutable audit trail of ApprovedModelRecord status/lifecycleState transitions. tenant_id is nullable for platform-level (non-tenant-scoped) models. Written from admin-registry.ts, model-builds.ts, and the AI Studio catalog write-back — never updated or deleted.';
