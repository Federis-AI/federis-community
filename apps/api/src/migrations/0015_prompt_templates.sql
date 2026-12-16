CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS federis_prompt_templates (
  id              TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT NOT NULL,
  name            TEXT NOT NULL,
  category        TEXT NOT NULL,
  system_prompt   TEXT NOT NULL,
  user_prompt_template TEXT NOT NULL,
  variables       JSONB NOT NULL DEFAULT '[]',
  allowed_models  JSONB NOT NULL DEFAULT '[]',
  min_clearance   TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
  approved_by     TEXT,
  approved_at     TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'DRAFT'
                    CHECK (status IN ('DRAFT','PENDING_APPROVAL','APPROVED','DEPRECATED')),
  version         INTEGER NOT NULL DEFAULT 1,
  usage_count     INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_templates_tenant_status
  ON federis_prompt_templates(tenant_id, status);

CREATE TABLE IF NOT EXISTS federis_template_usage_log (
  log_id       TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL,
  template_id  TEXT NOT NULL REFERENCES federis_prompt_templates(id),
  user_id      TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  variables_used JSONB NOT NULL DEFAULT '{}',
  executed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (log_id)
);

COMMENT ON TABLE federis_prompt_templates IS 'Governed prompt templates with approval workflow';
COMMENT ON TABLE federis_template_usage_log IS 'Audit log of template executions';
