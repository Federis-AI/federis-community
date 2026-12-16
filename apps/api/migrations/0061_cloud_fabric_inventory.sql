-- Federis Cloud Fabric durable hardware inventory.
-- External BMC payloads remain outside the core; normalized observations and
-- integrity hashes are retained as governed control-plane evidence.

CREATE TABLE IF NOT EXISTS federis_cloud_fabric_assets (
  asset_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  region TEXT NOT NULL,
  health TEXT NOT NULL CHECK (health IN ('OK', 'WARNING', 'CRITICAL', 'UNKNOWN')),
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN (
    'DISCOVERED', 'AVAILABLE', 'RESERVED', 'PROVISIONING', 'ACTIVE',
    'MAINTENANCE', 'QUARANTINED', 'SANITISING', 'RETIRED'
  )),
  observed_state_revision TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  asset JSONB NOT NULL,
  CONSTRAINT federis_cloud_fabric_asset_tenant_immutable
    CHECK (asset->>'tenantId' = tenant_id),
  CONSTRAINT federis_cloud_fabric_asset_identity_consistent
    CHECK (asset->>'assetId' = asset_id),
  UNIQUE (asset_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_cloud_fabric_assets_tenant_updated
  ON federis_cloud_fabric_assets (tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_fabric_assets_site
  ON federis_cloud_fabric_assets (tenant_id, site_id);
CREATE INDEX IF NOT EXISTS idx_cloud_fabric_assets_provider
  ON federis_cloud_fabric_assets (provider_id);

CREATE TABLE IF NOT EXISTS federis_cloud_fabric_observations (
  observation_id BIGSERIAL PRIMARY KEY,
  asset_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  observed_state_revision TEXT NOT NULL,
  raw_evidence_hash TEXT NOT NULL,
  observation JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (asset_id, observed_state_revision),
  CONSTRAINT federis_cloud_fabric_observation_asset_tenant_fk
    FOREIGN KEY (asset_id, tenant_id)
    REFERENCES federis_cloud_fabric_assets(asset_id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT federis_cloud_fabric_observation_tenant_consistent
    CHECK (observation->>'assetId' = asset_id)
);

CREATE INDEX IF NOT EXISTS idx_cloud_fabric_observations_tenant_asset
  ON federis_cloud_fabric_observations (tenant_id, asset_id, observed_at DESC);

ALTER TABLE federis_cloud_fabric_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cloud_fabric_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE federis_cloud_fabric_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cloud_fabric_observations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cloud_fabric_assets_tenant_policy
  ON federis_cloud_fabric_assets;
CREATE POLICY cloud_fabric_assets_tenant_policy
  ON federis_cloud_fabric_assets
  USING (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  )
  WITH CHECK (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  );

DROP POLICY IF EXISTS cloud_fabric_observations_tenant_policy
  ON federis_cloud_fabric_observations;
CREATE POLICY cloud_fabric_observations_tenant_policy
  ON federis_cloud_fabric_observations
  USING (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  )
  WITH CHECK (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  );

COMMENT ON TABLE federis_cloud_fabric_assets IS
  'Tenant-isolated normalized Cloud Fabric hardware inventory.';
COMMENT ON TABLE federis_cloud_fabric_observations IS
  'Append-only normalized hardware observations and integrity evidence hashes.';
