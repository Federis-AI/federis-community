-- Removes the Model Evaluation feature (EVALUATE TrainingJobs,
-- EvaluationResult/Quality Gate) end to end, per explicit product decision
-- to drop it — reverses exactly what 0098 (and the EVALUATE-related pieces
-- of the base 0064/TrainingJobSchema) added. Migrations are append-only in
-- this repo (never edit an already-applied one — see 0099's own migration-
-- tracking fix), so this is a new migration that narrows things back down
-- rather than a rewrite of 0098.
--
-- Data cleanup first, before the constraints are narrowed, since a
-- narrower CHECK would otherwise reject rows that still exist from before
-- this migration ran.
DELETE FROM federis_ai_studio_training_metrics
WHERE job_id IN (
  SELECT resource_id FROM federis_ai_studio_resources
  WHERE resource_kind = 'TRAINING_JOB' AND payload->>'jobType' = 'EVALUATE'
);

DELETE FROM federis_ai_studio_resources WHERE resource_kind = 'EVALUATION_RESULT';
DELETE FROM federis_ai_studio_resources WHERE resource_kind = 'TRAINING_JOB' AND payload->>'jobType' = 'EVALUATE';

DROP INDEX IF EXISTS idx_ai_studio_evaluation_results_by_job;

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

COMMENT ON CONSTRAINT federis_ai_studio_identity_consistent ON federis_ai_studio_resources IS
  'Each resource_kind''s row id must match the corresponding id field inside its own JSONB payload — EVALUATION_RESULT removed in 0100 (Model Evaluation feature dropped).';

COMMENT ON CONSTRAINT federis_ai_studio_status_consistent ON federis_ai_studio_resources IS
  'payload.status must match the row''s own status column, for every resource_kind except ARTIFACT, which has no status field (immutable, created once) — see 0097; EVALUATION_RESULT removed in 0100.';
