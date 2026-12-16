-- 0034: Persistent tables for policy lifecycle and guardrails rules
-- These were previously in-memory/mock data; now persisted for production use.

BEGIN;

-- ── Policy Lifecycle ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_policies (
  policy_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('ACCESS_CONTROL','DATA_SOVEREIGNTY','MODEL_GOVERNANCE','RETENTION','GUARDRAIL','NETWORK')),
  description     TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL DEFAULT 1,
  current_status  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (current_status IN ('DRAFT','PENDING_APPROVAL','APPROVED','PUBLISHED','DEPRECATED')),
  owner           TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT 'default',
  tags            JSONB NOT NULL DEFAULT '[]',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_policies_tenant ON federis_policies(tenant_id);
CREATE INDEX IF NOT EXISTS idx_policies_status ON federis_policies(current_status);
CREATE INDEX IF NOT EXISTS idx_policies_type ON federis_policies(type);

CREATE TABLE IF NOT EXISTS federis_policy_versions (
  version_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id           UUID NOT NULL REFERENCES federis_policies(policy_id) ON DELETE CASCADE,
  version             INTEGER NOT NULL,
  status              TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING_APPROVAL','APPROVED','PUBLISHED','DEPRECATED')),
  content             JSONB NOT NULL DEFAULT '{}',
  change_description  TEXT NOT NULL DEFAULT '',
  created_by          TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by         TEXT,
  approved_at         TIMESTAMPTZ,
  published_at        TIMESTAMPTZ,
  deprecated_at       TIMESTAMPTZ,
  UNIQUE (policy_id, version)
);

CREATE INDEX IF NOT EXISTS idx_policy_versions_policy ON federis_policy_versions(policy_id);

-- ── Guardrails Rules ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_guardrail_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('REGEX','ML_CLASSIFIER','KEYWORD_LIST','SEMANTIC','PII_DETECTOR','PROMPT_INJECTION_DETECTOR')),
  category        TEXT NOT NULL CHECK (category IN ('PII','INJECTION','TOXICITY','DATA_LEAK','BIAS')),
  description     TEXT NOT NULL DEFAULT '',
  pattern         TEXT,
  keywords        JSONB,
  model_id        TEXT,
  threshold       NUMERIC(4,3),
  action          TEXT NOT NULL CHECK (action IN ('BLOCK','REDACT','FLAG','ALLOW')),
  severity        TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('CRITICAL','HIGH','MEDIUM','LOW')),
  enabled         BOOLEAN NOT NULL DEFAULT true,
  applies_to      JSONB NOT NULL DEFAULT '["INPUT","OUTPUT"]',
  tenant_id       TEXT NOT NULL DEFAULT 'default',
  hit_count       INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_guardrail_rules_tenant ON federis_guardrail_rules(tenant_id);
CREATE INDEX IF NOT EXISTS idx_guardrail_rules_category ON federis_guardrail_rules(category);
CREATE INDEX IF NOT EXISTS idx_guardrail_rules_enabled ON federis_guardrail_rules(enabled);

-- ── Guardrail Violations Log ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_guardrail_violations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id         UUID NOT NULL REFERENCES federis_guardrail_rules(id) ON DELETE CASCADE,
  category        TEXT NOT NULL,
  severity        TEXT NOT NULL,
  action          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT 'default',
  user_id         TEXT,
  input_snippet   TEXT,
  confidence      NUMERIC(4,3),
  blocked         BOOLEAN NOT NULL DEFAULT false,
  redacted_fields JSONB,
  flagged_for_review BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_violations_rule ON federis_guardrail_violations(rule_id);
CREATE INDEX IF NOT EXISTS idx_violations_tenant_time ON federis_guardrail_violations(tenant_id, created_at DESC);

-- ── Updated-at triggers ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION federis_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_policies_updated ON federis_policies;
CREATE TRIGGER trg_policies_updated
  BEFORE UPDATE ON federis_policies
  FOR EACH ROW EXECUTE FUNCTION federis_set_updated_at();

DROP TRIGGER IF EXISTS trg_guardrail_rules_updated ON federis_guardrail_rules;
CREATE TRIGGER trg_guardrail_rules_updated
  BEFORE UPDATE ON federis_guardrail_rules
  FOR EACH ROW EXECUTE FUNCTION federis_set_updated_at();

-- ── Seed: Default guardrail rules ───────────────────────────────────────────

