-- 0074_seed_cio_demo_fl_and_policies.sql
-- Realistic demo data for CIO/IT Head bank demo.
-- Seeds: federated learning experiments, rounds, participants, privacy budgets,
-- aggregation logs, policies, and audit events.
-- All data uses BankHQ tenant context with Indian banking personas.

-- ============================================================
-- 1. FEDERATED LEARNING: EXPERIMENTS
-- ============================================================

INSERT INTO federis_fl_experiments (
  experiment_id, name, description, status,
  model_architecture, base_model_name, aggregation_strategy,
  target_rounds, completed_rounds, min_participants_per_round,
  hyperparameters, privacy_config, global_metrics,
  created_by_name, created_at, started_at, completed_at
) VALUES
  (
    'a1b2c3d4-1111-4000-8000-000000000001',
    'Cross-Bank Fraud Detection (UPI)',
    'Federated training of a transaction anomaly detection model across 4 partner banks. No raw transaction data leaves bank premises. Compliant with RBI circular on data localization (2024).',
    'TRAINING',
    'transformer-encoder-6L-256H',
    'fraud-detection-upi-base-v2.1',
    'FED_AVG',
    50, 31, 3,
    '{"learningRate": 0.0008, "batchSize": 128, "localEpochs": 3, "clientFraction": 0.8}'::jsonb,
    '{"differentialPrivacy": {"enabled": true, "epsilon": 6.0, "delta": 1e-6, "noiseMultiplier": 1.3, "maxGradNorm": 0.8}, "secureAggregation": {"enabled": true, "protocol": "SECRET_SHARING", "threshold": 0.67}, "privacyBudget": {"totalEpsilon": 6.0, "spentEpsilon": 3.72, "remainingEpsilon": 2.28, "accountingMethod": "RDP"}}'::jsonb,
    '{"globalLoss": 0.218, "globalAccuracy": 0.934, "convergenceRate": 0.008}'::jsonb,
    'Kavya Nair',
    '2026-06-01T10:00:00+05:30',
    '2026-06-03T14:00:00+05:30',
    NULL
  ),
  (
    'a1b2c3d4-2222-4000-8000-000000000002',
    'KYC Document Verification (NER)',
    'Named entity recognition for Aadhaar/PAN/Voter-ID documents trained across banking and insurance tenants. HIPAA-equivalent privacy for PII fields. Model weights never contain customer data.',
    'COMPLETED',
    'bert-base-indic-ner-v3',
    'kyc-ner-base-v1.2',
    'FED_PROX',
    25, 25, 2,
    '{"learningRate": 0.0005, "batchSize": 32, "localEpochs": 5, "clientFraction": 1.0}'::jsonb,
    '{"differentialPrivacy": {"enabled": true, "epsilon": 3.0, "delta": 1e-7, "noiseMultiplier": 2.0, "maxGradNorm": 0.5}, "secureAggregation": {"enabled": true, "protocol": "HOMOMORPHIC", "threshold": 1.0}, "privacyBudget": {"totalEpsilon": 3.0, "spentEpsilon": 2.88, "remainingEpsilon": 0.12, "accountingMethod": "GDP"}}'::jsonb,
    '{"globalLoss": 0.092, "globalAccuracy": 0.971, "convergenceRate": 0.002}'::jsonb,
    'Ananya Sharma',
    '2026-04-15T09:00:00+05:30',
    '2026-04-17T11:00:00+05:30',
    '2026-06-22T16:30:00+05:30'
  ),
  (
    'a1b2c3d4-3333-4000-8000-000000000003',
    'Credit Risk Scoring (MSME)',
    'Federated credit scoring model for MSME loans trained across regional rural banks. Enables shared learning without exposing individual borrower histories to partner banks.',
    'RECRUITING',
    'tabnet-credit-scoring-v2',
    'msme-credit-base-v3.0',
    'FED_ADAM',
    40, 0, 4,
    '{"learningRate": 0.002, "batchSize": 256, "localEpochs": 2, "clientFraction": 0.6}'::jsonb,
    '{"differentialPrivacy": {"enabled": true, "epsilon": 8.0, "delta": 1e-5, "noiseMultiplier": 1.1, "maxGradNorm": 1.0}, "secureAggregation": {"enabled": true, "protocol": "SECRET_SHARING", "threshold": 0.67}, "privacyBudget": {"totalEpsilon": 8.0, "spentEpsilon": 0.0, "remainingEpsilon": 8.0, "accountingMethod": "RDP"}}'::jsonb,
    '{"globalLoss": null, "globalAccuracy": null, "convergenceRate": null}'::jsonb,
    'Rajesh Mehta',
    '2026-08-10T12:00:00+05:30',
    NULL,
    NULL
  )
ON CONFLICT (experiment_id) DO NOTHING;

-- ============================================================
-- 2. FEDERATED LEARNING: PARTICIPANTS
-- ============================================================

