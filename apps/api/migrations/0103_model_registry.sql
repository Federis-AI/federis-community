-- Model Registry: admin-configurable model roles for the multi-source query
-- architecture. Deliberately separate from any existing model catalog —
-- see packages/contracts/src/model-registry.ts's header comment for why.

CREATE TABLE IF NOT EXISTS federis_model_registry (
  id                     TEXT PRIMARY KEY,
  tenant_id              TEXT NOT NULL,
  model_id               TEXT NOT NULL,
  display_name           TEXT NOT NULL,
  capability             TEXT NOT NULL CHECK (capability IN ('chat_completion', 'embedding')),
  runtime_target         TEXT,
  embedding_dimensions   INTEGER,
  description            TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  row_version             INTEGER NOT NULL DEFAULT 1,
  created_by             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_model_registry_tenant ON federis_model_registry(tenant_id);
CREATE INDEX IF NOT EXISTS idx_model_registry_capability ON federis_model_registry(tenant_id, capability, status);

ALTER TABLE federis_model_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_registry FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS model_registry_tenant_policy ON federis_model_registry;
CREATE POLICY model_registry_tenant_policy
  ON federis_model_registry
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_registry IS
  'Admin-registered models with a declared capability (chat_completion or embedding), used to populate the model-role-assignment dropdowns and to validate that a role is only ever assigned a capability-compatible model.';


CREATE TABLE IF NOT EXISTS federis_model_role_assignment (
  tenant_id                      TEXT PRIMARY KEY,
  intent_classification_model_id TEXT,
  embedding_model_id             TEXT,
  search_model_id                TEXT,
  updated_by                     TEXT,
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE federis_model_role_assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_role_assignment FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS model_role_assignment_tenant_policy ON federis_model_role_assignment;
CREATE POLICY model_role_assignment_tenant_policy
  ON federis_model_role_assignment
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_role_assignment IS
  'One row per tenant: which registered model (by model_id, validated against federis_model_registry.capability at write time) currently fills each of the three roles. Any column may be NULL — an unassigned role falls back to the platform default model for that internal call.';
COMMENT ON COLUMN federis_model_role_assignment.search_model_id IS
  'Reranking model: re-scores retrieved candidates before evidence selection (see infrastructure/model-registry/llm-reranker.ts). NULL means reranking is off — retrieval behaves exactly as it did before this feature existed.';