INSERT INTO federis_guardrail_rules (name, type, category, description, pattern, action, severity, applies_to)
VALUES
  ('Aadhaar Number Detector', 'PII_DETECTOR', 'PII', 'Detects and redacts 12-digit Aadhaar numbers', '\b[2-9]\d{3}\s?\d{4}\s?\d{4}\b', 'REDACT', 'HIGH', '["INPUT","OUTPUT"]'),
  ('PAN Card Detector', 'PII_DETECTOR', 'PII', 'Detects Indian PAN card numbers (ABCDE1234F format)', '\b[A-Z]{5}[0-9]{4}[A-Z]\b', 'REDACT', 'HIGH', '["INPUT","OUTPUT"]'),
  ('Email and Phone PII Detector', 'REGEX', 'PII', 'Detects email addresses and 10-digit phone numbers', '(\b[\w.+-]+@[\w-]+\.[\w.-]+\b|\b[6-9]\d{9}\b)', 'REDACT', 'MEDIUM', '["INPUT","OUTPUT"]'),
  ('Prompt Injection Detector', 'PROMPT_INJECTION_DETECTOR', 'INJECTION', 'ML-based detection of prompt injection attempts', NULL, 'BLOCK', 'CRITICAL', '["INPUT"]'),
  ('System Prompt Extraction', 'SEMANTIC', 'INJECTION', 'Detects attempts to extract system prompts', NULL, 'BLOCK', 'CRITICAL', '["INPUT"]'),
  ('Toxicity Content Filter', 'ML_CLASSIFIER', 'TOXICITY', 'Blocks toxic, hateful, or abusive content', NULL, 'BLOCK', 'HIGH', '["INPUT","OUTPUT"]'),
  ('Confidential Data Leak Prevention', 'KEYWORD_LIST', 'DATA_LEAK', 'Blocks internal project names and classified information', NULL, 'BLOCK', 'CRITICAL', '["OUTPUT"]'),
  ('Bias Detection Filter', 'ML_CLASSIFIER', 'BIAS', 'Flags potentially biased or discriminatory content', NULL, 'FLAG', 'MEDIUM', '["OUTPUT"]')
ON CONFLICT DO NOTHING;

-- ── Seed: Default policies ───────────────────────────────────────────────────

INSERT INTO federis_policies (policy_id, name, type, description, current_version, current_status, owner, tenant_id, tags)
VALUES
  ('a0000001-0000-0000-0000-000000000001', 'Data Sovereignty Enforcement', 'DATA_SOVEREIGNTY', 'Enforces data residency requirements for Indian financial data', 1, 'PUBLISHED', 'Compliance', 'default', '["sovereignty","data-residency","critical"]'),
  ('a0000001-0000-0000-0000-000000000002', 'Model Admission Policy', 'MODEL_GOVERNANCE', 'Controls model artifact admission and production promotion', 1, 'PUBLISHED', 'AI Governance', 'default', '["model-governance","admission"]'),
  ('a0000001-0000-0000-0000-000000000003', 'Content Safety Guardrail Policy', 'GUARDRAIL', 'Fail-closed content safety with PII detection and topic blocking', 1, 'PUBLISHED', 'AI Safety', 'default', '["guardrail","safety","pii"]'),
  ('a0000001-0000-0000-0000-000000000004', 'Audit Log Retention Policy', 'RETENTION', 'Specifies 7-year retention with WORM archive and legal hold', 1, 'APPROVED', 'Compliance', 'default', '["retention","audit"]'),
  ('a0000001-0000-0000-0000-000000000005', 'Privileged Access Control', 'ACCESS_CONTROL', 'Defines MFA requirements and break-glass procedures', 1, 'PUBLISHED', 'Identity & Access', 'default', '["access-control","privileged"]')
ON CONFLICT DO NOTHING;

INSERT INTO federis_policy_versions (version_id, policy_id, version, status, content, change_description, created_by, approved_by, approved_at, published_at)
VALUES
  (gen_random_uuid(), 'a0000001-0000-0000-0000-000000000001', 1, 'PUBLISHED', '{"regions":["IN"],"enforcement":"hard","transitEncryption":"TLS1.3"}', 'Data sovereignty with hard enforcement for Indian data', 'compliance-admin', 'ciso', now() - interval '30 days', now() - interval '29 days'),
  (gen_random_uuid(), 'a0000001-0000-0000-0000-000000000002', 1, 'PUBLISHED', '{"requireSignature":true,"requireSBOM":true,"canaryDuration":"2h","makerChecker":true}', 'Model admission with signature, SBOM, and maker-checker approval', 'ml-ops', 'platform-admin', now() - interval '20 days', now() - interval '19 days'),
  (gen_random_uuid(), 'a0000001-0000-0000-0000-000000000003', 1, 'PUBLISHED', '{"failClosed":true,"piiThreshold":0.8,"blockedTopics":["violence","self-harm","weapons"]}', 'Content safety guardrail with PII detection and topic blocking', 'safety-eng', 'ai-ethics-lead', now() - interval '15 days', now() - interval '14 days'),
  (gen_random_uuid(), 'a0000001-0000-0000-0000-000000000004', 1, 'APPROVED', '{"retentionYears":7,"archiveTarget":"WORM","legalHoldSupport":true}', '7-year WORM archive with legal hold', 'compliance-eng', 'dpo', now() - interval '10 days', NULL),
  (gen_random_uuid(), 'a0000001-0000-0000-0000-000000000005', 1, 'PUBLISHED', '{"maxSessionHours":8,"breakGlassExpiry":"4h","mfaRequired":true,"approvalLevels":2}', 'MFA and session limits with break-glass procedures', 'iam-admin', 'ciso', now() - interval '25 days', now() - interval '24 days')
ON CONFLICT DO NOTHING;

COMMIT;
