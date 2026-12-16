-- docs/ai-studio-training-architecture.md §4/§6: formalizes TrainingJob's
-- own bare artifactUri/artifactDigest pair into a real, independently
-- queryable Artifact resource, reusing the same polymorphic-JSONB-with-
-- consistency-CHECKs pattern already established for
-- federis_ai_studio_resources (see 0064, extended in 0096). Additive only —
-- no existing row, column, or constraint is dropped or narrowed beyond
-- what's needed to also admit ARTIFACT rows.
--
-- Unlike every other resource kind here, an Artifact has no lifecycle/
-- status field of its own — it is immutable, created once at training
-- completion (see contracts.ts's ArtifactSchema doc comment) — so
-- federis_ai_studio_status_consistent is widened to exempt ARTIFACT rows
-- entirely rather than requiring a synthetic status field in the payload.

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_resources_resource_kind_check;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_resources_resource_kind_check
  CHECK (resource_kind IN ('DATASET', 'WORKSPACE', 'TRAINING_JOB', 'DATASET_VERSION', 'ARTIFACT'));

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_identity_consistent;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_identity_consistent CHECK (
    (resource_kind = 'DATASET' AND payload->>'datasetId' = resource_id)
    OR (resource_kind = 'WORKSPACE' AND payload->>'workspaceId' = resource_id)
    OR (resource_kind = 'TRAINING_JOB' AND payload->>'jobId' = resource_id)
    OR (resource_kind = 'DATASET_VERSION' AND payload->>'datasetVersionId' = resource_id)
    OR (resource_kind = 'ARTIFACT' AND payload->>'artifactId' = resource_id)
  );

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_status_consistent;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_status_consistent CHECK (
    resource_kind = 'ARTIFACT' OR (payload ? 'status' AND payload->>'status' = status)
  );

CREATE INDEX IF NOT EXISTS idx_ai_studio_artifacts_by_job
  ON federis_ai_studio_resources (tenant_id, ((payload->>'jobId')))
  WHERE resource_kind = 'ARTIFACT';

COMMENT ON CONSTRAINT federis_ai_studio_identity_consistent ON federis_ai_studio_resources IS
  'Each resource_kind''s row id must match the corresponding id field inside its own JSONB payload — extended in 0097 to cover ARTIFACT.';

COMMENT ON CONSTRAINT federis_ai_studio_status_consistent ON federis_ai_studio_resources IS
  'payload.status must match the row''s own status column, for every resource_kind except ARTIFACT, which has no status field (immutable, created once) — see 0097.';
