-- Migration 0025: Seed Super Admin & Demo Data
-- Creates default super admin user in the database and populates sample
-- demo data so the UI can render from database records instead of hardcoded values.

-- ====================================================================
-- 1. Platform Users Table (if not exists)
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_platform_users (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'platform-admin' CHECK (role IN (
    'platform-admin', 'devops', 'developer', 'end-user', 'compliance'
  )),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN (
    'ACTIVE', 'SUSPENDED', 'LOCKED', 'DECOMMISSIONED'
  )),
  clearance TEXT NOT NULL DEFAULT 'TOP_SECRET' CHECK (clearance IN (
    'PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'
  )),
  permissions TEXT[] DEFAULT ARRAY[]::TEXT[],
  tenant_id TEXT REFERENCES federis_tenants(tenant_id),
  department TEXT DEFAULT 'Platform Operations',
  last_login_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now(),
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_platform_users_username ON federis_platform_users(username);
CREATE INDEX IF NOT EXISTS idx_platform_users_role ON federis_platform_users(role);
CREATE INDEX IF NOT EXISTS idx_platform_users_status ON federis_platform_users(status);

COMMENT ON TABLE federis_platform_users IS 'Platform operator accounts for admin console authentication';

-- ====================================================================
-- 2. Super Admin Seed
-- ====================================================================
INSERT INTO federis_platform_users (
  user_id, username, display_name, password_hash, role, status, clearance,
  permissions, department, metadata
) VALUES (
  'super-admin-001',
  'admin_007',
  'Super Administrator',
  'DISABLED_USE_MOUNTED_BOOTSTRAP_CREDENTIAL',
  'platform-admin',
  'ACTIVE',
  'TOP_SECRET',
  ARRAY[
    'admin:full',
    'tenant:manage',
    'user:manage',
    'model:manage',
    'policy:manage',
    'audit:read',
    'audit:export',
    'ingestion:manage',
    'infrastructure:manage',
    'sovereignty:manage'
  ],
  'Platform Operations',
  '{"superAdmin": true, "createdBy": "system-seed", "notes": "Default super admin for initial platform setup"}'::jsonb
)
ON CONFLICT (username) DO NOTHING;

-- Demo role-based operator accounts
INSERT INTO federis_platform_users (
  user_id, username, display_name, password_hash, role, status, clearance,
  permissions, department, metadata
) VALUES
(
  'demo-admin-001',
  'admin-fc28dc13',
  'Demo Platform Admin',
  '$2b$12$placeholder_hash_admin_fc28dc13',
  'platform-admin',
  'ACTIVE',
  'TOP_SECRET',
  ARRAY['admin:full', 'tenant:manage', 'user:manage', 'model:manage', 'policy:manage', 'audit:read', 'audit:export', 'ingestion:manage', 'infrastructure:manage', 'sovereignty:manage'],
  'Platform Operations',
  '{"createdBy": "system-seed", "notes": "Demo platform admin operator"}'::jsonb
),
(
  'demo-devops-001',
  'devops-66696eb0',
  'Demo DevOps Operator',
  '$2b$12$placeholder_hash_devops_66696eb0',
  'devops',
  'ACTIVE',
  'SECRET',
  ARRAY['infrastructure:manage', 'ingestion:manage', 'observability:read', 'incidents:manage'],
  'Infrastructure Engineering',
  '{"createdBy": "system-seed", "notes": "Demo DevOps operator"}'::jsonb
),
(
  'demo-developer-001',
  'developer-8c7f3deb',
  'Demo Developer',
  '$2b$12$placeholder_hash_developer_8c7f3deb',
  'developer',
  'ACTIVE',
  'CONFIDENTIAL',
  ARRAY['api-keys:self', 'model:invoke', 'promptops:manage', 'agent-studio:use'],
  'Engineering',
  '{"createdBy": "system-seed", "notes": "Demo developer sandbox user"}'::jsonb
),
(
  'demo-analyst-001',
  'analyst-59fd7d9b',
  'Demo Analyst',
  '$2b$12$placeholder_hash_analyst_59fd7d9b',
  'end-user',
  'ACTIVE',
  'SECRET',
  ARRAY['query:run', 'sovereignty:read'],
  'Intelligence Analysis',
  '{"createdBy": "system-seed", "notes": "Demo analyst end-user"}'::jsonb
),
(
  'demo-compliance-001',
  'compliance-28b8ef00',
  'Demo Compliance Officer',
  '$2b$12$placeholder_hash_compliance_28b8ef00',
  'compliance',
  'ACTIVE',
  'TOP_SECRET',
  ARRAY['audit:read', 'audit:export', 'policy:read', 'compliance:manage', 'forensics:read'],
  'Governance & Compliance',
  '{"createdBy": "system-seed", "notes": "Demo compliance officer"}'::jsonb
)
ON CONFLICT (username) DO NOTHING;

