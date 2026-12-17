-- Migration: 0152_knowledge_embedding_state.sql
-- Description: Each tenant's knowledge-base embedding model.
--
--   The tenant chooses its embedding model in Knowledge Base > Model
--   Registry (federis_model_role_assignments.embedding_model_id). This table
--   holds what the knowledge base is actually using, so a model change never
--   mixes vectors from two models:
--
--   * active_*: the model, vector size and OpenSearch index ingestion and
--     search use now. One index per model; documents in it are filtered by
--     tenant.
--   * target_* and switch_*: a model change in progress. Documents are
--     re-embedded from the active index into the target model's index in the
--     background; the admin confirms the document and chunk counts, and the
--     switch to the target happens in one transaction. A failed switch keeps
--     the active model; a confirmed one deletes the old model's vectors.
--   * selected_model_id: the model chosen in the Model Registry (NULL = none:
--     ingestion is refused and search falls back to keywords, marked
--     degraded).
--
--   Tenant-scoped and FORCE row-level security: every access path sets
--   app.current_tenant_id first (knowledge-embedding.ts).
-- Created: 2026-12-17

CREATE TABLE IF NOT EXISTS federis_knowledge_embedding_state (
  tenant_id           TEXT PRIMARY KEY,
  selected_model_id   TEXT,
  active_model_id     TEXT,
  active_dimensions   INTEGER CHECK (active_dimensions IS NULL OR active_dimensions > 0),
  -- Kept when the model is cleared: keyword search still reads this index.
  active_index        TEXT,
  target_model_id     TEXT,
  target_dimensions   INTEGER CHECK (target_dimensions IS NULL OR target_dimensions > 0),
  target_index        TEXT,
  switch_status       TEXT NOT NULL DEFAULT 'IDLE'
                      CHECK (switch_status IN ('IDLE', 'REINDEXING', 'READY', 'FAILED')),
  source_documents    INTEGER,
  source_chunks       INTEGER,
  indexed_documents   INTEGER,
  indexed_chunks      INTEGER,
  switch_error        TEXT,
  switch_started_at   TIMESTAMPTZ,
  switch_finished_at  TIMESTAMPTZ,
  updated_by          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_knowledge_embedding_active CHECK (
    (active_model_id IS NULL) OR (active_dimensions IS NOT NULL AND active_index IS NOT NULL)
  ),
  CONSTRAINT ck_knowledge_embedding_target CHECK (
    (switch_status = 'IDLE' AND target_model_id IS NULL)
    OR (switch_status <> 'IDLE' AND target_model_id IS NOT NULL
        AND target_dimensions IS NOT NULL AND target_index IS NOT NULL)
  )
);

COMMENT ON TABLE federis_knowledge_embedding_state IS
  'The embedding model, vector size and OpenSearch index each tenant''s knowledge base uses, and any model switch in progress.';

ALTER TABLE federis_knowledge_embedding_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_knowledge_embedding_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_knowledge_embedding_state;
CREATE POLICY tenant_isolation ON federis_knowledge_embedding_state
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'federis_app') THEN
    GRANT SELECT, INSERT, UPDATE ON federis_knowledge_embedding_state TO federis_app;
  END IF;
END $$;
