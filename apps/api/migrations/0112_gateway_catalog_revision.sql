-- Authoritative ordering primitive for the inference gateway's model catalog.
--
-- Every mutation that can change the effective gateway catalog (model_catalog
-- writes, LLM provider-profile changes, federis-api boot) increments this
-- revision in the SAME transaction as the mutation — see admin-registry.ts
-- (writeRecord / writeOperations / initialize). Gateways reconcile against
-- GET /internal/inference-gateway/model-catalog using ETag "<revision>", so a
-- gateway pod's freshness never depends on having received a push.
--
-- Platform-wide singleton (no tenant scope, no RLS). Grants come from
-- 0071_restricted_app_role.sql's ALTER DEFAULT PRIVILEGES.
--
-- Convention: any future migration that edits the model_catalog or
-- operations rows in federis_control_plane_records must also run
--   UPDATE federis_gateway_catalog_revision SET revision = revision + 1, updated_at = now() WHERE id = 1;

CREATE TABLE IF NOT EXISTS federis_gateway_catalog_revision (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revision bigint NOT NULL CHECK (revision >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO federis_gateway_catalog_revision (id, revision)
VALUES (1, 1)
ON CONFLICT (id) DO NOTHING;
