-- Roadmap #13 (artifact-as-entity), discovered while implementing it: eight
-- tables referenced by PostgresAdminRegistry's model-signing/provenance/
-- rollout/metrics methods (apps/api/src/infrastructure/admin-registry.ts)
-- were never created by any migration. Every one of those methods wraps its
-- query in try/catch and fails closed (verified: false / thrown "not found"
-- errors), so this was a silent no-op against any real Postgres deployment,
-- not a crash — Cosign signature verification, SBOM verification, the
-- maker-checker approval/rejection audit trail, canary rollouts, and
-- runtime metrics have never actually persisted anything.
--
-- model_id is TEXT here (ApprovedModelRecord's own id, e.g.
-- "federis-qwen2-vl") to match how admin-registry.ts actually calls these
-- queries — NOT a foreign key to the legacy UUID-keyed federis_model_catalog
-- (migration 0009), which federis_model_approvals incorrectly uses today
-- (a separate, pre-existing type-mismatch bug: admin-registry.ts's
-- approveModel already passes a TEXT modelId into that UUID column, so
-- inserts there fail; left as-is here — fixing a live table's column type
-- is a separate, higher-risk change than filling in these missing tables).

CREATE TABLE IF NOT EXISTS federis_model_signatures (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  signature_digest   TEXT NOT NULL,
  signed_by          TEXT NOT NULL,
  signed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_signatures_model ON federis_model_signatures(model_id, signed_at DESC);

CREATE TABLE IF NOT EXISTS federis_model_sboms (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  sbom_ref           TEXT NOT NULL,
  vulnerabilities    INTEGER NOT NULL DEFAULT 0,
  generated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_sboms_model ON federis_model_sboms(model_id, generated_at DESC);

CREATE TABLE IF NOT EXISTS federis_model_audit_trail (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  action             TEXT NOT NULL,
  actor_id           TEXT NOT NULL,
  timestamp          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_audit_trail_model ON federis_model_audit_trail(model_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS federis_model_pending_approvals (
  model_id             TEXT PRIMARY KEY,
  model_name           TEXT NOT NULL,
  version              TEXT NOT NULL,
  submitted_by         TEXT NOT NULL,
  submitted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  required_approvals   TEXT[] NOT NULL DEFAULT '{}',
  received_approvals   TEXT[] NOT NULL DEFAULT '{}',
  status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  tenant_id            TEXT
);
CREATE INDEX IF NOT EXISTS idx_model_pending_approvals_tenant ON federis_model_pending_approvals(tenant_id, status);

CREATE TABLE IF NOT EXISTS federis_model_rejections (
  rejection_id       TEXT PRIMARY KEY,
  model_id           TEXT NOT NULL,
  reviewer_id        TEXT NOT NULL,
  rejection_reason   TEXT NOT NULL,
  rejected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_rejections_model ON federis_model_rejections(model_id, rejected_at DESC);

CREATE TABLE IF NOT EXISTS federis_model_rollouts (
  rollout_id           TEXT PRIMARY KEY,
  model_id             TEXT NOT NULL,
  target_percentage    INTEGER NOT NULL,
  current_percentage   INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  started_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_model_rollouts_model ON federis_model_rollouts(model_id, started_at DESC);

CREATE TABLE IF NOT EXISTS federis_rollout_health_checks (
  id                 BIGSERIAL PRIMARY KEY,
  rollout_id         TEXT NOT NULL REFERENCES federis_model_rollouts(rollout_id) ON DELETE CASCADE,
  timestamp          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status             TEXT NOT NULL CHECK (status IN ('HEALTHY', 'DEGRADED', 'UNHEALTHY')),
  error_rate         DOUBLE PRECISION NOT NULL,
  latency            DOUBLE PRECISION NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rollout_health_checks_rollout ON federis_rollout_health_checks(rollout_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS federis_model_runtime_metrics (
  id                    BIGSERIAL PRIMARY KEY,
  model_id              TEXT NOT NULL,
  request_count         BIGINT NOT NULL DEFAULT 0,
  error_rate            DOUBLE PRECISION NOT NULL DEFAULT 0,
  p50_latency           DOUBLE PRECISION,
  p95_latency           DOUBLE PRECISION,
  p99_latency           DOUBLE PRECISION,
  throughput            DOUBLE PRECISION,
  active_instances      INTEGER NOT NULL DEFAULT 0,
  cpu_utilization       DOUBLE PRECISION,
  memory_utilization    DOUBLE PRECISION,
  gpu_utilization       DOUBLE PRECISION,
  last_updated          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_model_runtime_metrics_model ON federis_model_runtime_metrics(model_id, last_updated DESC);
