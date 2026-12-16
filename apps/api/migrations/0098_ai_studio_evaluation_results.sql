-- docs/ai-studio-training-architecture.md §4/§6: "Evaluation (EvaluationJob
-- -> EvaluationResult -> Quality Gate)". Formalizes an EVALUATE
-- TrainingJob's completion into a real, independently queryable
-- EvaluationResult resource carrying an actual computed pass/fail Quality
-- Gate, reusing the same polymorphic-JSONB-with-consistency-CHECKs pattern
-- already established for federis_ai_studio_resources (see 0064, extended
-- in 0096/0097). Additive only — no existing row, column, or constraint is
-- dropped or narrowed beyond what's needed to also admit EVALUATION_RESULT
-- rows.
--
-- Like ARTIFACT (0097), an EvaluationResult has no lifecycle/status field
-- of its own — it is immutable, created once at evaluation completion (see
-- contracts.ts's EvaluationResultSchema doc comment) — so
-- federis_ai_studio_status_consistent is widened again to also exempt
-- EVALUATION_RESULT rows.

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_resources_resource_kind_check;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_resources_resource_kind_check
  CHECK (resource_kind IN ('DATASET', 'WORKSPACE', 'TRAINING_JOB', 'DATASET_VERSION', 'ARTIFACT', 'EVALUATION_RESULT'));

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_identity_consistent;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_identity_consistent CHECK (
    (resource_kind = 'DATASET' AND payload->>'datasetId' = resource_id)
    OR (resource_kind = 'WORKSPACE' AND payload->>'workspaceId' = resource_id)
    OR (resource_kind = 'TRAINING_JOB' AND payload->>'jobId' = resource_id)
    OR (resource_kind = 'DATASET_VERSION' AND payload->>'datasetVersionId' = resource_id)
    OR (resource_kind = 'ARTIFACT' AND payload->>'artifactId' = resource_id)
    OR (resource_kind = 'EVALUATION_RESULT' AND payload->>'evaluationId' = resource_id)
  );

ALTER TABLE federis_ai_studio_resources
  DROP CONSTRAINT IF EXISTS federis_ai_studio_status_consistent;

ALTER TABLE federis_ai_studio_resources
  ADD CONSTRAINT federis_ai_studio_status_consistent CHECK (
    resource_kind IN ('ARTIFACT', 'EVALUATION_RESULT') OR (payload ? 'status' AND payload->>'status' = status)
  );

CREATE INDEX IF NOT EXISTS idx_ai_studio_evaluation_results_by_job
  ON federis_ai_studio_resources (tenant_id, ((payload->>'jobId')))
  WHERE resource_kind = 'EVALUATION_RESULT';

COMMENT ON CONSTRAINT federis_ai_studio_identity_consistent ON federis_ai_studio_resources IS
  'Each resource_kind''s row id must match the corresponding id field inside its own JSONB payload — extended in 0098 to cover EVALUATION_RESULT.';

COMMENT ON CONSTRAINT federis_ai_studio_status_consistent ON federis_ai_studio_resources IS
  'payload.status must match the row''s own status column, for every resource_kind except ARTIFACT/EVALUATION_RESULT, which have no status field (immutable, created once) — see 0097/0098.';