INSERT INTO federis_fl_participants (
  participant_id, experiment_id, tenant_id, tenant_name,
  status, dataset_size, data_quality_score,
  rounds_participated, rounds_completed, rounds_failed,
  avg_training_time_seconds, privacy_budget_remaining,
  compute_capability, last_heartbeat_at, joined_at
) VALUES
  -- Experiment 1 participants (Fraud Detection)
  ('b1000001-0001-4000-8000-000000000001', 'a1b2c3d4-1111-4000-8000-000000000001',
   'b2000001-0001-4000-8000-000000000001', 'BankHQ (Self)',
   'IDLE', 4200000, 0.94, 31, 31, 0, 1380, 2.28,
   '{"gpuType": "A100", "gpuMemoryGB": 80, "networkBandwidthMbps": 10000}'::jsonb,
   NOW() - INTERVAL '2 minutes', '2026-06-03T14:00:00+05:30'),

  ('b1000001-0002-4000-8000-000000000002', 'a1b2c3d4-1111-4000-8000-000000000001',
   'b2000001-0002-4000-8000-000000000002', 'Partner Bank - Nirmaan',
   'IDLE', 3800000, 0.91, 31, 30, 1, 1620, 2.40,
   '{"gpuType": "A100", "gpuMemoryGB": 40, "networkBandwidthMbps": 5000}'::jsonb,
   NOW() - INTERVAL '3 minutes', '2026-06-03T14:00:00+05:30'),

  ('b1000001-0003-4000-8000-000000000003', 'a1b2c3d4-1111-4000-8000-000000000001',
   'b2000001-0003-4000-8000-000000000003', 'Partner Bank - Saral',
   'IDLE', 2100000, 0.89, 28, 28, 0, 1950, 2.64,
   '{"gpuType": "V100", "gpuMemoryGB": 32, "networkBandwidthMbps": 3000}'::jsonb,
   NOW() - INTERVAL '5 minutes', '2026-06-05T10:00:00+05:30'),

  ('b1000001-0004-4000-8000-000000000004', 'a1b2c3d4-1111-4000-8000-000000000001',
   'b2000001-0004-4000-8000-000000000004', 'Partner Bank - Vistaar',
   'IDLE', 1500000, 0.87, 25, 25, 0, 2200, 3.00,
   '{"gpuType": "V100", "gpuMemoryGB": 32, "networkBandwidthMbps": 2500}'::jsonb,
   NOW() - INTERVAL '4 minutes', '2026-06-10T08:00:00+05:30'),

  -- Experiment 2 participants (KYC NER)
  ('b1000002-0001-4000-8000-000000000001', 'a1b2c3d4-2222-4000-8000-000000000002',
   'b2000001-0001-4000-8000-000000000001', 'BankHQ (Self)',
   'IDLE', 620000, 0.96, 25, 25, 0, 2800, 0.12,
   '{"gpuType": "A100", "gpuMemoryGB": 80, "networkBandwidthMbps": 10000}'::jsonb,
   NOW() - INTERVAL '1 hour', '2026-04-17T11:00:00+05:30'),

  ('b1000002-0002-4000-8000-000000000002', 'a1b2c3d4-2222-4000-8000-000000000002',
   'b2000001-0005-4000-8000-000000000005', 'InsureFirst India',
   'IDLE', 410000, 0.92, 25, 24, 1, 3400, 0.18,
   '{"gpuType": "A100", "gpuMemoryGB": 40, "networkBandwidthMbps": 5000}'::jsonb,
   NOW() - INTERVAL '1 hour', '2026-04-17T11:00:00+05:30'),

  -- Experiment 3 participants (Credit Risk - recruiting)
  ('b1000003-0001-4000-8000-000000000001', 'a1b2c3d4-3333-4000-8000-000000000003',
   'b2000001-0001-4000-8000-000000000001', 'BankHQ (Self)',
   'ACTIVE', 890000, 0.93, 0, 0, 0, 0, 8.0,
   '{"gpuType": "A100", "gpuMemoryGB": 80, "networkBandwidthMbps": 10000}'::jsonb,
   NOW() - INTERVAL '30 seconds', '2026-08-10T12:00:00+05:30'),

  ('b1000003-0002-4000-8000-000000000002', 'a1b2c3d4-3333-4000-8000-000000000003',
   'b2000001-0006-4000-8000-000000000006', 'Gramin Bank Network',
   'ACTIVE', 340000, 0.85, 0, 0, 0, 0, 8.0,
   '{"gpuType": "T4", "gpuMemoryGB": 16, "networkBandwidthMbps": 1000}'::jsonb,
   NOW() - INTERVAL '1 minute', '2026-08-12T09:00:00+05:30')
ON CONFLICT (experiment_id, tenant_id) DO NOTHING;

-- ============================================================
-- 3. FEDERATED LEARNING: TRAINING ROUNDS (Experiment 1)
-- Generate rounds 1-31 for the fraud detection experiment
-- ============================================================

-- Helper: generate completed rounds with realistic convergence curve
INSERT INTO federis_fl_training_rounds (
  round_id, experiment_id, round_number, status,
  participants_selected, participants_completed, participants_failed,
  metrics, secure_aggregation,
  started_at, completed_at, duration_seconds
)
SELECT
  gen_random_uuid(),
  'a1b2c3d4-1111-4000-8000-000000000001',
  n,
  'COMPLETED',
  CASE WHEN n <= 5 THEN 3 ELSE 4 END,
  CASE WHEN n <= 5 THEN 3 WHEN n = 12 THEN 3 ELSE 4 END,
  CASE WHEN n = 12 THEN 1 ELSE 0 END,
  jsonb_build_object(
    'avgLocalLoss', 0.85 - (n * 0.02) + (random() * 0.01),
    'avgLocalAccuracy', 0.55 + (n * 0.012) + (random() * 0.005),
    'aggregatedLoss', 0.82 - (n * 0.019) + (random() * 0.008),
    'aggregatedAccuracy', 0.58 + (n * 0.0115) + (random() * 0.004),
    'communicationCostMB', 95 + (random() * 30),
    'privacyBudgetSpent', 0.12
  ),
  '{"enabled": true, "protocol": "SECRET_SHARING", "sharesCollected": 4, "sharesRequired": 3}'::jsonb,
  '2026-06-03T14:00:00+05:30'::timestamptz + (n * INTERVAL '12 hours'),
  '2026-06-03T14:00:00+05:30'::timestamptz + (n * INTERVAL '12 hours') + INTERVAL '42 minutes',
  2520 + (random() * 300)::int
FROM generate_series(1, 31) AS n
ON CONFLICT (experiment_id, round_number) DO NOTHING;

-- Rounds for Experiment 2 (KYC NER) - all 25 completed
INSERT INTO federis_fl_training_rounds (
  round_id, experiment_id, round_number, status,
  participants_selected, participants_completed, participants_failed,
  metrics, secure_aggregation,
  started_at, completed_at, duration_seconds
)
SELECT
  gen_random_uuid(),
  'a1b2c3d4-2222-4000-8000-000000000002',
  n,
  'COMPLETED',
  2, 2, 0,
  jsonb_build_object(
    'avgLocalLoss', 0.65 - (n * 0.022) + (random() * 0.008),
    'avgLocalAccuracy', 0.72 + (n * 0.0098) + (random() * 0.003),
    'aggregatedLoss', 0.62 - (n * 0.021) + (random() * 0.006),
    'aggregatedAccuracy', 0.74 + (n * 0.0094) + (random() * 0.002),
    'communicationCostMB', 65 + (random() * 20),
    'privacyBudgetSpent', 0.115
  ),
  '{"enabled": true, "protocol": "HOMOMORPHIC", "sharesCollected": 2, "sharesRequired": 2}'::jsonb,
  '2026-04-17T11:00:00+05:30'::timestamptz + (n * INTERVAL '1 day'),
  '2026-04-17T11:00:00+05:30'::timestamptz + (n * INTERVAL '1 day') + INTERVAL '55 minutes',
  3300 + (random() * 400)::int
FROM generate_series(1, 25) AS n
ON CONFLICT (experiment_id, round_number) DO NOTHING;

-- ============================================================
-- 4. FEDERATED LEARNING: PRIVACY BUDGETS
-- ============================================================

