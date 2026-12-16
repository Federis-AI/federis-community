-- Migration 0148: replace the untouched demo model catalog seed.
-- Fresh installs answer out of the box.
--
-- Migration 0026 seeds a BankHQ demo model catalog (three vLLM-routed models)
-- with no model risk lifecycle metadata. The catalog schema then reads every
-- model as UNDER_DEVELOPMENT, so the governance gate denies every request, and
-- the Community Edition has no route to make a model ACTIVE. The quick start
-- (docker compose up) therefore could not answer any model.
--
-- Without a stored catalog the API uses the bundled catalog
-- (ops/platform/model-catalog/approved-models.json), whose models carry full,
-- ACTIVE lifecycle metadata. This removes the stored catalog only while it is
-- still the untouched 0026 seed:
--   * version = 1: every write through the API bumps the version, so an
--     operator-edited catalog is never removed;
--   * the seed's own catalogVersion;
--   * no model has lifecycle (mrmf) metadata, so no governance decision is lost.
-- A deployment whose catalog was never edited serves no model today (every
-- seeded model is denied); after this it serves the bundled catalog.

DELETE FROM federis_control_plane_records
WHERE record_key = 'model_catalog'
  AND version = 1
  AND payload ->> 'catalogVersion' = 'bankhq-demo-2026-06-20'
  AND jsonb_typeof(payload -> 'models') = 'array'
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(payload -> 'models') AS stored(model)
    WHERE stored.model ? 'mrmf'
  );
