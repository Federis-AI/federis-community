-- Migration: 0111_fix_model_catalog_legacy_bridge_schema.sql
-- Description: Fix a real schema-history bug in the legacy federis_model_catalog
--   bridge table (admin-registry.ts's linkModelVersion) causing every
--   post-deploy catalog sync to silently fail and roll back.
-- Created: 2026-09-22
--
-- federis_model_catalog has FOUR conflicting CREATE TABLE definitions across
-- migrations 0009, 0015, 0021, 0025 (0021's and 0025's both guard on the
-- table not already existing, so they're no-ops on any database where an
-- earlier migration already created it). 0009 runs first on every real
-- database, so its schema — model_id UUID, tenant_id UUID NOT NULL,
-- model_name TEXT, created_at, updated_at — is what's actually live
-- everywhere. admin-registry.ts's linkModelVersion (find-or-create bridge
-- to federis_model_versions, added later assuming 0021's intended shape)
-- INSERTs `model_type` (a column 0009's live table never had) and never
-- supplies `tenant_id` (which 0009 made NOT NULL, but linkModelVersion's
-- own doc comment says is deliberately left NULL — "a best-effort
-- traceability link, not a tenant-scoped record").
--
-- Confirmed live (federis-api pod logs, 2026-09-22): every post-deploy
-- catalog sync for a new model was throwing
-- `column "model_type" of relation "federis_model_catalog" does not exist`
-- inside linkModelVersion's own PoolClient transaction — which then
-- aborted the whole transaction (`current transaction is aborted, commands
-- ignored until end of transaction block`), silently rolling back the
-- REAL catalog upsert (the one the DevOps/Model Governance UI reads) that
-- runs later in the same transaction. The deploy operation itself still
-- reported SUCCEEDED (it's a separate step), so the model appeared
-- "Deployed to Cluster" in the Governed Model Requests Queue but never
-- showed up in the Model Governance/Risk Register list — the exact
-- symptom this migration fixes.
--
-- Both changes are idempotent — safe to run regardless of which of the
-- four historical CREATE TABLE statements actually created this table on
-- a given database.

ALTER TABLE federis_model_catalog
  ADD COLUMN IF NOT EXISTS model_type TEXT;

ALTER TABLE federis_model_catalog
  ALTER COLUMN tenant_id DROP NOT NULL;