INSERT INTO federis_fl_privacy_budget (
  experiment_id, participant_id, budget_type,
  total_epsilon, spent_epsilon, delta, accounting_method
) VALUES
  -- Experiment 1 global budget
  ('a1b2c3d4-1111-4000-8000-000000000001', NULL, 'GLOBAL', 6.0, 3.72, 0.000001, 'RDP'),
  -- Experiment 1 per-participant
  ('a1b2c3d4-1111-4000-8000-000000000001', 'b1000001-0001-4000-8000-000000000001', 'PARTICIPANT', 6.0, 3.72, 0.000001, 'RDP'),
  ('a1b2c3d4-1111-4000-8000-000000000001', 'b1000001-0002-4000-8000-000000000002', 'PARTICIPANT', 6.0, 3.60, 0.000001, 'RDP'),
  ('a1b2c3d4-1111-4000-8000-000000000001', 'b1000001-0003-4000-8000-000000000003', 'PARTICIPANT', 6.0, 3.36, 0.000001, 'RDP'),
  ('a1b2c3d4-1111-4000-8000-000000000001', 'b1000001-0004-4000-8000-000000000004', 'PARTICIPANT', 6.0, 3.00, 0.000001, 'RDP'),
  -- Experiment 2 global budget
  ('a1b2c3d4-2222-4000-8000-000000000002', NULL, 'GLOBAL', 3.0, 2.88, 0.0000001, 'GDP'),
  ('a1b2c3d4-2222-4000-8000-000000000002', 'b1000002-0001-4000-8000-000000000001', 'PARTICIPANT', 3.0, 2.88, 0.0000001, 'GDP'),
  ('a1b2c3d4-2222-4000-8000-000000000002', 'b1000002-0002-4000-8000-000000000002', 'PARTICIPANT', 3.0, 2.82, 0.0000001, 'GDP'),
  -- Experiment 3 (no spend yet)
  ('a1b2c3d4-3333-4000-8000-000000000003', NULL, 'GLOBAL', 8.0, 0.0, 0.00001, 'RDP')
ON CONFLICT DO NOTHING;

-- ============================================================
-- 5. FEDERATED LEARNING: AGGREGATION LOGS (last 5 rounds of exp 1)
-- ============================================================

INSERT INTO federis_fl_aggregation_logs (
  round_id, aggregation_method, updates_included, updates_rejected,
  convergence_delta, aggregation_time_seconds, secure_aggregation_used,
  rejection_reasons
)
SELECT
  r.round_id,
  'FED_AVG',
  r.participants_completed,
  r.participants_failed,
  0.015 - (r.round_number * 0.0003),
  45 + (random() * 15)::int,
  true,
  CASE WHEN r.participants_failed > 0
    THEN '{"gradient_norm_exceeded": 1}'::jsonb
    ELSE '{}'::jsonb
  END
FROM federis_fl_training_rounds r
WHERE r.experiment_id = 'a1b2c3d4-1111-4000-8000-000000000001'
  AND r.round_number >= 27
ON CONFLICT DO NOTHING;

-- ============================================================
-- 6. POLICIES (for Policy Lifecycle page)
-- Columns: policy_id, name, type, description, current_version, current_status, owner, tenant_id, tags
-- type CHECK: ACCESS_CONTROL, DATA_SOVEREIGNTY, MODEL_GOVERNANCE, RETENTION, GUARDRAIL, NETWORK
-- current_status CHECK: DRAFT, PENDING_APPROVAL, APPROVED, PUBLISHED, DEPRECATED
-- ============================================================

INSERT INTO federis_policies (
  policy_id, name, type, description, current_status, owner, tenant_id, tags, created_at, updated_at
) VALUES
  (gen_random_uuid(), 'AI Model Data Localization', 'DATA_SOVEREIGNTY',
   'All AI training data and model weights must reside within Indian sovereign infrastructure. No cross-border transfer without RBI NOC.',
   'PUBLISHED', 'r.mehta', 'tenant_bankhq_demo',
   '["rbi-compliance", "data-residency", "critical"]'::jsonb,
   NOW() - INTERVAL '90 days', NOW() - INTERVAL '5 days'),

  (gen_random_uuid(), 'Model Explainability for Credit Decisions', 'MODEL_GOVERNANCE',
   'Any AI/ML model used in credit decisioning must provide feature-level SHAP explanations that are human-interpretable by compliance officers.',
   'PUBLISHED', 'a.sharma', 'tenant_bankhq_demo',
   '["explainability", "credit-risk", "rbi-mrm"]'::jsonb,
   NOW() - INTERVAL '60 days', NOW() - INTERVAL '2 days'),

  (gen_random_uuid(), 'Differential Privacy Budget Hard Limit', 'GUARDRAIL',
   'No federated learning experiment may exceed epsilon=8.0 total privacy budget. Automatic halt when 90% consumed.',
   'PUBLISHED', 'a.sharma', 'tenant_bankhq_demo',
   '["privacy", "federated-learning", "auto-enforcement"]'::jsonb,
   NOW() - INTERVAL '45 days', NOW() - INTERVAL '10 days'),

  (gen_random_uuid(), 'PII Masking in AI Training Pipelines', 'DATA_SOVEREIGNTY',
   'All PII (Aadhaar, PAN, phone, email, account numbers) must be masked/tokenized before entering any training pipeline. Zero-tolerance policy.',
   'PUBLISHED', 'a.sharma', 'tenant_bankhq_demo',
   '["pii", "data-protection", "zero-tolerance", "critical"]'::jsonb,
   NOW() - INTERVAL '180 days', NOW() - INTERVAL '1 day'),

  (gen_random_uuid(), 'Network Isolation for FL Participants', 'NETWORK',
   'All federated learning participant communication must traverse dedicated VPN tunnels with mTLS. No public internet exposure.',
   'PUBLISHED', 'devops-66696eb0', 'tenant_bankhq_demo',
   '["network", "federated-learning", "zero-trust"]'::jsonb,
   NOW() - INTERVAL '75 days', NOW() - INTERVAL '15 days'),

  (gen_random_uuid(), 'Federated Learning Participant Onboarding', 'ACCESS_CONTROL',
   'New FL participants must complete security assessment, network connectivity validation, and data quality audit before joining any experiment.',
   'DRAFT', 'k.nair', 'tenant_bankhq_demo',
   '["onboarding", "federated-learning"]'::jsonb,
   NOW() - INTERVAL '5 days', NOW() - INTERVAL '1 day'),

  (gen_random_uuid(), 'Model Retention and Archival', 'RETENTION',
   'Production model artifacts must be retained for 7 years per RBI guidelines. Archived models must remain re-deployable within 48 hours.',
   'APPROVED', 'r.mehta', 'tenant_bankhq_demo',
   '["retention", "archival", "rbi-compliance"]'::jsonb,
   NOW() - INTERVAL '30 days', NOW() - INTERVAL '7 days')
ON CONFLICT DO NOTHING;

-- ============================================================
-- 7. AUDIT EVENTS (recent activity for audit trail page)
-- Columns: event_id, request_id, trace_id, sequence, event_type, actor_user_id,
--          occurred_at, summary, detail, integrity_algorithm, event_hash, tenant_id, region
-- ============================================================

