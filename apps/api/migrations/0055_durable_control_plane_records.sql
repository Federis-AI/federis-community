CREATE TABLE IF NOT EXISTS federis_durable_module_records (
  namespace       TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  record_id       TEXT NOT NULL,
  payload         JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (namespace, tenant_id, record_id)
);

CREATE INDEX IF NOT EXISTS idx_control_plane_records_tenant_namespace
  ON federis_durable_module_records (tenant_id, namespace, updated_at DESC);

COMMENT ON TABLE federis_durable_module_records IS
  'Durable JSON records for control-plane integrations whose payload schemas are owned by their API modules.';
