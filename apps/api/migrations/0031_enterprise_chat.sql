-- Migration 0031: durable, tenant-scoped employee chat history.

CREATE TABLE IF NOT EXISTS federis_chat_conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_at TIMESTAMPTZ,
  message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE INDEX IF NOT EXISTS idx_chat_conversations_owner
  ON federis_chat_conversations(tenant_id, user_id, status, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS federis_chat_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES federis_chat_conversations(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('USER', 'ASSISTANT', 'SYSTEM')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'COMPLETE', 'FAILED', 'STOPPED')),
  content TEXT NOT NULL CHECK (char_length(content) <= 100000),
  parent_message_id TEXT REFERENCES federis_chat_messages(id) ON DELETE SET NULL,
  model TEXT,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  governance JSONB,
  feedback JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation
  ON federis_chat_messages(tenant_id, user_id, conversation_id, created_at ASC);

DO $$
DECLARE
  table_name TEXT;
  policy_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'federis_chat_conversations',
    'federis_chat_messages'
  ]
  LOOP
    policy_name := table_name || '_owner_isolation';
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', policy_name, table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ((tenant_id = current_setting(''app.current_tenant_id'', true) AND user_id = current_setting(''app.current_user_id'', true)) OR current_setting(''app.chat_maintenance'', true) = ''true'') WITH CHECK ((tenant_id = current_setting(''app.current_tenant_id'', true) AND user_id = current_setting(''app.current_user_id'', true)) OR current_setting(''app.chat_maintenance'', true) = ''true'')',
      policy_name,
      table_name
    );
  END LOOP;
END $$;

COMMENT ON TABLE federis_chat_conversations IS
  'Tenant and user isolated conversation metadata for the authenticated Federis employee chat surface.';
COMMENT ON TABLE federis_chat_messages IS
  'Governed chat messages, evidence citations, feedback, and audit correlation metadata.';