WITH demo_events (event_id, request_id, trace_id, sequence, event_type, actor_user_id, occurred_at, summary, detail, tenant_id, region) AS (
  VALUES
    ('evt-demo-fl-001', 'req-fl-round-031', 'tr-fl-001', 1, 'model_training',
     'k.nair', NOW() - INTERVAL '2 hours',
     'Federated learning round 31 completed. Cross-bank fraud model accuracy 93.4%.',
     '{"experiment": "Cross-Bank Fraud Detection (UPI)", "round": 31, "accuracy": 0.934, "privacyBudgetRemaining": 2.28, "participants": 4}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-fl-002', 'req-fl-budget-exhaust', 'tr-fl-002', 1, 'policy_enforced',
     'system', NOW() - INTERVAL '1 day',
     'Privacy budget exhausted for KYC NER experiment. Experiment auto-completed per policy.',
     '{"experiment": "KYC Document Verification", "epsilon_spent": 2.88, "epsilon_total": 3.0, "enforcement": "auto-halt", "policy": "Differential Privacy Budget Hard Limit"}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-policy-001', 'req-policy-approve-001', 'tr-pol-001', 1, 'policy_approved',
     'r.mehta', NOW() - INTERVAL '5 days',
     'Data localization policy published. All AI workloads now enforce IN-region data residency.',
     '{"policy": "AI Model Data Localization", "status": "PUBLISHED", "enforcement": "machine-enforced", "approver": "Rajesh Mehta, CIO"}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-model-001', 'req-model-validate-001', 'tr-mod-001', 1, 'model_validated',
     'a.sharma', NOW() - INTERVAL '3 days',
     'Fraud detection model v2.1 passed explainability and bias validation. Cleared for production.',
     '{"model": "fraud-detection-upi-v2.1", "explainability_score": 0.89, "bias_check": "passed", "fairness_metrics": {"demographic_parity": 0.94}}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-data-001', 'req-data-access-031', 'tr-dat-001', 1, 'data_accessed',
     'k.nair', NOW() - INTERVAL '3 hours',
     'Training data accessed for FL round 31. 4.2M records, all PII masked.',
     '{"dataset": "upi-transactions-2026-q2", "records": 4200000, "pii_masked": true, "purpose": "federated_training", "consent_verified": true}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-sec-001', 'req-heartbeat-restore', 'tr-sec-001', 1, 'security_event',
     'system', NOW() - INTERVAL '6 hours',
     'FL participant heartbeat restored: Partner Bank - Saral. Downtime 12 minutes.',
     '{"participant": "Partner Bank - Saral", "downtime_minutes": 12, "cause": "network_blip", "auto_recovered": true}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-compliance-001', 'req-rbi-report', 'tr-comp-001', 1, 'compliance_report',
     'a.sharma', NOW() - INTERVAL '2 days',
     'RBI MRM quarterly report generated. 12 models assessed, 11 compliant, 1 remediation in progress.',
     '{"framework": "RBI-MRM-2024", "quarter": "Q2-2026", "models_assessed": 12, "compliant": 11, "remediation": 1, "remediation_model": "legacy-scorer-v1"}'::jsonb,
     'tenant_bankhq_demo', 'IN'),

    ('evt-demo-deploy-001', 'req-deploy-kyc', 'tr-dep-001', 1, 'model_deployed',
     'devops-66696eb0', NOW() - INTERVAL '4 days',
     'KYC NER model v1.2 deployed to production. Canary at 5% traffic.',
     '{"model": "kyc-ner-base-v1.2", "environment": "production-in-central", "canary_percent": 5, "rollback_ready": true, "signed": true}'::jsonb,
     'tenant_bankhq_demo', 'IN')
)
INSERT INTO federis_audit_events (
  event_id, request_id, trace_id, sequence, event_type, actor_user_id,
  occurred_at, summary, detail, event_hash, tenant_id, region
)
SELECT
  event_id, request_id, trace_id, sequence, event_type, actor_user_id,
  occurred_at, summary, detail,
  encode(sha256(convert_to(summary || detail::text, 'UTF8')), 'hex'),
  tenant_id, region
FROM demo_events
ON CONFLICT (event_id) DO NOTHING;

-- ============================================================
-- 8. GUARDRAIL RULES (shows governance in action)
-- Columns: id, name, type, category, description, pattern, keywords, model_id,
--          threshold, action, severity, enabled, applies_to, tenant_id, hit_count
-- type CHECK: REGEX, ML_CLASSIFIER, KEYWORD_LIST, SEMANTIC, PII_DETECTOR, PROMPT_INJECTION_DETECTOR
-- category CHECK: PII, INJECTION, TOXICITY, DATA_LEAK, BIAS
-- action CHECK: BLOCK, REDACT, FLAG, ALLOW
-- ============================================================

