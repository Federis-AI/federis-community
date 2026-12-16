-- Index the tenant-scoped Microsoft SSO configurations used by JIT domain enforcement.
-- The tenant value is supplied by the customer configuration; no tenant is embedded here.
CREATE INDEX IF NOT EXISTS idx_federis_sso_azure_tenant_enabled
  ON federis_sso_configurations (tenant_id)
  WHERE provider = 'AZURE_AD' AND enabled = true;

COMMENT ON INDEX idx_federis_sso_azure_tenant_enabled IS
  'Supports tenant-bound Microsoft SSO domain enforcement during federated JIT provisioning';
