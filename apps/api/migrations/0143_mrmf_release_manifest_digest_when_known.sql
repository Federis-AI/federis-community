-- Migration: 0143_mrmf_release_manifest_digest_when_known.sql
-- Description: Every Model Factory deploy leaves a release manifest (RBI MRMF
--   §36) from the deploy's own facts. A model pulled from its source (Hugging
--   Face, Ollama) or served by a provider's API has no artifact digest the
--   platform computed, so the manifest records none (NULL) rather than a
--   made-up value.
-- Created: 2026-10-21
-- Dependencies: Migrations 0088, 0131

BEGIN;

ALTER TABLE federis_release_manifests ALTER COLUMN artifact_digest DROP NOT NULL;

COMMIT;