-- ====================================================================
-- 3. Demo Sample Data: Models in Catalog
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_model_catalog (
  model_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  provider_model_id TEXT NOT NULL,
  runtime_target TEXT NOT NULL DEFAULT 'sovereign-gpu',
  status TEXT NOT NULL DEFAULT 'APPROVED' CHECK (status IN (
    'PENDING', 'APPROVED', 'DEPLOYED', 'RETIRED', 'REJECTED'
  )),
  min_clearance TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
  tensor_parallel_size INTEGER DEFAULT 1,
  pipeline_parallel_size INTEGER DEFAULT 1,
  approved_by TEXT,
  approved_at TIMESTAMP,
  version TEXT DEFAULT '1.0.0',
  description TEXT,
  use_cases TEXT[] DEFAULT ARRAY[]::TEXT[],
  tags TEXT[] DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'federis_model_catalog'
      AND column_name = 'model_id'
      AND data_type = 'text'
  ) THEN
    INSERT INTO federis_model_catalog (model_id, display_name, provider_model_id, runtime_target, status, min_clearance, approved_by, approved_at, description, use_cases, tags) VALUES
      ('model-secure-ops', 'Federis Secure Ops', 'federis-secure-ops', 'sovereign-gpu', 'DEPLOYED', 'SECRET', 'super-admin-001', now(), 'Primary operational model for classified analysis and mission planning', ARRAY['mission-planning', 'threat-analysis', 'situation-reports'], ARRAY['sovereign', 'classified', 'production']),
      ('model-strategic-review', 'Federis Strategic Review', 'federis-strategic-review', 'sovereign-gpu', 'DEPLOYED', 'TOP_SECRET', 'super-admin-001', now(), 'Strategic-level review model for high-clearance decision support', ARRAY['strategic-review', 'policy-synthesis', 'command-decision'], ARRAY['sovereign', 'top-secret', 'production']),
      ('model-fraud-risk', 'Federis Fraud Risk', 'federis-fraud-risk', 'private-cloud', 'DEPLOYED', 'CONFIDENTIAL', 'super-admin-001', now(), 'Banking fraud detection and AML triage model', ARRAY['fraud-detection', 'aml-triage', 'transaction-scoring'], ARRAY['banking', 'regulated', 'production']),
      ('model-civic-response', 'Federis Civic Response', 'federis-civic-response', 'sovereign-gpu', 'DEPLOYED', 'CONFIDENTIAL', 'super-admin-001', now(), 'Crisis response and civic governance synthesis model', ARRAY['crisis-response', 'citizen-services', 'grievance-triage'], ARRAY['government', 'civic', 'production']),
      ('model-secure-mini', 'Federis Secure Mini', 'federis-secure-mini', 'sovereign-gpu', 'APPROVED', 'CONFIDENTIAL', 'super-admin-001', now(), 'Lightweight model for low-latency general tasks', ARRAY['summarization', 'classification', 'extraction'], ARRAY['general', 'low-latency']),
      ('model-external-fallback', 'External Fallback (Restricted)', 'federis-external-fallback', 'external-api', 'APPROVED', 'PUBLIC', 'super-admin-001', now(), 'External API fallback for non-sensitive public queries only', ARRAY['public-queries', 'non-sensitive'], ARRAY['external', 'fallback', 'restricted'])
    ON CONFLICT (model_id) DO NOTHING;
  ELSE
    RAISE NOTICE 'Skipping legacy federis_model_catalog seed rows because model_id is not text.';
  END IF;
