-- docs/ai-studio-training-architecture.md §6, Phase 4: real, immutable
-- dataset versions. Additive only — federis_ai_studio_resources keeps
-- storing Dataset/Workspace/TrainingJob exactly as it does today; this
-- just widens the same table's resource_kind CHECK to also allow
-- DATASET_VERSION rows, reusing the identical polymorphic-JSONB-with-
-- consistency-CHECKs pattern already established there (see 0064's own
-- comment). No existing row/constraint is dropped or narrowed.

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_resources_resource_kind_check;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_resources_resource_kind_check
  CHECK (resource_kind IN ('DATASET', 'WORKSPACE', 'TRAINING_JOB', 'DATASET_VERSION'));

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_identity_consistent;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_identity_consistent CHECK (
    (resource_kind = 'DATASET' AND payload->>'datasetId' = resource_id)
    OR (resource_kind = 'WORKSPACE' AND payload->>'workspaceId' = resource_id)
    OR (resource_kind = 'TRAINING_JOB' AND payload->>'jobId' = resource_id)
    OR (resource_kind = 'DATASET_VERSION' AND payload->>'datasetVersionId' = resource_id)
  );

CREATE INDEX IF NOT EXISTS idx_ai_studio_dataset_versions_by_dataset
  ON federis_ai_studio_resources (tenant_id, ((payload->>'datasetId')))
  WHERE resource_kind = 'DATASET_VERSION';

COMMENT ON CONSTRAINT federis_ai_studio_identity_consistent ON federis_ai_studio_resources IS
  'Each resource_kind''s row id must match the corresponding id field inside its own JSONB payload — extended in 0096 to cover DATASET_VERSION.';
