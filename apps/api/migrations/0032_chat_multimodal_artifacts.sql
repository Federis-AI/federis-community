-- Migration 0032: tenant-scoped metadata for externally stored chat artifacts.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_chat_conversations_owner_id'
      AND conrelid = 'federis_chat_conversations'::regclass
  ) THEN
    ALTER TABLE federis_chat_conversations
      ADD CONSTRAINT uq_chat_conversations_owner_id UNIQUE (id, tenant_id, user_id);
  END IF;
END $$;

ALTER TABLE federis_chat_messages
  ADD COLUMN IF NOT EXISTS classification TEXT NOT NULL DEFAULT 'TOP_SECRET'
  CHECK (classification IN ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'));

CREATE TABLE IF NOT EXISTS federis_chat_artifacts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 255),
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('DOCUMENT', 'IMAGE', 'AUDIO', 'GENERATED_IMAGE', 'GENERATED_AUDIO')),
  size_bytes BIGINT NOT NULL CHECK (size_bytes BETWEEN 1 AND 26214400),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'VALIDATED', 'READY', 'REJECTED')),
  classification TEXT NOT NULL CHECK (classification IN ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET')),
  object_key TEXT NOT NULL UNIQUE,
  derived_text TEXT NOT NULL DEFAULT '' CHECK (char_length(derived_text) <= 100000),
  processing_summary TEXT CHECK (char_length(processing_summary) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_chat_artifacts_conversation_owner
    FOREIGN KEY (conversation_id, tenant_id, user_id)
    REFERENCES federis_chat_conversations(id, tenant_id, user_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_artifacts_owner
  ON federis_chat_artifacts(tenant_id, user_id, conversation_id, created_at DESC);

ALTER TABLE federis_chat_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_chat_artifacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS federis_chat_artifacts_owner_isolation ON federis_chat_artifacts;
CREATE POLICY federis_chat_artifacts_owner_isolation ON federis_chat_artifacts
  USING (
    (tenant_id = current_setting('app.current_tenant_id', true)
      AND user_id = current_setting('app.current_user_id', true))
    OR current_setting('app.chat_maintenance', true) = 'true'
  )
  WITH CHECK (
    (tenant_id = current_setting('app.current_tenant_id', true)
      AND user_id = current_setting('app.current_user_id', true))
    OR current_setting('app.chat_maintenance', true) = 'true'
  );

COMMENT ON TABLE federis_chat_artifacts IS
  'RLS-protected metadata and extracted context for governed chat artifacts; binary objects remain in a replaceable external S3-compatible store.';