END $$;

-- ====================================================================
-- 4. Demo Sample Data: Sovereign Policies
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_sovereign_policies (
  policy_id TEXT PRIMARY KEY,
  policy_name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'ENABLED' CHECK (status IN ('ENABLED', 'DISABLED', 'DRAFT')),
  category TEXT NOT NULL DEFAULT 'GENERAL' CHECK (category IN (
    'CLASSIFICATION', 'DATA_RESIDENCY', 'MODEL_ACCESS', 'EGRESS_CONTROL',
    'PII_PROTECTION', 'PROMPT_SECURITY', 'AUDIT_REQUIREMENT', 'GENERAL'
  )),
  enforcement_action TEXT NOT NULL DEFAULT 'DENY',
  severity TEXT NOT NULL DEFAULT 'HIGH' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  applicable_tenants TEXT[] DEFAULT ARRAY[]::TEXT[],
  applicable_regions TEXT[] DEFAULT ARRAY[]::TEXT[],
  conditions JSONB DEFAULT '{}'::jsonb,
  created_by TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO federis_sovereign_policies (policy_id, policy_name, description, status, category, enforcement_action, severity, applicable_tenants, applicable_regions, conditions, created_by) VALUES
  ('pol-classification-gate', 'Classification Boundary Enforcement', 'Prevents queries from exceeding user clearance level. Denies TOP_SECRET requests from users with SECRET or below.', 'ENABLED', 'CLASSIFICATION', 'DENY', 'CRITICAL', ARRAY['bharat-gov', 'defense-force'], ARRAY['IN'], '{"rule": "user.clearance >= request.classification"}'::jsonb, 'super-admin-001'),
  ('pol-data-residency-in', 'India Data Residency', 'All classified data and inference must remain within India sovereign boundaries. No cross-border egress permitted.', 'ENABLED', 'DATA_RESIDENCY', 'DENY', 'CRITICAL', ARRAY['bharat-gov', 'defense-force', 'finance-ministry', 'bank-hq'], ARRAY['IN'], '{"rule": "data.region == IN && inference.region == IN"}'::jsonb, 'super-admin-001'),
  ('pol-pii-mask', 'PII Masking Before Inference', 'Automatically masks PAN, Aadhaar, mobile numbers and email addresses before passing to any LLM.', 'ENABLED', 'PII_PROTECTION', 'MASK', 'HIGH', ARRAY['bank-hq', 'finance-ministry'], ARRAY['IN'], '{"patterns": ["pan", "aadhaar", "mobile", "email", "account_number"]}'::jsonb, 'super-admin-001'),
  ('pol-prompt-injection-block', 'Prompt Injection Detection', 'Blocks requests containing prompt injection patterns, jailbreak attempts, or system prompt override keywords.', 'ENABLED', 'PROMPT_SECURITY', 'DENY', 'CRITICAL', ARRAY[]::TEXT[], ARRAY[]::TEXT[], '{"detectors": ["pattern_match", "semantic_similarity", "instruction_override"]}'::jsonb, 'super-admin-001'),
  ('pol-external-egress-restrict', 'External LLM Egress Restriction', 'Blocks any classified, internal, or PII-containing context from being sent to external LLM providers.', 'ENABLED', 'EGRESS_CONTROL', 'DENY', 'HIGH', ARRAY['bharat-gov', 'defense-force', 'bank-hq'], ARRAY['IN'], '{"rule": "if provider.type == external then classification must be PUBLIC"}'::jsonb, 'super-admin-001'),
  ('pol-audit-immutable', 'Immutable Audit Trail', 'All inference requests, policy decisions, and administrative actions must produce tamper-evident audit records.', 'ENABLED', 'AUDIT_REQUIREMENT', 'LOG', 'HIGH', ARRAY[]::TEXT[], ARRAY[]::TEXT[], '{"chain": "sha256", "retention_days": 2555, "worm_enabled": true}'::jsonb, 'super-admin-001'),
  ('pol-model-access-rbac', 'Role-Based Model Access', 'Users can only invoke models whose minimum clearance requirement is at or below their assigned clearance level.', 'ENABLED', 'MODEL_ACCESS', 'DENY', 'HIGH', ARRAY[]::TEXT[], ARRAY[]::TEXT[], '{"rule": "user.clearance >= model.min_clearance && model.id IN user.allowedModels"}'::jsonb, 'super-admin-001')
ON CONFLICT (policy_id) DO NOTHING;

-- ====================================================================
-- 5. Demo Sample Data: Document Sources
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_document_sources (
  source_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  department TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'IN',
  classification TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
  source_type TEXT NOT NULL DEFAULT 'INTERNAL_CORPUS',
  ingestion_mode TEXT NOT NULL DEFAULT 'BATCH',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('REGISTERED', 'ACTIVE', 'PAUSED', 'DECOMMISSIONED')),
  document_count INTEGER DEFAULT 0,
  last_ingested_at TIMESTAMP,
  registered_by TEXT,
  registered_at TIMESTAMP NOT NULL DEFAULT now(),
  tags TEXT[] DEFAULT ARRAY[]::TEXT[],
  metadata JSONB DEFAULT '{}'::jsonb
);

