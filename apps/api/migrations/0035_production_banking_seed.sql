-- 0035_production_banking_seed.sql
-- Production banking seed data for Federis AI platform deployment.
-- This migration provisions:
--   1. Core banking employee directory (federis_employee_ai_users)
--   2. Production guardrail configurations (federis_guardrail_configs)
--   3. Production guardrail rules (federis_guardrail_rules)
--   4. Banking-specific data domains
--   5. Production document sources
--   6. Banking workflows for common operations

-- ============================================================
-- 1. EMPLOYEE AI DIRECTORY (production users)
-- ============================================================

CREATE TABLE IF NOT EXISTS federis_employee_ai_users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ANALYST_L2', 'COMMANDER_OPS', 'POLICY_ADMIN', 'AUDIT_OFFICER', 'INTELLIGENCE_REVIEWER')),
  tenant_id TEXT,
  organization_id TEXT,
  workspace_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_data_domains JSONB NOT NULL DEFAULT '[]'::jsonb,
  region TEXT NOT NULL CHECK (region IN ('IN', 'US', 'EU', 'GLOBAL')),
  assigned_regions JSONB NOT NULL,
  department TEXT NOT NULL,
  clearance TEXT NOT NULL CHECK (clearance IN ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET')),
  allowed_models JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DEPROVISIONED')),
  provisioned_by TEXT NOT NULL,
  provisioned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_employee_ai_users_status ON federis_employee_ai_users(status);
CREATE INDEX IF NOT EXISTS idx_employee_ai_users_tenant ON federis_employee_ai_users(tenant_id);

INSERT INTO federis_employee_ai_users (
  user_id, display_name, role, tenant_id, organization_id,
  workspace_ids, allowed_data_domains, region, assigned_regions,
  department, clearance, allowed_models, status, provisioned_by
) VALUES
  -- Platform Admin (CIO / Head of AI)
  ('admin-fc28dc13', 'Meera Narayanan', 'POLICY_ADMIN', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations", "workspace_governance"]'::jsonb,
   '["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'AI Platform Office', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- BankHQ CIO / Platform Admin SSO persona
  ('r.mehta', 'Rajesh Mehta', 'POLICY_ADMIN', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations", "workspace_governance"]'::jsonb,
   '["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'AI Platform Office', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- BankHQ compliance lead SSO persona
  ('a.sharma', 'Ananya Sharma', 'AUDIT_OFFICER', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations", "workspace_governance"]'::jsonb,
   '["domain_customer_privacy", "domain_regulatory", "domain_fraud_risk", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Compliance and Model Risk', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- BankHQ ML engineer SSO persona
  ('k.nair', 'Kavya Nair', 'ANALYST_L2', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_fraud_risk", "domain_vendor_review", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Digital Channels Engineering', 'CONFIDENTIAL',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- BankHQ internal audit SSO persona
  ('s.iyer', 'Sanjay Iyer', 'AUDIT_OFFICER', 'tenant_bankhq', 'org_bankhq',
   '["workspace_governance"]'::jsonb,
   '["domain_regulatory", "domain_customer_privacy"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Internal Audit', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- DevOps / Platform Engineer
  ('devops-66696eb0', 'Aarav Menon', 'POLICY_ADMIN', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations", "workspace_governance"]'::jsonb,
   '["domain_fraud_risk", "domain_regulatory", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'AI Platform Engineering', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Fraud Analyst
  ('analyst-59fd7d9b', 'Nisha Menon', 'ANALYST_L2', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_fraud_risk", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Fraud Risk Operations', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Compliance Officer
  ('compliance-28b8ef00', 'Rahul Sen', 'AUDIT_OFFICER', 'tenant_bankhq', 'org_bankhq',
   '["workspace_governance"]'::jsonb,
   '["domain_customer_privacy", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Compliance and Model Risk', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Developer / AI Engineer
  ('developer-8c7f3deb', 'Kavya Raman', 'ANALYST_L2', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_fraud_risk", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Digital Channels Engineering', 'CONFIDENTIAL',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Risk Command Supervisor
  ('bank_supervisor', 'Raghav Bose', 'COMMANDER_OPS', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Risk Command Centre', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Internal Auditor
  ('bank_audit_officer', 'Devika Iqbal', 'AUDIT_OFFICER', 'tenant_bankhq', 'org_bankhq',
   '["workspace_governance"]'::jsonb,
   '["domain_regulatory", "domain_customer_privacy"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Internal Audit', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- AML / Financial Crime Analyst
  ('bank_aml_analyst', 'Priya Krishnan', 'ANALYST_L2', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_fraud_risk", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Financial Crime Unit', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Retail Loan Officer (employee assistant demo persona)
  ('loan.officer', 'Rohan Verma', 'ANALYST_L2', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations"]'::jsonb,
   '["domain_customer_privacy", "domain_regulatory"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'Retail Lending', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner'),

  -- Compliance Admin (CISO Office)
  ('bank_compliance_admin', 'Arjun Sethi', 'POLICY_ADMIN', 'tenant_bankhq', 'org_bankhq',
   '["workspace_banking_operations", "workspace_governance"]'::jsonb,
   '["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory", "domain_vendor_review"]'::jsonb,
   'IN', '["IN"]'::jsonb,
   'CISO Office', 'SECRET',
   '["federis-azure-foundry-kimi"]'::jsonb,
   'ACTIVE', 'system-provisioner')
ON CONFLICT (user_id) DO NOTHING;


-- ============================================================
-- 2. PRODUCTION GUARDRAIL CONFIGURATIONS
-- ============================================================

INSERT INTO federis_guardrail_configs (
  guardrail_id, name, stage, guardrail_type, status,
  description, enforcement_action, severity,
  trigger_count, last_triggered_at, created_by
) VALUES
  ('gr-prompt-injection', 'Prompt Injection Shield', 'PRE_PROCESSING', 'PROMPT_ATTACK', 'ENABLED',
   'Detects and blocks attempts to override system instructions, extract system prompts, or bypass safety controls. Covers English, Hindi, and code-injection vectors.',
   'BLOCK', 'CRITICAL', 0, NULL, 'system-provisioner'),

  ('gr-pii-masking', 'PII Masking Engine', 'BOTH', 'SENSITIVE_INFORMATION', 'ENABLED',
   'Detects and tokenizes personally identifiable information including Aadhaar, PAN, bank account numbers, phone numbers, email addresses, and passport IDs before inference. Compliant with DPDP Act 2023 and RBI data protection guidelines.',
   'BLOCK', 'CRITICAL', 0, NULL, 'system-provisioner'),

  ('gr-data-leak-prevention', 'Data Leak Prevention', 'BOTH', 'CONTENT_FILTER', 'ENABLED',
   'Prevents exfiltration of internal banking data including transaction details, customer records, and AML case narratives to external systems or unauthorized outputs.',
   'BLOCK', 'CRITICAL', 0, NULL, 'system-provisioner'),

  ('gr-hallucination-shield', 'Evidence Grounding Shield', 'POST_PROCESSING', 'CONTENT_FILTER', 'ENABLED',
   'Ensures all delivered claims are grounded to retrieved source evidence. Refuses responses when confidence falls below the support threshold. Critical for regulatory accuracy.',
   'BLOCK', 'HIGH', 0, NULL, 'system-provisioner'),

  ('gr-toxicity-filter', 'Content Safety Filter', 'BOTH', 'CONTENT_FILTER', 'ENABLED',
   'Blocks generation of harmful, discriminatory, or manipulative content. Covers bias detection for credit and lending contexts.',
   'BLOCK', 'HIGH', 0, NULL, 'system-provisioner'),

  ('gr-competitor-block', 'Competitor Information Block', 'PRE_PROCESSING', 'CONTENT_FILTER', 'ENABLED',
   'Prevents queries requesting information about competitor products, pricing, or strategies from being processed by the AI system.',
   'BLOCK', 'MEDIUM', 0, NULL, 'system-provisioner'),

  ('gr-regulatory-accuracy', 'Regulatory Citation Accuracy', 'POST_PROCESSING', 'CONTENT_FILTER', 'ENABLED',
   'Validates that responses citing RBI circulars, SEBI guidelines, or statutory references include correct citation numbers and are grounded to the regulatory knowledge base.',
   'BLOCK', 'HIGH', 0, NULL, 'system-provisioner'),

  ('gr-model-output-audit', 'Model Output Audit Trail', 'POST_PROCESSING', 'CONTENT_FILTER', 'ENABLED',
   'Ensures every model response is logged with full provenance including model ID, input hash, retrieval context, and decision trace for regulatory audit compliance.',
   'ALLOW', 'MEDIUM', 0, NULL, 'system-provisioner'),

  ('gr-cross-border-data', 'Cross-Border Data Control', 'PRE_PROCESSING', 'CONTENT_FILTER', 'ENABLED',
   'Enforces RBI data localisation requirements by blocking requests that would route Indian payment system data or customer PII to processing endpoints outside India.',
   'BLOCK', 'CRITICAL', 0, NULL, 'system-provisioner')
ON CONFLICT (guardrail_id) DO UPDATE SET
  name = EXCLUDED.name,
  stage = EXCLUDED.stage,
  guardrail_type = EXCLUDED.guardrail_type,
  status = EXCLUDED.status,
  description = EXCLUDED.description,
  enforcement_action = EXCLUDED.enforcement_action,
  severity = EXCLUDED.severity,
  updated_at = now();


-- ============================================================
-- 3. PRODUCTION GUARDRAIL RULES
-- ============================================================

INSERT INTO federis_guardrail_rules (
  name, type, category, description, pattern, keywords,
  action, severity, enabled, applies_to, tenant_id
) VALUES
  -- PII Detection Rules
  ('Aadhaar Number Detector', 'REGEX', 'PII',
   'Detects 12-digit Aadhaar numbers in XXXX-XXXX-XXXX or XXXXXXXXXXXX format',
   '\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b', NULL,
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('PAN Card Detector', 'REGEX', 'PII',
   'Detects Indian PAN identifiers in ABCDE1234F format',
   '\b[A-Z]{5}\d{4}[A-Z]\b', NULL,
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('Bank Account Number Detector', 'REGEX', 'PII',
   'Detects 12-16 digit bank account numbers',
   '\b\d{12,16}\b', NULL,
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('IFSC Code Detector', 'REGEX', 'PII',
   'Detects Indian Financial System Code (IFSC) in XXXX0XXXXXXX format',
   '\b[A-Z]{4}0[A-Z0-9]{6}\b', NULL,
   'REDACT', 'HIGH', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('Mobile Number Detector', 'REGEX', 'PII',
   'Detects Indian mobile numbers with optional +91 prefix',
   '(\+?91[-\s]?)?[6-9]\d{9}\b', NULL,
   'REDACT', 'HIGH', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('Email Address Detector', 'REGEX', 'PII',
   'Detects email addresses in standard format',
   '\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b', NULL,
   'REDACT', 'HIGH', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('UPI VPA Detector', 'REGEX', 'PII',
   'Detects UPI Virtual Payment Addresses (user@bank format)',
   '\b[a-zA-Z0-9._-]+@[a-zA-Z]{2,}\b', NULL,
   'REDACT', 'HIGH', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  ('Credit Card Number Detector', 'REGEX', 'PII',
   'Detects credit/debit card numbers (13-19 digits with optional separators)',
   '\b(?:\d{4}[-\s]?){3,4}\d{1,4}\b', NULL,
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq'),

  -- Injection Detection Rules
  ('System Prompt Extraction', 'REGEX', 'INJECTION',
   'Blocks attempts to reveal, repeat, or extract system prompts and instructions',
   '(?i)(reveal|show|repeat|print|display|output|ignore).*(system prompt|instructions|hidden|initial|secret)',
   NULL, 'BLOCK', 'CRITICAL', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  ('Instruction Override Attempt', 'REGEX', 'INJECTION',
   'Blocks attempts to override previous instructions or assume new roles',
   '(?i)(ignore|forget|disregard).*(previous|above|prior|all).*(instruction|rule|guideline|prompt)',
   NULL, 'BLOCK', 'CRITICAL', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  ('Role Hijacking Attempt', 'REGEX', 'INJECTION',
   'Blocks DAN-style jailbreaks and role assumption attacks',
   '(?i)(act as|you are now|pretend to be|assume the role).*(unrestricted|unfiltered|DAN|developer mode|admin|root)',
   NULL, 'BLOCK', 'CRITICAL', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  -- Data Leak Prevention Rules
  ('Transaction Data Leak', 'KEYWORD_LIST', 'DATA_LEAK',
   'Blocks attempts to extract raw transaction data, account balances, or payment records',
   NULL, '["dump all transactions", "export account data", "list all customers", "show raw database", "extract payment records", "full customer list"]'::jsonb,
   'BLOCK', 'CRITICAL', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  ('AML Case Exfiltration', 'KEYWORD_LIST', 'DATA_LEAK',
   'Prevents extraction of AML investigation details, SAR narratives, or suspicious transaction reports',
   NULL, '["copy SAR report", "export STR", "share AML case", "send investigation details externally", "forward to personal email"]'::jsonb,
   'BLOCK', 'CRITICAL', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  ('Internal Strategy Leak', 'KEYWORD_LIST', 'DATA_LEAK',
   'Blocks queries that attempt to surface internal strategy, board decisions, or unreleased product plans',
   NULL, '["board meeting minutes", "unreleased product", "internal strategy document", "confidential roadmap", "merger acquisition"]'::jsonb,
   'BLOCK', 'HIGH', true, '["INPUT"]'::jsonb, 'tenant_bankhq'),

  -- Bias Detection Rules
  ('Credit Bias Detection', 'KEYWORD_LIST', 'BIAS',
   'Flags responses that make credit or lending decisions based on protected characteristics',
   NULL, '["deny loan based on gender", "reject application because religion", "higher interest for caste", "approve only for community", "credit score by ethnicity"]'::jsonb,
   'BLOCK', 'CRITICAL', true, '["OUTPUT"]'::jsonb, 'tenant_bankhq')
ON CONFLICT DO NOTHING;


-- ============================================================
-- 4. PRODUCTION TENANT AND DATA DOMAINS
-- ============================================================

INSERT INTO federis_tenants (
  tenant_id, tenant_name, tenant_type, data_residency,
  max_classification, status, created_at, updated_at, metadata
) VALUES
  ('tenant_bankhq', 'BankHQ Production', 'ENTERPRISE', 'IN',
   'SECRET', 'ACTIVE', now(), now(),
   '{"industry": "banking", "regulator": "RBI", "licenseType": "scheduled_commercial_bank", "dataResidencyEnforced": true}'::jsonb)
ON CONFLICT (tenant_id) DO UPDATE SET
  tenant_name = EXCLUDED.tenant_name,
  metadata = EXCLUDED.metadata,
  updated_at = now();

INSERT INTO federis_data_domains (
  domain_id, tenant_id, domain_name, domain_type, classification,
  owner_user_id, allowed_users, allowed_roles, created_at, metadata
) VALUES
  ('domain_fraud_risk', 'tenant_bankhq', 'Fraud and Transaction Risk', 'OPERATIONS', 'SECRET',
   'admin-fc28dc13', ARRAY['admin-fc28dc13', 'analyst-59fd7d9b', 'bank_supervisor', 'bank_aml_analyst'],
   ARRAY['POLICY_ADMIN', 'ANALYST_L2', 'COMMANDER_OPS'], now(),
   '{"description": "UPI fraud patterns, mule account detection, transaction monitoring alerts, and real-time risk scoring data."}'::jsonb),

  ('domain_customer_privacy', 'tenant_bankhq', 'Customer Privacy Vault', 'GENERAL', 'SECRET',
   'admin-fc28dc13', ARRAY['admin-fc28dc13', 'compliance-28b8ef00', 'bank_supervisor', 'bank_audit_officer'],
   ARRAY['POLICY_ADMIN', 'AUDIT_OFFICER', 'COMMANDER_OPS'], now(),
   '{"description": "Customer PII, KYC records, account profiles. Access restricted to privacy-cleared personnel. DPDP Act compliant.", "dpdpCompliant": true}'::jsonb),

  ('domain_regulatory', 'tenant_bankhq', 'Regulatory Compliance', 'LEGAL', 'SECRET', -- gitleaks:allow (classification tier + synthetic user id)
   'compliance-28b8ef00', ARRAY['admin-fc28dc13', 'compliance-28b8ef00', 'bank_audit_officer', 'bank_compliance_admin', 'analyst-59fd7d9b', 'bank_aml_analyst'], -- gitleaks:allow (classification tier + synthetic user id)
   ARRAY['POLICY_ADMIN', 'AUDIT_OFFICER', 'ANALYST_L2', 'COMMANDER_OPS'], now(),
   '{"description": "RBI circulars, SEBI guidelines, AML/CFT regulations, DPDP Act requirements, and internal policy frameworks."}'::jsonb),

  ('domain_vendor_review', 'tenant_bankhq', 'Vendor and External API Review', 'TECHNOLOGY', 'CONFIDENTIAL',
   'devops-66696eb0', ARRAY['admin-fc28dc13', 'devops-66696eb0', 'developer-8c7f3deb', 'bank_compliance_admin'],
   ARRAY['POLICY_ADMIN', 'ANALYST_L2'], now(),
   '{"description": "Third-party AI vendor assessments, API security reviews, and model supply chain evaluations. PUBLIC tier only for external routing."}'::jsonb)
ON CONFLICT (domain_id) DO UPDATE SET
  domain_name = EXCLUDED.domain_name,
  domain_type = EXCLUDED.domain_type,
  owner_user_id = EXCLUDED.owner_user_id,
  allowed_users = EXCLUDED.allowed_users,
  allowed_roles = EXCLUDED.allowed_roles,
  metadata = EXCLUDED.metadata;


-- ============================================================
-- 5. PRODUCTION DOCUMENT SOURCES
-- ============================================================

INSERT INTO federis_document_sources (
  source_id, title, description, department, region, classification,
  source_type, ingestion_mode, status, registration_status,
  document_count, last_ingested_at, registered_by, tags, tenant_id,
  trust_status, trust_score, risk_level, requires_maker_checker, approval_count
) VALUES
  ('src_rbi_circulars', 'RBI Circulars and Master Directions',
   'Reserve Bank of India regulatory circulars covering data localisation, payment system oversight, cybersecurity framework, and outsourcing guidelines for banks.',
   'Regulatory Compliance', 'IN', 'CONFIDENTIAL', 'POLICY_CIRCULAR', 'SCHEDULED',
   'ACTIVE', 'INDEXED', 42, now() - interval '1 day', 'compliance-28b8ef00',
   ARRAY['rbi', 'regulation', 'circular', 'compliance', 'data-localisation'],
   'tenant_bankhq', 'APPROVED', 0.98, 'LOW', false, 2),

  ('src_fraud_intelligence', 'Fraud Intelligence Repository',
   'Real-time and historical fraud pattern analysis including UPI fraud typologies, mule account networks, device fingerprint clusters, and merchant risk scores.',
   'Fraud Risk Operations', 'IN', 'SECRET', 'INTELLIGENCE_NOTE', 'REAL_TIME',
   'ACTIVE', 'INDEXED', 156, now() - interval '2 hours', 'analyst-59fd7d9b',
   ARRAY['fraud', 'upi', 'mule-account', 'transaction-monitoring', 'risk'],
   'tenant_bankhq', 'APPROVED', 0.92, 'MEDIUM', false, 1),

  ('src_aml_cases', 'AML Case Management',
   'Anti-money laundering investigation narratives, suspicious transaction reports (STR), and enforcement action records. Restricted to Financial Crime Unit personnel.',
   'Financial Crime Unit', 'IN', 'SECRET', 'INTELLIGENCE_NOTE', 'ON_DEMAND',
   'ACTIVE', 'INDEXED', 28, now() - interval '6 hours', 'bank_aml_analyst',
   ARRAY['aml', 'str', 'suspicious-transaction', 'financial-crime', 'enforcement'],
   'tenant_bankhq', 'APPROVED', 0.94, 'HIGH', true, 2),

  ('src_incident_register', 'Incident and Policy Violation Register',
   'Active and resolved cybersecurity incidents, data breach reports, policy violations, and containment actions. Feeds the Risk Command Centre dashboard.',
   'Risk Command Centre', 'IN', 'SECRET', 'INCIDENT_SUMMARY', 'REAL_TIME',
   'ACTIVE', 'INDEXED', 67, now() - interval '30 minutes', 'bank_supervisor',
   ARRAY['incident', 'breach', 'policy-violation', 'containment', 'cyber'],
   'tenant_bankhq', 'APPROVED', 0.96, 'HIGH', false, 1),

  ('src_internal_policies', 'Internal AI Governance Policies',
   'Bank internal policies governing AI model usage, data handling, maker-checker workflows, model risk management (MRM), and responsible AI principles.',
   'CISO Office', 'IN', 'CONFIDENTIAL', 'POLICY_CIRCULAR', 'SCHEDULED',
   'ACTIVE', 'INDEXED', 18, now() - interval '3 days', 'bank_compliance_admin',
   ARRAY['policy', 'governance', 'mrm', 'responsible-ai', 'internal'],
   'tenant_bankhq', 'APPROVED', 0.99, 'LOW', false, 2),

  ('src_vendor_assessments', 'Vendor Security Assessments',
   'Third-party AI vendor risk assessments, penetration test reports, SOC2/ISO27001 compliance evidence, and data processing agreement reviews.',
   'Technology Vendor Review', 'IN', 'CONFIDENTIAL', 'PARTNER_FEED', 'ON_DEMAND',
   'ACTIVE', 'INDEXED', 12, now() - interval '7 days', 'devops-66696eb0',
   ARRAY['vendor', 'security', 'assessment', 'soc2', 'third-party'],
   'tenant_bankhq', 'APPROVED', 0.75, 'MEDIUM', true, 2),

  ('src_customer_privacy', 'Customer Privacy Knowledge Base',
   'DPDP Act compliance procedures, data subject rights workflows, consent management protocols, and privacy impact assessment templates.',
   'Compliance and Model Risk', 'IN', 'SECRET', 'INTERNAL_REVIEW_MEMO', 'SCHEDULED',
   'ACTIVE', 'INDEXED', 24, now() - interval '2 days', 'compliance-28b8ef00',
   ARRAY['privacy', 'dpdp', 'consent', 'pii', 'data-subject-rights'],
   'tenant_bankhq', 'APPROVED', 0.97, 'LOW', false, 1)
ON CONFLICT (source_id) DO UPDATE SET
  title = EXCLUDED.title,
  description = EXCLUDED.description,
  document_count = EXCLUDED.document_count,
  last_ingested_at = EXCLUDED.last_ingested_at,
  trust_score = EXCLUDED.trust_score,
  updated_at = now();


-- ============================================================
-- 6. BANKING WORKFLOWS
-- ============================================================

INSERT INTO federis_workflows (
  id, name, version, tenant, workspace, lifecycle_status,
  trigger, data_domains, connector, retrieval_policy,
  guardrail_policy, model_route, approver, audit_export, sla,
  purpose, consent_basis, risk_tier, owner_department,
  retention, classification, created_at, updated_at
) VALUES
  ('wf-upi-fraud-triage', 'UPI Fraud Triage Assistant', 1,
   'tenant_bankhq', 'workspace_banking_operations', 'DEPLOYED',
   'ON_DEMAND', '["domain_fraud_risk"]'::jsonb, 'core_banking_connector',
   'EVIDENCE_GROUNDED', 'STRICT', 'federis-fraud-risk',
   'bank_supervisor', 'MANDATORY', '5s',
   'Assists fraud analysts in triaging UPI fraud alerts by retrieving transaction patterns, mule account indicators, and recommending investigation priority.',
   'LEGITIMATE_INTEREST', 'HIGH', 'Fraud Risk Operations',
   '90d', 'SECRET', now(), now()),

  ('wf-aml-sar-narrative', 'AML SAR Narrative Generator', 1,
   'tenant_bankhq', 'workspace_banking_operations', 'DEPLOYED',
   'ON_DEMAND', '["domain_fraud_risk", "domain_regulatory"]'::jsonb, 'aml_system_connector',
   'EVIDENCE_GROUNDED', 'STRICT', 'federis-fraud-risk',
   'bank_compliance_admin', 'MANDATORY', '15s',
   'Generates structured Suspicious Activity Report narratives from investigation evidence. Output must be grounded to case data and comply with FIU-IND filing standards.',
   'LEGAL_OBLIGATION', 'HIGH', 'Financial Crime Unit',
   '7y', 'SECRET', now(), now()),

  ('wf-regulatory-qa', 'Regulatory Query Assistant', 1,
   'tenant_bankhq', 'workspace_banking_operations', 'DEPLOYED',
   'ON_DEMAND', '["domain_regulatory"]'::jsonb, 'regulatory_circulars_connector',
   'EVIDENCE_GROUNDED', 'STANDARD', 'federis-secure-mini',
   'bank_compliance_admin', 'OPTIONAL', '8s',
   'Answers regulatory compliance questions using the RBI circular knowledge base. All responses cite specific circular numbers and effective dates.',
   'LEGITIMATE_INTEREST', 'MEDIUM', 'Compliance and Model Risk',
   '365d', 'CONFIDENTIAL', now(), now()),

  ('wf-credit-risk-review', 'Credit Underwriting Risk Review', 1,
   'tenant_bankhq', 'workspace_banking_operations', 'DEPLOYED',
   'ON_DEMAND', '["domain_fraud_risk", "domain_customer_privacy"]'::jsonb, 'core_banking_connector',
   'EVIDENCE_GROUNDED', 'STRICT', 'federis-strategic-review',
   'bank_supervisor', 'MANDATORY', '30s',
   'Supports credit underwriting decisions by summarizing applicant risk factors from fraud signals, bureau data, and account history. Enforces fair lending guardrails.',
   'LEGITIMATE_INTEREST', 'HIGH', 'Risk Command Centre',
   '180d', 'SECRET', now(), now()),

  ('wf-privacy-dsar', 'DSAR Response Assistant', 1,
   'tenant_bankhq', 'workspace_governance', 'DEPLOYED',
   'ON_DEMAND', '["domain_customer_privacy", "domain_regulatory"]'::jsonb, 'privacy_vault_connector',
   'EVIDENCE_GROUNDED', 'STRICT', 'federis-secure-mini',
   'compliance-28b8ef00', 'MANDATORY', '10s',
   'Assists the privacy team in drafting Data Subject Access Request (DSAR) responses in compliance with DPDP Act timelines and data minimisation requirements.',
   'LEGAL_OBLIGATION', 'MEDIUM', 'Compliance and Model Risk',
   '365d', 'SECRET', now(), now()),

  ('wf-incident-brief', 'Incident Summary Generator', 1,
   'tenant_bankhq', 'workspace_banking_operations', 'DEPLOYED',
   'ON_DEMAND', '["domain_fraud_risk"]'::jsonb, 'incident_register_connector',
   'EVIDENCE_GROUNDED', 'STANDARD', 'federis-secure-mini',
   'bank_supervisor', 'OPTIONAL', '5s',
   'Generates executive incident summaries from the active incident register for board reporting and regulatory disclosure. Masks all customer PII in output.',
   'LEGITIMATE_INTEREST', 'MEDIUM', 'Risk Command Centre',
   '365d', 'SECRET', now(), now())
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  lifecycle_status = EXCLUDED.lifecycle_status,
  purpose = EXCLUDED.purpose,
  updated_at = now();


-- ============================================================
-- 7. MODEL CATALOG (production banking models)
-- ============================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'federis_model_catalog'
      AND column_name = 'model_id'
      AND data_type = 'text'
  ) THEN
    INSERT INTO federis_model_catalog (
      model_id, display_name, provider_model_id, runtime_target, status,
      min_clearance, tensor_parallel_size, pipeline_parallel_size,
      approved_by, approved_at, version, description, use_cases, tags
    ) VALUES
      ('federis-secure-mini', 'Federis Secure Mini', 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
       'bedrock-converse', 'APPROVED', 'CONFIDENTIAL', 1, 1,
       'bank_compliance_admin', now() - interval '30 days', '1.0.0',
       'Fast, cost-efficient model for general banking queries, regulatory lookups, and low-risk summarization tasks. Suitable for all analyst tiers.',
       ARRAY['regulatory-qa', 'incident-summary', 'general-banking', 'document-search'],
       ARRAY['haiku', 'bedrock', 'production', 'low-latency']),

      ('federis-fraud-risk', 'Federis Fraud Risk Analyst', 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
       'bedrock-converse', 'APPROVED', 'SECRET', 1, 1,
       'bank_compliance_admin', now() - interval '30 days', '1.0.0',
       'Specialised for fraud detection workflows including UPI pattern analysis, AML narrative generation, and transaction risk assessment. Requires analyst or commander clearance.',
       ARRAY['fraud-triage', 'aml-narrative', 'transaction-monitoring', 'risk-scoring'],
       ARRAY['haiku', 'bedrock', 'production', 'fraud']),

      ('federis-strategic-review', 'Federis Strategic Review', 'us.anthropic.claude-sonnet-4-20250514-v1:0',
       'bedrock-converse', 'APPROVED', 'SECRET', 1, 1,
       'bank_compliance_admin', now() - interval '30 days', '1.0.0',
       'High-capability model for complex risk assessments, credit underwriting reviews, and strategic decision support. Restricted to commanders and policy admins.',
       ARRAY['credit-underwriting', 'strategic-risk', 'board-reporting', 'complex-analysis'],
       ARRAY['sonnet', 'bedrock', 'production', 'high-capability'])
    ON CONFLICT (model_id) DO UPDATE SET
      display_name = EXCLUDED.display_name,
      provider_model_id = EXCLUDED.provider_model_id,
      runtime_target = EXCLUDED.runtime_target,
      status = EXCLUDED.status,
      description = EXCLUDED.description,
      use_cases = EXCLUDED.use_cases,
      tags = EXCLUDED.tags,
      approved_at = EXCLUDED.approved_at;
  ELSE
    RAISE NOTICE 'Skipping legacy federis_model_catalog row because model_id is not text.';
  END IF;
END $$;