INSERT INTO federis_guardrail_rules (
  id, name, type, category, description, pattern,
  action, severity, enabled, applies_to, tenant_id, hit_count
) VALUES
  (gen_random_uuid(), 'Aadhaar Number Detection', 'PII_DETECTOR', 'PII',
   'Detects 12-digit Aadhaar numbers in model inputs and outputs. Auto-redacts before processing.',
   '\b\d{4}\s?\d{4}\s?\d{4}\b',
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq_demo', 1847),

  (gen_random_uuid(), 'PAN Card Detection', 'REGEX', 'PII',
   'Detects PAN card numbers (format: ABCDE1234F) in all AI pipeline data.',
   '[A-Z]{5}\d{4}[A-Z]',
   'REDACT', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq_demo', 923),

  (gen_random_uuid(), 'Account Number Leak Prevention', 'REGEX', 'DATA_LEAK',
   'Blocks any response containing bank account numbers (9-18 digit patterns with IFSC context).',
   '\b[A-Z]{4}0\d{6}\b.*\b\d{9,18}\b',
   'BLOCK', 'CRITICAL', true, '["OUTPUT"]'::jsonb, 'tenant_bankhq_demo', 156),

  (gen_random_uuid(), 'Prompt Injection Shield', 'PROMPT_INJECTION_DETECTOR', 'INJECTION',
   'ML-based detection of prompt injection attempts targeting banking AI assistants.',
   NULL,
   'BLOCK', 'HIGH', true, '["INPUT"]'::jsonb, 'tenant_bankhq_demo', 412),

  (gen_random_uuid(), 'Bias Detection - Credit Scoring', 'ML_CLASSIFIER', 'BIAS',
   'Flags model outputs that show statistical bias based on protected attributes (gender, religion, caste).',
   NULL,
   'FLAG', 'HIGH', true, '["OUTPUT"]'::jsonb, 'tenant_bankhq_demo', 67),

  (gen_random_uuid(), 'Cross-Border Data Exfiltration', 'SEMANTIC', 'DATA_LEAK',
   'Semantic analysis to detect attempts to extract sovereign data through indirect prompting.',
   NULL,
   'BLOCK', 'CRITICAL', true, '["INPUT","OUTPUT"]'::jsonb, 'tenant_bankhq_demo', 23)
ON CONFLICT DO NOTHING;

-- ============================================================
-- 9. COST OPTIMIZATION DEMO DATA (budgets, tracking, recommendations)
-- ============================================================

-- Cost tracking: daily records for last 10 days × 4 tenants × major categories
INSERT INTO federis_cost_tracking (
  record_date, tenant_id, model_id, cost_category, amount_inr,
  request_count, total_tokens, input_tokens, output_tokens, gpu_hours, storage_gb, egress_gb, metadata
)
SELECT
  (CURRENT_DATE - n)::date,
  tid::uuid,
  mid,
  cat,
  base_amount + (random() * variance)::numeric(12,2),
  (base_reqs + (random() * base_reqs * 0.1)::int),
  (base_tokens + (random() * base_tokens * 0.05)::bigint),
  (base_tokens * 0.4 + (random() * base_tokens * 0.02)::bigint),
  (base_tokens * 0.6 + (random() * base_tokens * 0.03)::bigint),
  CASE WHEN cat = 'COMPUTE' THEN 2.5 + random()::numeric(10,2) ELSE 0 END,
  CASE WHEN cat = 'STORAGE' THEN 12.0 + (random() * 3)::numeric(10,2) ELSE 0 END,
  CASE WHEN cat = 'EGRESS' THEN 5.2 + (random() * 2)::numeric(10,2) ELSE 0 END,
  jsonb_build_object('avgLatencyMs', 80 + (random() * 400)::int)
FROM generate_series(0, 9) AS n,
(VALUES
  -- tenant-finserv-01 (BankHQ)
  ('b2000001-0001-4000-8000-000000000001', NULL::uuid, 'INFERENCE', 32100.00, 5000.0, 124000, 820000000),
  ('b2000001-0001-4000-8000-000000000001', NULL::uuid, 'COMPUTE', 18450.00, 3000.0, 0, 0),
  ('b2000001-0001-4000-8000-000000000001', NULL::uuid, 'STORAGE', 7200.00, 500.0, 0, 0),
  ('b2000001-0001-4000-8000-000000000001', NULL::uuid, 'EGRESS', 6450.00, 2000.0, 0, 0),
  -- tenant-healthcare-02
  ('b2000001-0005-4000-8000-000000000005', NULL::uuid, 'INFERENCE', 21800.00, 4000.0, 98000, 620000000),
  ('b2000001-0005-4000-8000-000000000005', NULL::uuid, 'COMPUTE', 15200.00, 2500.0, 0, 0),
  ('b2000001-0005-4000-8000-000000000005', NULL::uuid, 'STORAGE', 6830.00, 400.0, 0, 0),
  ('b2000001-0005-4000-8000-000000000005', NULL::uuid, 'EGRESS', 4700.00, 1200.0, 0, 0),
  -- tenant-retail-03
  ('b2000001-0006-4000-8000-000000000006', NULL::uuid, 'INFERENCE', 16400.00, 3500.0, 112000, 540000000),
  ('b2000001-0006-4000-8000-000000000006', NULL::uuid, 'COMPUTE', 9820.00, 2000.0, 0, 0),
  ('b2000001-0006-4000-8000-000000000006', NULL::uuid, 'STORAGE', 3450.00, 350.0, 0, 0),
  ('b2000001-0006-4000-8000-000000000006', NULL::uuid, 'EGRESS', 3200.00, 1500.0, 0, 0),
  -- tenant-gov-01
  ('b2000001-0002-4000-8000-000000000002', NULL::uuid, 'INFERENCE', 8900.00, 2000.0, 45000, 280000000),
  ('b2000001-0002-4000-8000-000000000002', NULL::uuid, 'COMPUTE', 7260.00, 1500.0, 0, 0),
  ('b2000001-0002-4000-8000-000000000002', NULL::uuid, 'STORAGE', 3200.00, 300.0, 0, 0),
  ('b2000001-0002-4000-8000-000000000002', NULL::uuid, 'EGRESS', 2200.00, 800.0, 0, 0)
) AS v(tid, mid, cat, base_amount, variance, base_reqs, base_tokens)
ON CONFLICT DO NOTHING;

-- Budgets
INSERT INTO federis_budgets (
  budget_id, name, tenant_id, cost_category, limit_inr, period, start_date, alert_thresholds, enabled, description
) VALUES
  (gen_random_uuid(), 'Platform Total Monthly', NULL, 'ALL', 2500000, 'MONTHLY',
   date_trunc('month', CURRENT_DATE)::date, ARRAY[50, 75, 90, 100], true,
   'Global platform budget across all tenants and categories'),
  (gen_random_uuid(), 'BankHQ Inference Budget', 'b2000001-0001-4000-8000-000000000001', 'INFERENCE', 400000, 'MONTHLY',
   date_trunc('month', CURRENT_DATE)::date, ARRAY[60, 80, 95], true,
   'Monthly inference cost cap for BankHQ tenant'),
  (gen_random_uuid(), 'GPU Compute Quarterly', NULL, 'COMPUTE', 1800000, 'QUARTERLY',
   date_trunc('quarter', CURRENT_DATE)::date, ARRAY[50, 75, 90], true,
   'Quarterly GPU compute budget across all tenants')
ON CONFLICT DO NOTHING;

-- Cost recommendations
INSERT INTO federis_cost_recommendations (
  recommendation_id, title, description, recommendation_type, cost_category,
  priority, status, estimated_savings_inr, implementation_effort,
  affected_resources, tenant_id, created_by_system
) VALUES
  (gen_random_uuid(),
   'Migrate low-latency embedding requests to spot GPU instances',
   'Analysis shows 62% of embedding requests have >200ms tolerance. Moving these to spot instances (A100 pool-b) would reduce GPU costs by ~35% for embedding workloads.',
   'RIGHT_SIZING', 'COMPUTE', 'HIGH', 'PENDING', 39340, 'MEDIUM',
   '["gpu-pool-embed-01", "gpu-pool-embed-02", "embedding-v3-india"]'::jsonb, NULL, true),
  (gen_random_uuid(),
   'Enable response caching for repeated RAG queries',
   'Top 1000 queries account for 28% of inference costs. Implementing a semantic cache with 85% similarity threshold would eliminate redundant LLM calls.',
   'CACHING', 'INFERENCE', 'HIGH', 'ACCEPTED', 249760, 'HIGH',
   '["gpt-4o-sovereign", "rag-pipeline-prod"]'::jsonb, NULL, true),
  (gen_random_uuid(),
   'Compress cold audit logs older than 90 days',
   'Audit logs older than 90 days are rarely accessed but consume 1.2 TB of hot storage. Moving to compressed cold tier would save INR 12,400/month.',
   'STORAGE_TIERING', 'STORAGE', 'MEDIUM', 'IMPLEMENTED', 12400, 'LOW',
   '["audit-vault-hot", "worm-archive"]'::jsonb, NULL, true),
  (gen_random_uuid(),
   'Right-size Llama 3 70B deployment from 4x A100 to 2x H100',
   'Current utilization on the 4x A100 cluster averages 38%. Migrating to 2x H100 provides equivalent throughput at 40% lower cost due to better memory bandwidth.',
   'RIGHT_SIZING', 'COMPUTE', 'MEDIUM', 'PENDING', 20400, 'HIGH',
   '["gpu-pool-llama-70b", "llama-3-70b-chat"]'::jsonb, NULL, true),
  (gen_random_uuid(),
   'Reduce egress by serving tenant-retail-03 from edge cache',
   'RetailMax India generates 45% of egress costs due to high-volume API responses. Edge caching in Mumbai and Chennai CDN would reduce egress by ~60%.',
   'CACHING', 'EGRESS', 'LOW', 'PENDING', 19200, 'MEDIUM',
   '["cdn-mum-01", "cdn-che-01", "tenant-retail-03"]'::jsonb, NULL, true)
ON CONFLICT DO NOTHING;

-- ============================================================
-- 10. ANOMALY DETECTION: DETECTORS
-- ============================================================

INSERT INTO federis_anomaly_detectors (
  detector_id, name, description, detector_type, engine, enabled,
  sensitivity, lookback_window_minutes, cooldown_minutes,
  warning_threshold, critical_threshold, min_sample_size,
  target_entities, tenant_id, last_triggered_at, alert_count, created_at, updated_at
) VALUES
  ('d0000001-0001-4000-8000-000000000001',
   'Unusual Login Pattern Detector',
   'Detects anomalous login patterns including impossible travel, unusual hours, and device fingerprint mismatches',
   'USER_BEHAVIOR', 'ML_BASED', true,
   0.85, 1440, 30, 0.70, 0.90, 50,
   ARRAY['all_users'], 'tenant_bankhq_demo',
   NOW() - INTERVAL '3 hours', 23,
   NOW() - INTERVAL '80 days', NOW() - INTERVAL '10 days'),

  ('d0000001-0002-4000-8000-000000000002',
   'Data Exfiltration Monitor',
   'Monitors for abnormal data download volumes, bulk API extractions, and unusual export patterns',
   'DATA_EXFILTRATION', 'STATISTICAL', true,
   0.92, 60, 15, 0.60, 0.85, 20,
   ARRAY['api_endpoints', 'data_exports'], 'tenant_bankhq_demo',
   NOW() - INTERVAL '14 hours', 7,
   NOW() - INTERVAL '75 days', NOW() - INTERVAL '14 days'),

  ('d0000001-0003-4000-8000-000000000003',
   'Model Drift Sentinel',
   'Tracks model output distribution shifts, prediction confidence degradation, and feature importance changes',
   'MODEL_DRIFT', 'ML_BASED', true,
   0.78, 10080, 360, 0.65, 0.80, 1000,
   ARRAY['gpt-4o-sovereign', 'mistral-7b-finetuned', 'embedding-v3'], 'tenant_bankhq_demo',
   NOW() - INTERVAL '2 days', 4,
   NOW() - INTERVAL '60 days', NOW() - INTERVAL '6 days'),

  ('d0000001-0004-4000-8000-000000000004',
   'API Latency Spike Detector',
   'Identifies sudden latency increases across inference endpoints using rolling percentile analysis',
   'LATENCY_SPIKE', 'STATISTICAL', true,
   0.80, 30, 10, 0.55, 0.75, 100,
   ARRAY['inference_gateway', 'embedding_service', 'rag_pipeline'], 'tenant_bankhq_demo',
   NOW() - INTERVAL '1 hour', 31,
   NOW() - INTERVAL '50 days', NOW() - INTERVAL '3 days'),

  ('d0000001-0005-4000-8000-000000000005',
   'Privilege Escalation Watcher',
   'Detects unusual access patterns that may indicate privilege escalation attempts or lateral movement',
   'ACCESS_PATTERN', 'BEHAVIORAL', true,
   0.95, 720, 5, 0.50, 0.70, 10,
   ARRAY['admin_roles', 'service_accounts'], 'tenant_bankhq_demo',
   NOW() - INTERVAL '5 hours', 12,
   NOW() - INTERVAL '100 days', NOW() - INTERVAL '9 days'),

  ('d0000001-0006-4000-8000-000000000006',
   'Request Volume Anomaly',
   'Monitors per-tenant API request volumes for sudden surges or drops indicative of abuse or outages',
   'VOLUME_ANOMALY', 'STATISTICAL', false,
   0.70, 180, 20, 0.60, 0.85, 500,
   ARRAY['tenant_apis'], 'tenant_bankhq_demo',
   NULL, 0,
   NOW() - INTERVAL '40 days', NOW() - INTERVAL '1 day')
ON CONFLICT (detector_id) DO NOTHING;

-- ============================================================
-- 11. ANOMALY DETECTION: ALERTS
-- ============================================================

INSERT INTO federis_anomaly_alerts (
  alert_id, detector_id, detector_name, detector_type, severity, status,
  title, description, confidence, affected_entities,
  root_cause_hypothesis, contributing_factors, related_event_count,
  metrics, detected_at, acknowledged_at, acknowledged_by, resolved_at, tenant_id
) VALUES
  ('a0000001-0001-4000-8000-000000000001',
   'd0000001-0001-4000-8000-000000000001', 'Impossible Travel - Service Account', 'USER_BEHAVIOR', 'HIGH', 'OPEN',
   'Impossible travel detected for user svc-analytics-prod',
   'Login from Mumbai (IN) followed by login from Frankfurt (DE) within 4 minutes. Confidence 0.94 based on historical geo-velocity.',
   0.94,
   '[{"entityType":"user","entityId":"usr-4829","role":"service-account"},{"entityType":"tenant","entityId":"tenant_bankhq_demo","role":"owner"}]'::jsonb,
   'Compromised service account credentials or VPN misconfiguration',
   ARRAY['New IP address', 'Geo-velocity violation', 'Off-hours access'], 12,
   '{"baselineValue":240,"observedValue":4,"deviationPercent":-98.3,"zScore":4.7}'::jsonb,
   NOW() - INTERVAL '3 hours', NULL, NULL, NULL, 'tenant_bankhq_demo'),

  ('a0000001-0002-4000-8000-000000000002',
   'd0000001-0002-4000-8000-000000000002', 'Mass Data Export', 'DATA_EXFILTRATION', 'CRITICAL', 'INVESTIGATING',
   'Bulk data export exceeds 3-sigma threshold',
   'User dev-team-lead exported 2.4 GB via /api/v1/datasets/export in 12 minutes. Normal daily export volume is 120 MB.',
   0.91,
   '[{"entityType":"user","entityId":"usr-1102","role":"developer"},{"entityType":"dataset","entityId":"ds-customer-profiles","role":"target"},{"entityType":"tenant","entityId":"tenant_bankhq_demo","role":"owner"}]'::jsonb,
   'Potential unauthorized data extraction or compromised developer account',
   ARRAY['Volume 20x baseline', 'PII dataset targeted', 'No prior export history'], 8,
   '{"baselineValue":120,"observedValue":2400,"deviationPercent":1900,"zScore":5.2}'::jsonb,
   NOW() - INTERVAL '14 hours', NOW() - INTERVAL '13 hours 45 minutes', 'security-ops-lead', NULL, 'tenant_bankhq_demo'),

  ('a0000001-0003-4000-8000-000000000003',
   'd0000001-0003-4000-8000-000000000003', 'Output Drift - Mistral', 'MODEL_DRIFT', 'MEDIUM', 'ACKNOWLEDGED',
   'Output distribution shift detected in mistral-7b-finetuned',
   'KL divergence between current output distribution and baseline exceeds threshold. Sentiment polarity has shifted 0.3 standard deviations negative.',
   0.76,
   '[{"entityType":"model","entityId":"mistral-7b-finetuned-v2.1","role":"drifted"},{"entityType":"tenant","entityId":"tenant_bankhq_demo","role":"consumer"}]'::jsonb,
   'Training data contamination or concept drift from changing user inputs',
   ARRAY['New input domain', 'Reduced confidence scores', 'Feature importance shift'], 45,
   '{"baselineValue":0.12,"observedValue":0.38,"deviationPercent":216.7,"zScore":3.1}'::jsonb,
   NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days' + INTERVAL '6 hours', 'ml-platform-eng', NULL, 'tenant_bankhq_demo'),

  ('a0000001-0004-4000-8000-000000000004',
   'd0000001-0004-4000-8000-000000000004', 'Inference Latency P99', 'LATENCY_SPIKE', 'HIGH', 'RESOLVED',
   'P99 latency spike on inference_gateway (Mumbai region)',
   'P99 latency jumped from 180ms to 2400ms over 3-minute window. Correlated with GPU memory pressure on node gpu-pool-07.',
   0.88,
   '[{"entityType":"service","entityId":"inference-gateway-mum-1","role":"degraded"},{"entityType":"node","entityId":"gpu-pool-07","role":"root-cause"}]'::jsonb,
   'GPU memory exhaustion due to concurrent large-context requests',
   ARRAY['GPU utilization at 98%', 'Context window overflow', 'No autoscaler response'], 156,
   '{"baselineValue":180,"observedValue":2400,"deviationPercent":1233.3,"zScore":6.8}'::jsonb,
   NOW() - INTERVAL '1 hour', NOW() - INTERVAL '57 minutes', 'platform-sre',
   NOW() - INTERVAL '40 minutes', 'tenant_bankhq_demo'),

  ('a0000001-0005-4000-8000-000000000005',
   'd0000001-0005-4000-8000-000000000005', 'Admin API Abuse', 'ACCESS_PATTERN', 'CRITICAL', 'OPEN',
   'Unusual admin API access from non-admin service account',
   'Service account svc-etl-pipeline attempted 14 admin-only endpoints within 2 minutes. Account has never accessed admin routes previously.',
   0.97,
   '[{"entityType":"service_account","entityId":"svc-etl-pipeline","role":"actor"},{"entityType":"tenant","entityId":"tenant_bankhq_demo","role":"target"}]'::jsonb,
   'Compromised service account attempting privilege escalation',
   ARRAY['Zero prior admin access', 'Rapid endpoint enumeration', 'After-hours activity'], 14,
   '{"baselineValue":0,"observedValue":14,"deviationPercent":9999,"zScore":8.2}'::jsonb,
   NOW() - INTERVAL '5 hours', NULL, NULL, NULL, 'tenant_bankhq_demo')
ON CONFLICT (alert_id) DO NOTHING;

-- ============================================================
-- 12. BACKUP SCHEDULES
-- ============================================================

ALTER TABLE federis_backup_schedules ALTER COLUMN name DROP NOT NULL, ALTER COLUMN target DROP NOT NULL, ALTER COLUMN frequency DROP NOT NULL;

INSERT INTO federis_backup_schedules (
  schedule_id, name, schedule_name, target_type, target_identifier, cron_schedule,
  retention_days, retention_count, enabled, backup_type, compression_enabled,
  encryption_enabled, last_run_at, next_run_at, consecutive_failures, tenant_id,
  metadata, created_at
) VALUES
  ('d0000001-0001-4000-8000-000000000001', 'Database Full Daily', 'Database Full Daily', 'database', 'federis-primary-db',
   '0 2 * * *', 90, 30, true, 'full', true, true,
   NOW() - INTERVAL '6 hours', NOW() + INTERVAL '18 hours', 0, 'tenant_bankhq_demo',
   '{"destination":{"type":"azure-blob","bucket":"federis-backups-in-central","path":"/backups/database/daily"}}'::jsonb,
   NOW() - INTERVAL '180 days'),

  ('d0000001-0002-4000-8000-000000000002', 'Configuration Hourly', 'Configuration Hourly', 'configuration', 'federis-config-store',
   '0 * * * *', 30, 720, true, 'incremental', true, true,
   NOW() - INTERVAL '45 minutes', NOW() + INTERVAL '15 minutes', 0, 'tenant_bankhq_demo',
   '{"destination":{"type":"azure-blob","bucket":"federis-backups-in-central","path":"/backups/config/hourly"}}'::jsonb,
   NOW() - INTERVAL '90 days'),

  ('d0000001-0003-4000-8000-000000000003', 'Secrets Vault Daily', 'Secrets Vault Daily', 'secrets', 'federis-vault',
   '0 3 * * *', 365, 365, true, 'full', false, true,
   NOW() - INTERVAL '21 hours', NOW() + INTERVAL '3 hours', 0, 'tenant_bankhq_demo',
   '{"destination":{"type":"azure-blob","bucket":"federis-secrets-backup","path":"/backups/secrets/daily"}}'::jsonb,
   NOW() - INTERVAL '365 days'),

  ('d0000001-0004-4000-8000-000000000004', 'Full System Weekly', 'Full System Weekly', 'full_system', 'federis-platform-all',
   '0 1 * * 0', 365, 52, true, 'full', true, true,
   NOW() - INTERVAL '3 days', NOW() + INTERVAL '4 days', 0, 'tenant_bankhq_demo',
   '{"destination":{"type":"azure-blob","bucket":"federis-backups-in-central","path":"/backups/full-system/weekly"}}'::jsonb,
   NOW() - INTERVAL '365 days'),

  ('d0000001-0005-4000-8000-000000000005', 'Audit Logs Daily', 'Audit Logs Daily', 'logs', 'federis-audit-logs',
   '0 4 * * *', 2555, 100, true, 'incremental', true, true,
   NOW() - INTERVAL '20 hours', NOW() + INTERVAL '4 hours', 0, 'tenant_bankhq_demo',
   '{"destination":{"type":"azure-blob","bucket":"federis-audit-archive","path":"/backups/audit-logs/daily"}}'::jsonb,
   NOW() - INTERVAL '180 days')
ON CONFLICT (schedule_id) DO NOTHING;

-- ============================================================
-- 13. BACKUP JOBS (recent history)
-- ============================================================

INSERT INTO federis_backup_jobs (
  job_id, target_type, target_identifier, status, started_at, completed_at,
  backup_size_mb, backup_location, compression_ratio, encryption_enabled,
  encryption_algorithm, checksum_algorithm, checksum_value,
  duration_seconds, schedule_id, tenant_id, triggered_by, metadata
)
SELECT
  gen_random_uuid(),
  (ARRAY['database','configuration','logs','full_system','secrets'])[1 + (n % 5)],
  (ARRAY['federis-primary-db','federis-config-store','federis-audit-logs','federis-platform-all','federis-vault'])[1 + (n % 5)],
  CASE WHEN n <= 12 THEN 'completed' WHEN n = 13 THEN 'running' WHEN n = 14 THEN 'verified' ELSE 'failed' END,
  NOW() - (n * INTERVAL '6 hours'),
  CASE WHEN n <= 12 OR n = 14 THEN NOW() - (n * INTERVAL '6 hours') + INTERVAL '25 minutes' ELSE NULL END,
  CASE WHEN n % 5 = 0 THEN 48000 WHEN n % 5 = 1 THEN 120 WHEN n % 5 = 2 THEN 850 WHEN n % 5 = 3 THEN 52000 ELSE 45 END,
  'azure-blob://federis-backups-in-central/backups/' || (ARRAY['database','config','audit-logs','full-system','secrets'])[1 + (n % 5)] || '/job-' || n,
  2.4,
  true,
  'AES-256-GCM',
  'SHA-256',
  encode(sha256(convert_to('backup-job-' || n || '-' || NOW()::text, 'UTF8')), 'hex'),
  CASE WHEN n <= 12 OR n = 14 THEN 1500 + (n * 60) ELSE NULL END,
  (ARRAY['d0000001-0001-4000-8000-000000000001','d0000001-0002-4000-8000-000000000002','d0000001-0005-4000-8000-000000000005','d0000001-0004-4000-8000-000000000004','d0000001-0003-4000-8000-000000000003'])[1 + (n % 5)]::uuid,
  'tenant_bankhq_demo',
  'system-scheduler',
  jsonb_build_object('type', (ARRAY['full','incremental','incremental','full','full'])[1 + (n % 5)], 'priority', 'normal')
FROM generate_series(1, 15) AS n;

-- ============================================================
-- 14. DR DRILLS (demo history)
-- ============================================================

INSERT INTO federis_dr_drills (
  drill_id, drill_name, drill_type, target_component, scheduled_at,
  started_at, completed_at, duration_seconds, status,
  rto_target_minutes, rto_actual_minutes, rpo_target_minutes, rpo_actual_minutes,
  rto_measured_seconds, rpo_measured_seconds, success, success_rate,
  operator, tenant_id, metadata, created_at
) VALUES
  ('dr-demo-001', 'Q2 Full Failover Drill', 'failover', 'federis-platform-all',
   NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days' + INTERVAL '5 minutes',
   NOW() - INTERVAL '7 days' + INTERVAL '32 minutes', 1620,
   'PASSED', 30, 27, 15, 8, 1620, 480, true, 99.2,
   'r.mehta', 'tenant_bankhq_demo',
   '{"scenario":{"name":"Primary Region Failure","description":"Simulated IN-Central AZ failure with full platform recovery to IN-South","failureMode":"region-outage","severity":"critical"}}'::jsonb,
   NOW() - INTERVAL '7 days'),

  ('dr-demo-002', 'Database Restore Validation', 'restore', 'federis-primary-db',
   NOW() - INTERVAL '14 days', NOW() - INTERVAL '14 days' + INTERVAL '3 minutes',
   NOW() - INTERVAL '14 days' + INTERVAL '18 minutes', 900,
   'PASSED', 30, 15, 15, 5, 900, 300, true, 100.0,
   'devops-66696eb0', 'tenant_bankhq_demo',
   '{"scenario":{"name":"Point-in-Time Database Recovery","description":"Restore PostgreSQL to 5-minute RPO from Azure Blob WAL archive","failureMode":"database-corruption","severity":"high"}}'::jsonb,
   NOW() - INTERVAL '14 days'),

  ('dr-demo-003', 'Chaos Engineering - Network Partition', 'network_partition', 'federis-mesh',
   NOW() - INTERVAL '21 days', NOW() - INTERVAL '21 days' + INTERVAL '2 minutes',
   NOW() - INTERVAL '21 days' + INTERVAL '45 minutes', 2580,
   'PASSED', 30, 28, 15, 12, 1680, 720, true, 97.5,
   'k.nair', 'tenant_bankhq_demo',
   '{"scenario":{"name":"Cross-AZ Network Partition","description":"Simulated network split between inference and storage tiers to validate circuit breakers","failureMode":"network-partition","severity":"high"}}'::jsonb,
   NOW() - INTERVAL '21 days'),

  ('dr-demo-004', 'Ransomware Recovery Drill', 'data_corruption', 'federis-platform-all',
   NOW() - INTERVAL '30 days', NOW() - INTERVAL '30 days' + INTERVAL '10 minutes',
   NOW() - INTERVAL '30 days' + INTERVAL '55 minutes', 2700,
   'PASSED', 60, 45, 15, 10, 2700, 600, true, 98.8,
   'a.sharma', 'tenant_bankhq_demo',
   '{"scenario":{"name":"Ransomware Simulation","description":"Full platform recovery from immutable backup after simulated encryption attack on primary storage","failureMode":"ransomware-attack","severity":"critical"}}'::jsonb,
   NOW() - INTERVAL '30 days')
ON CONFLICT (drill_id) DO NOTHING;
