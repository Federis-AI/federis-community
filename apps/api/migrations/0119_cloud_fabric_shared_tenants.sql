-- Cloud Fabric: read-only visibility of further tenants' hardware — the
-- platform's own infrastructure (FEDERIS_CLOUD_FABRIC_KUBERNETES_TENANT_ID)
-- to the DevOps operators who run it. The API sets
-- app.cloud_fabric_shared_tenant_ids (comma-separated) per transaction;
-- reads (USING) include those tenants, writes (WITH CHECK) do not.

DROP POLICY IF EXISTS cloud_fabric_assets_tenant_policy ON federis_cloud_fabric_assets;
CREATE POLICY cloud_fabric_assets_tenant_policy ON federis_cloud_fabric_assets
  USING (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
    OR tenant_id = ANY (string_to_array(nullif(current_setting('app.cloud_fabric_shared_tenant_ids', true), ''), ','))
  )
  WITH CHECK (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  );

DROP POLICY IF EXISTS cloud_fabric_observations_tenant_policy ON federis_cloud_fabric_observations;
CREATE POLICY cloud_fabric_observations_tenant_policy ON federis_cloud_fabric_observations
  USING (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
    OR tenant_id = ANY (string_to_array(nullif(current_setting('app.cloud_fabric_shared_tenant_ids', true), ''), ','))
  )
  WITH CHECK (
    current_setting('app.cloud_fabric_platform_access', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  );
