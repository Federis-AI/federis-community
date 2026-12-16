-- Federis AI Studio stores governed metadata and external runtime references.
-- Dataset bytes, notebooks, checkpoints, and training containers remain in
-- separately deployed storage and compute providers.

CREATE TABLE IF NOT EXISTS federis_ai_studio_resources (
  tenant_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('DATASET', 'WORKSPACE', 'TRAINING_JOB')),
  resource_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, resource_kind, resource_id),
  CONSTRAINT federis_ai_studio_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT federis_ai_studio_tenant_consistent
    CHECK (payload ? 'tenantId' AND payload->>'tenantId' = tenant_id),
  CONSTRAINT federis_ai_studio_project_consistent
    CHECK (payload ? 'projectId' AND payload->>'projectId' = project_id),
  CONSTRAINT federis_ai_studio_status_consistent
    CHECK (payload ? 'status' AND payload->>'status' = status),
  CONSTRAINT federis_ai_studio_identity_consistent CHECK (
    (resource_kind = 'DATASET' AND payload->>'datasetId' = resource_id)
    OR (resource_kind = 'WORKSPACE' AND payload->>'workspaceId' = resource_id)
    OR (resource_kind = 'TRAINING_JOB' AND payload->>'jobId' = resource_id)
  )
);

CREATE INDEX IF NOT EXISTS idx_ai_studio_tenant_kind_updated
  ON federis_ai_studio_resources (tenant_id, resource_kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_studio_tenant_project
  ON federis_ai_studio_resources (tenant_id, project_id, resource_kind);

ALTER TABLE federis_ai_studio_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ai_studio_resources FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_studio_resources_tenant_policy ON federis_ai_studio_resources;
CREATE POLICY ai_studio_resources_tenant_policy
  ON federis_ai_studio_resources
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_ai_studio_resources IS
  'Tenant-isolated control-plane metadata for governed datasets, notebook workspaces, and model training jobs.';