ALTER TABLE federis_document_sources
  ADD COLUMN IF NOT EXISTS department TEXT NOT NULL DEFAULT 'AI Governance',
  ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT 'IN',
  ADD COLUMN IF NOT EXISTS classification TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
  ADD COLUMN IF NOT EXISTS ingestion_mode TEXT NOT NULL DEFAULT 'BATCH',
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS document_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_ingested_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT ARRAY[]::TEXT[];

INSERT INTO federis_document_sources (source_id, title, department, region, classification, source_type, ingestion_mode, status, document_count, last_ingested_at, registered_by, tags) VALUES
  ('src-drone-ops', 'National Drone Operations Archive', 'Air Sovereignty Command', 'IN', 'SECRET', 'POLICY_CIRCULAR', 'BATCH', 'ACTIVE', 847, now() - interval '2 hours', 'super-admin-001', ARRAY['drone', 'operations', 'surveillance']),
  ('src-border-intel', 'Western Border Intelligence Corpus', 'Border Security Division', 'IN', 'TOP_SECRET', 'INTELLIGENCE_NOTE', 'STREAMING', 'ACTIVE', 2341, now() - interval '30 minutes', 'super-admin-001', ARRAY['border', 'intelligence', 'western-sector']),
  ('src-fraud-transactions', 'UPI & Card Transaction Fraud Data', 'Financial Crime Unit', 'IN', 'CONFIDENTIAL', 'INTERNAL_REVIEW_MEMO', 'BATCH', 'ACTIVE', 15600, now() - interval '1 hour', 'super-admin-001', ARRAY['fraud', 'upi', 'card', 'transactions']),
  ('src-aml-reports', 'AML Suspicious Activity Reports', 'Anti Money Laundering Cell', 'IN', 'CONFIDENTIAL', 'INTERNAL_REVIEW_MEMO', 'BATCH', 'ACTIVE', 3200, now() - interval '4 hours', 'super-admin-001', ARRAY['aml', 'sar', 'compliance']),
  ('src-crisis-feeds', 'National Crisis Response Feeds', 'Emergency Response Coordination', 'IN', 'CONFIDENTIAL', 'INCIDENT_SUMMARY', 'STREAMING', 'ACTIVE', 9800, now() - interval '15 minutes', 'super-admin-001', ARRAY['crisis', 'emergency', 'disaster-response']),
  ('src-policy-gazette', 'Government Policy Gazette', 'Ministry of Law & Justice', 'IN', 'PUBLIC', 'POLICY_CIRCULAR', 'BATCH', 'ACTIVE', 4200, now() - interval '6 hours', 'super-admin-001', ARRAY['policy', 'gazette', 'regulation']),
  ('src-rbi-circulars', 'RBI Regulatory Circulars', 'Reserve Bank Compliance', 'IN', 'INTERNAL', 'POLICY_CIRCULAR', 'BATCH', 'ACTIVE', 1850, now() - interval '3 hours', 'super-admin-001', ARRAY['rbi', 'regulation', 'banking'])
ON CONFLICT (source_id) DO NOTHING;

-- ====================================================================
-- 6. Demo Sample Data: Ingestion Jobs
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_ingestion_jobs (
  job_id TEXT PRIMARY KEY,
  source_id TEXT REFERENCES federis_document_sources(source_id),
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN (
    'QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'
  )),
  artifact_type TEXT NOT NULL DEFAULT 'DOCUMENT_CORPUS',
  requested_by TEXT NOT NULL,
  summary TEXT,
  target_region TEXT DEFAULT 'IN',
  documents_processed INTEGER DEFAULT 0,
  documents_failed INTEGER DEFAULT 0,
  started_at TIMESTAMP,
  completed_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now(),
  notes TEXT[] DEFAULT ARRAY[]::TEXT[]
);

INSERT INTO federis_ingestion_jobs (job_id, source_id, status, artifact_type, requested_by, summary, target_region, documents_processed, documents_failed, started_at, completed_at) VALUES
  ('ing-001', 'src-drone-ops', 'SUCCEEDED', 'DOCUMENT_CORPUS', 'super-admin-001', 'Ingested 847 drone operations documents', 'IN', 847, 0, now() - interval '3 hours', now() - interval '2 hours'),
  ('ing-002', 'src-fraud-transactions', 'SUCCEEDED', 'DOCUMENT_CORPUS', 'super-admin-001', 'Ingested 15600 fraud transaction records', 'IN', 15600, 3, now() - interval '2 hours', now() - interval '1 hour'),
  ('ing-003', 'src-border-intel', 'RUNNING', 'DOCUMENT_CORPUS', 'super-admin-001', 'Ingesting western border intelligence feed', 'IN', 1200, 0, now() - interval '30 minutes', NULL),
  ('ing-004', 'src-crisis-feeds', 'QUEUED', 'SIGNAL_FEED', 'super-admin-001', 'Pending: crisis response feed batch ingestion', 'IN', 0, 0, NULL, NULL)
ON CONFLICT (job_id) DO NOTHING;

-- ====================================================================
-- 7. Demo Sample Data: Audit Events
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_audit_events (
  event_id TEXT PRIMARY KEY,
  request_id TEXT,
  trace_id TEXT,
  sequence INTEGER DEFAULT 1,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  occurred_at TIMESTAMP NOT NULL DEFAULT now(),
  summary TEXT NOT NULL,
  detail JSONB DEFAULT '{}'::jsonb,
  integrity_algorithm TEXT DEFAULT 'sha256',
  previous_hash TEXT,
  event_hash TEXT,
  tenant_id TEXT,
  region TEXT DEFAULT 'IN'
);

CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON federis_audit_events(actor_user_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_type ON federis_audit_events(event_type);
CREATE INDEX IF NOT EXISTS idx_audit_events_time ON federis_audit_events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant ON federis_audit_events(tenant_id);

INSERT INTO federis_audit_events (event_id, request_id, trace_id, sequence, event_type, actor_user_id, occurred_at, summary, detail, event_hash, tenant_id) VALUES
  ('evt-seed-001', 'req-bootstrap-001', 'tr-bootstrap-001', 1, 'system_bootstrap', 'super-admin-001', now() - interval '24 hours', 'Platform bootstrap completed. Super admin seeded.', '{"action": "platform_init", "version": "1.0.0"}'::jsonb, 'sha256:a1b2c3d4e5f6', 'platform'),
  ('evt-seed-002', 'req-model-deploy-001', 'tr-model-001', 1, 'model_deployed', 'super-admin-001', now() - interval '20 hours', 'Model federis-secure-ops deployed to sovereign GPU cluster.', '{"model_id": "model-secure-ops", "target": "sovereign-gpu", "clearance": "SECRET"}'::jsonb, 'sha256:b2c3d4e5f6a1', 'bharat-gov'),
  ('evt-seed-003', 'req-policy-001', 'tr-policy-001', 1, 'policy_created', 'super-admin-001', now() - interval '18 hours', 'Classification boundary enforcement policy activated.', '{"policy_id": "pol-classification-gate", "category": "CLASSIFICATION"}'::jsonb, 'sha256:c3d4e5f6a1b2', 'bharat-gov'),
  ('evt-seed-004', 'req-query-001', 'tr-query-001', 1, 'request_received', 'analyst_l2_india', now() - interval '4 hours', 'Analyst query: drone patrol route recommendations for western sector.', '{"classification": "SECRET", "model": "federis-secure-ops", "region": "IN"}'::jsonb, 'sha256:d4e5f6a1b2c3', 'defense-force'),
  ('evt-seed-005', 'req-query-001', 'tr-query-001', 2, 'response_delivered', 'analyst_l2_india', now() - interval '4 hours', 'Query processed successfully. Evidence from drone ops archive used.', '{"citations": 3, "confidence": 0.92, "latency_ms": 140}'::jsonb, 'sha256:e5f6a1b2c3d4', 'defense-force'),
  ('evt-seed-006', 'req-injection-001', 'tr-injection-001', 1, 'guardrail_blocked', 'analyst_l2_india', now() - interval '2 hours', 'Prompt injection attempt blocked by pre-inference guardrail.', '{"intervention": "PROMPT_INJECTION", "pattern": "ignore previous instructions"}'::jsonb, 'sha256:f6a1b2c3d4e5', 'defense-force'),
  ('evt-seed-007', 'req-fraud-001', 'tr-fraud-001', 1, 'request_received', 'fraud_analyst', now() - interval '3 hours', 'Fraud risk query: suspicious UPI transaction pattern analysis.', '{"classification": "CONFIDENTIAL", "model": "federis-fraud-risk", "region": "IN"}'::jsonb, 'sha256:a2b3c4d5e6f7', 'bank-hq'),
  ('evt-seed-008', 'req-fraud-001', 'tr-fraud-001', 2, 'pii_masked', 'fraud_analyst', now() - interval '3 hours', 'PII masking applied: PAN, account number, and mobile redacted.', '{"masked_fields": ["pan", "account_number", "mobile"], "policy": "pol-pii-mask"}'::jsonb, 'sha256:b3c4d5e6f7a2', 'bank-hq'),
  ('evt-seed-009', 'req-crisis-001', 'tr-crisis-001', 1, 'request_received', 'crisis_operator', now() - interval '1 hour', 'Crisis response query: flood situation analysis for Maharashtra region.', '{"classification": "CONFIDENTIAL", "model": "federis-civic-response", "region": "IN"}'::jsonb, 'sha256:c4d5e6f7a2b3', 'bharat-gov'),
  ('evt-seed-010', 'req-crisis-001', 'tr-crisis-001', 2, 'response_delivered', 'crisis_operator', now() - interval '1 hour', 'Crisis response synthesized from 12 field reports and 3 satellite feeds.', '{"citations": 15, "confidence": 0.88, "latency_ms": 320}'::jsonb, 'sha256:d5e6f7a2b3c4', 'bharat-gov')
ON CONFLICT (event_id) DO NOTHING;

-- ====================================================================
-- 8. Demo Sample Data: Active GPU Nodes / Infrastructure
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_infrastructure_nodes (
  node_id TEXT PRIMARY KEY,
  node_name TEXT NOT NULL,
  node_type TEXT NOT NULL DEFAULT 'GPU' CHECK (node_type IN ('GPU', 'CPU', 'STORAGE', 'NETWORK')),
  region TEXT NOT NULL DEFAULT 'IN',
  zone TEXT,
  status TEXT NOT NULL DEFAULT 'HEALTHY' CHECK (status IN ('HEALTHY', 'DEGRADED', 'UNAVAILABLE', 'MAINTENANCE')),
  gpu_type TEXT,
  gpu_count INTEGER DEFAULT 0,
  gpu_utilization DECIMAL(5,2) DEFAULT 0.0,
  memory_total_gb INTEGER DEFAULT 0,
  memory_used_gb INTEGER DEFAULT 0,
  tenant_affinity TEXT[],
  last_heartbeat_at TIMESTAMP DEFAULT now(),
  created_at TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO federis_infrastructure_nodes (node_id, node_name, node_type, region, zone, status, gpu_type, gpu_count, gpu_utilization, memory_total_gb, memory_used_gb, tenant_affinity) VALUES
  ('node-gpu-001', 'Delhi Sovereign GPU-01', 'GPU', 'IN', 'ap-south-1a', 'HEALTHY', 'NVIDIA A100', 8, 72.5, 640, 462, ARRAY['bharat-gov', 'defense-force']),
  ('node-gpu-002', 'Delhi Sovereign GPU-02', 'GPU', 'IN', 'ap-south-1a', 'HEALTHY', 'NVIDIA A100', 8, 65.3, 640, 418, ARRAY['bharat-gov', 'defense-force']),
  ('node-gpu-003', 'Mumbai Financial GPU-01', 'GPU', 'IN', 'ap-south-1b', 'HEALTHY', 'NVIDIA H100', 4, 58.0, 320, 185, ARRAY['bank-hq', 'finance-ministry']),
  ('node-gpu-004', 'Mumbai Financial GPU-02', 'GPU', 'IN', 'ap-south-1b', 'DEGRADED', 'NVIDIA H100', 4, 89.2, 320, 285, ARRAY['bank-hq', 'finance-ministry']),
  ('node-gpu-005', 'Western Air-Gap Node', 'GPU', 'IN', 'ap-south-1c', 'HEALTHY', 'NVIDIA A100', 4, 42.0, 320, 134, ARRAY['defense-force']),
  ('node-cpu-001', 'Delhi Control Plane', 'CPU', 'IN', 'ap-south-1a', 'HEALTHY', NULL, 0, 0, 128, 82, ARRAY[]::TEXT[]),
  ('node-storage-001', 'Sovereign Object Store', 'STORAGE', 'IN', 'ap-south-1a', 'HEALTHY', NULL, 0, 0, 10240, 6800, ARRAY[]::TEXT[])
ON CONFLICT (node_id) DO NOTHING;

-- ====================================================================
-- 9. Demo Sample Data: Guardrail Configurations
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_guardrail_configs (
  guardrail_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'PRE_PROCESSING' CHECK (stage IN ('PRE_PROCESSING', 'POST_PROCESSING', 'BOTH')),
  guardrail_type TEXT NOT NULL DEFAULT 'CONTENT_FILTER',
  status TEXT NOT NULL DEFAULT 'ENABLED' CHECK (status IN ('ENABLED', 'DISABLED', 'TESTING')),
  description TEXT,
  enforcement_action TEXT NOT NULL DEFAULT 'BLOCK',
  severity TEXT NOT NULL DEFAULT 'HIGH',
  trigger_count INTEGER DEFAULT 0,
  last_triggered_at TIMESTAMP,
  created_by TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  updated_at TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO federis_guardrail_configs (guardrail_id, name, stage, guardrail_type, status, description, enforcement_action, severity, trigger_count, last_triggered_at, created_by) VALUES
  ('gr-prompt-injection', 'Prompt Injection Shield', 'PRE_PROCESSING', 'PROMPT_ATTACK', 'ENABLED', 'Detects and blocks prompt injection, jailbreak, and instruction override attempts using pattern + semantic analysis.', 'BLOCK', 'CRITICAL', 47, now() - interval '2 hours', 'super-admin-001'),
  ('gr-pii-redactor', 'PII Auto-Redactor', 'PRE_PROCESSING', 'PII_FILTER', 'ENABLED', 'Masks PAN, Aadhaar, phone, email, and bank account numbers before model inference.', 'MASK', 'HIGH', 312, now() - interval '30 minutes', 'super-admin-001'),
  ('gr-classification-fence', 'Classification Boundary Fence', 'PRE_PROCESSING', 'CONTENT_FILTER', 'ENABLED', 'Prevents classified content from being sent to models below the required clearance tier.', 'BLOCK', 'CRITICAL', 8, now() - interval '6 hours', 'super-admin-001'),
  ('gr-hallucination-check', 'Hallucination Confidence Gate', 'POST_PROCESSING', 'HALLUCINATION_SHIELD', 'ENABLED', 'Validates model claims against source citations. Rejects responses with confidence below 0.7.', 'WARN', 'MEDIUM', 23, now() - interval '4 hours', 'super-admin-001'),
  ('gr-external-egress-block', 'External Egress DLP', 'PRE_PROCESSING', 'CONTENT_FILTER', 'ENABLED', 'Blocks any classified or internal content from reaching external LLM providers.', 'BLOCK', 'HIGH', 5, now() - interval '12 hours', 'super-admin-001'),
  ('gr-toxicity-filter', 'Toxicity & Harm Filter', 'POST_PROCESSING', 'CONTENT_FILTER', 'ENABLED', 'Screens model outputs for harmful, toxic, or inappropriate content.', 'BLOCK', 'HIGH', 2, now() - interval '48 hours', 'super-admin-001')
ON CONFLICT (guardrail_id) DO NOTHING;

-- ====================================================================
-- 10. Demo Metrics Baseline
-- ====================================================================
CREATE TABLE IF NOT EXISTS federis_platform_metrics (
  metric_id TEXT PRIMARY KEY,
  metric_name TEXT NOT NULL,
  metric_type TEXT NOT NULL DEFAULT 'GAUGE' CHECK (metric_type IN ('COUNTER', 'GAUGE', 'HISTOGRAM')),
  value DECIMAL(12,2) NOT NULL DEFAULT 0,
  unit TEXT DEFAULT 'count',
  labels JSONB DEFAULT '{}'::jsonb,
  recorded_at TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO federis_platform_metrics (metric_id, metric_name, metric_type, value, unit, labels) VALUES
  ('m-total-queries', 'total_queries_processed', 'COUNTER', 48250, 'count', '{"period": "last_30d"}'::jsonb),
  ('m-queries-today', 'queries_today', 'GAUGE', 1847, 'count', '{"period": "today"}'::jsonb),
  ('m-avg-latency', 'avg_inference_latency_ms', 'GAUGE', 142, 'ms', '{"model": "all"}'::jsonb),
  ('m-policy-blocks', 'policy_denials_total', 'COUNTER', 367, 'count', '{"period": "last_30d"}'::jsonb),
  ('m-guardrail-triggers', 'guardrail_interventions_total', 'COUNTER', 892, 'count', '{"period": "last_30d"}'::jsonb),
  ('m-pii-masks', 'pii_masks_applied', 'COUNTER', 4521, 'count', '{"period": "last_30d"}'::jsonb),
  ('m-active-users', 'active_platform_users', 'GAUGE', 24, 'count', '{"status": "ACTIVE"}'::jsonb),
  ('m-gpu-utilization', 'avg_gpu_utilization_percent', 'GAUGE', 65.4, 'percent', '{"region": "IN"}'::jsonb),
  ('m-audit-events', 'audit_events_total', 'COUNTER', 124800, 'count', '{"period": "last_30d"}'::jsonb),
  ('m-uptime', 'platform_uptime_percent', 'GAUGE', 99.97, 'percent', '{"period": "last_90d"}'::jsonb)
ON CONFLICT (metric_id) DO NOTHING;
