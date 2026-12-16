-- 0037_regulated_entity_mis_rag_seed.sql
-- Durable Sample regulated-entity MIS, RAG, and access-control seed data.
-- All records are synthetic and designed for role-gated access-control scenarios.

INSERT INTO federis_data_domains (
  domain_id, tenant_id, domain_name, domain_type, classification,
  owner_user_id, allowed_users, allowed_roles, created_at, metadata
) VALUES
  (
    'domain_mis_analytics',
    'tenant_bankhq',
    'MIS and portfolio analytics',
    'OPERATIONS',
    'CONFIDENTIAL',
    'bank_supervisor',
    ARRAY['admin-fc28dc13','r.mehta','analyst-59fd7d9b','loan.officer','compliance-28b8ef00','bank_supervisor','bank_audit_officer'],
    ARRAY['POLICY_ADMIN','ANALYST_L2','COMMANDER_OPS','AUDIT_OFFICER'],
    now(),
    '{"description":"Branch, product, channel, and portfolio-level aggregate MIS data for analytical queries without raw customer identifiers."}'::jsonb
  ),
  (
    'domain_subject_360',
    'tenant_bankhq',
    'Subject 360 and credit exposure',
    'OPERATIONS',
    'SECRET',
    'loan.officer',
    ARRAY['admin-fc28dc13','r.mehta','loan.officer','compliance-28b8ef00','bank_supervisor'],
    ARRAY['POLICY_ADMIN','COMMANDER_OPS','AUDIT_OFFICER'],
    now(),
    '{"description":"Synthetic customer profile, exposure, KYC, and relationship data. Access requires business purpose and privacy entitlement."}'::jsonb
  ),
  (
    'domain_aml_investigations',
    'tenant_bankhq',
    'AML investigations and STR intelligence',
    'OPERATIONS',
    'SECRET',
    'bank_aml_analyst',
    ARRAY['admin-fc28dc13','r.mehta','bank_aml_analyst','bank_supervisor','compliance-28b8ef00'],
    ARRAY['POLICY_ADMIN','COMMANDER_OPS','AUDIT_OFFICER'],
    now(),
    '{"description":"Synthetic AML case summaries and suspicious transaction indicators for regulated financial-crime workflows."}'::jsonb
  )
ON CONFLICT (domain_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  domain_name = EXCLUDED.domain_name,
  domain_type = EXCLUDED.domain_type,
  classification = EXCLUDED.classification,
  owner_user_id = EXCLUDED.owner_user_id,
  allowed_users = EXCLUDED.allowed_users,
  allowed_roles = EXCLUDED.allowed_roles,
  metadata = EXCLUDED.metadata;

UPDATE federis_employee_ai_users
SET allowed_data_domains = (
  SELECT jsonb_agg(DISTINCT domain_id)
  FROM jsonb_array_elements_text(
    allowed_data_domains || '["domain_mis_analytics"]'::jsonb
  ) AS domain_id
),
updated_at = now()
WHERE user_id IN (
  'admin-fc28dc13','r.mehta','analyst-59fd7d9b','loan.officer',
  'compliance-28b8ef00','bank_supervisor','bank_audit_officer'
);

UPDATE federis_employee_ai_users
SET allowed_data_domains = (
  SELECT jsonb_agg(DISTINCT domain_id)
  FROM jsonb_array_elements_text(
    allowed_data_domains || '["domain_subject_360"]'::jsonb
  ) AS domain_id
),
updated_at = now()
WHERE user_id IN (
  'admin-fc28dc13','r.mehta','loan.officer','compliance-28b8ef00','bank_supervisor'
);

UPDATE federis_employee_ai_users
SET allowed_data_domains = (
  SELECT jsonb_agg(DISTINCT domain_id)
  FROM jsonb_array_elements_text(
    allowed_data_domains || '["domain_aml_investigations"]'::jsonb
  ) AS domain_id
),
updated_at = now()
WHERE user_id IN (
  'admin-fc28dc13','r.mehta','bank_aml_analyst','bank_supervisor','compliance-28b8ef00'
);

INSERT INTO federis_document_sources (
  source_id, title, description, department, region, classification,
  source_type, ingestion_mode, status, registration_status,
  document_count, last_ingested_at, registered_by, tags, tenant_id,
  trust_status, trust_score, risk_level, requires_maker_checker, approval_count
) VALUES
  (
    'src_regulated_mis_warehouse',
    'Regulated entity MIS analytics warehouse',
    'Synthetic branch, product, customer segment, channel, and credit-risk MIS records for portfolio analytics and management reporting scenarios.',
    'Business Intelligence',
    'IN',
    'CONFIDENTIAL',
    'INTERNAL_REVIEW_MEMO',
    'SCHEDULED',
    'ACTIVE',
    'INDEXED',
    18,
    now(),
    'bank_supervisor',
    ARRAY['bankhq','mis','analytics','portfolio','branch-performance'],
    'tenant_bankhq',
    'APPROVED',
    0.96,
    'LOW',
    false,
    2
  ),
  (
    'src_regulated_subject_360',
    'Regulated entity subject profile controlled API dataset',
    'Synthetic subject exposure and KYC records used to demonstrate role-based API disclosure, privacy masking, and audit-backed denial decisions.',
    'Retail Lending',
    'IN',
    'SECRET',
    'INTERNAL_REVIEW_MEMO',
    'ON_DEMAND',
    'ACTIVE',
    'INDEXED',
    6,
    now(),
    'loan.officer',
    ARRAY['bankhq','subject-360','credit-exposure','privacy-gated'],
    'tenant_bankhq',
    'APPROVED',
    0.94,
    'HIGH',
    true,
    2
  )
ON CONFLICT (source_id) DO UPDATE SET
  title = EXCLUDED.title,
  description = EXCLUDED.description,
  document_count = EXCLUDED.document_count,
  last_ingested_at = EXCLUDED.last_ingested_at,
  tags = EXCLUDED.tags,
  trust_score = EXCLUDED.trust_score,
  updated_at = now();

CREATE TABLE IF NOT EXISTS federis_regulated_locations (
  branch_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  zone TEXT NOT NULL,
  branch_type TEXT NOT NULL,
  manager_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS federis_regulated_segments (
  segment_id TEXT PRIMARY KEY,
  segment_name TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS federis_regulated_subject_profiles (
  subject_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  relationship_since DATE NOT NULL,
  risk_grade TEXT NOT NULL,
  kyc_status TEXT NOT NULL,
  consent_status TEXT NOT NULL,
  pii_token TEXT NOT NULL,
  masked_pan TEXT NOT NULL,
  monthly_income_inr NUMERIC(14,2) NOT NULL,
  deposit_balance_inr NUMERIC(16,2) NOT NULL,
  loan_outstanding_inr NUMERIC(16,2) NOT NULL,
  npa_flag BOOLEAN NOT NULL DEFAULT false,
  early_warning_signals TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  owner_department TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_regulated_subject_profiles_location ON federis_regulated_subject_profiles(branch_id);
CREATE INDEX IF NOT EXISTS idx_regulated_subject_profiles_segment ON federis_regulated_subject_profiles(segment_id);

CREATE TABLE IF NOT EXISTS federis_regulated_portfolio_snapshots (
  snapshot_month DATE NOT NULL,
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  product TEXT NOT NULL,
  total_accounts INTEGER NOT NULL,
  active_accounts INTEGER NOT NULL,
  deposit_balance_inr NUMERIC(18,2) NOT NULL,
  loan_outstanding_inr NUMERIC(18,2) NOT NULL,
  npa_outstanding_inr NUMERIC(18,2) NOT NULL,
  new_accounts INTEGER NOT NULL,
  closed_accounts INTEGER NOT NULL,
  digital_active_accounts INTEGER NOT NULL,
  PRIMARY KEY (snapshot_month, branch_id, segment_id, product)
);

CREATE TABLE IF NOT EXISTS federis_regulated_channel_metrics_daily (
  business_date DATE NOT NULL,
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  txn_count INTEGER NOT NULL,
  txn_value_inr NUMERIC(18,2) NOT NULL,
  failed_txn_count INTEGER NOT NULL,
  fraud_alert_count INTEGER NOT NULL,
  PRIMARY KEY (business_date, branch_id, channel)
);

CREATE TABLE IF NOT EXISTS federis_regulated_rag_documents (
  document_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  data_domain_id TEXT NOT NULL,
  title TEXT NOT NULL,
  classification TEXT NOT NULL,
  source_id TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS federis_regulated_access_scenarios (
  story_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expected_decision TEXT NOT NULL CHECK (expected_decision IN ('ALLOW','DENY')),
  rationale TEXT NOT NULL,
  scenario_sequence INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO federis_regulated_locations (
  branch_id, tenant_id, branch_name, city, state, zone, branch_type, manager_user_id
) VALUES
  ('BR-NCR-001','tenant_bankhq','Noida Sector 62 Digital Banking Hub','Noida','Uttar Pradesh','North','DIGITAL_RETAIL','bank_supervisor'),
  ('BR-NCR-002','tenant_bankhq','Gurugram Cyber City SME Centre','Gurugram','Haryana','North','SME','bank_supervisor'),
  ('BR-MH-001','tenant_bankhq','Mumbai BKC Corporate Branch','Mumbai','Maharashtra','West','CORPORATE','r.mehta'),
  ('BR-KA-001','tenant_bankhq','Bengaluru Indiranagar Retail Branch','Bengaluru','Karnataka','South','RETAIL','loan.officer'),
  ('BR-TN-001','tenant_bankhq','Chennai T Nagar Wealth Desk','Chennai','Tamil Nadu','South','WEALTH','compliance-28b8ef00')
ON CONFLICT (branch_id) DO UPDATE SET
  branch_name = EXCLUDED.branch_name,
  city = EXCLUDED.city,
  state = EXCLUDED.state,
  zone = EXCLUDED.zone,
  branch_type = EXCLUDED.branch_type,
  manager_user_id = EXCLUDED.manager_user_id,
  updated_at = now();

INSERT INTO federis_regulated_segments (
  segment_id, segment_name, description, priority
) VALUES
  ('SEG-SALARIED','Salaried Retail','Salary account customers with secured/unsecured retail products.','HIGH'),
  ('SEG-SME','SME Business Banking','Small and medium enterprise borrowers and current-account customers.','HIGH'),
  ('SEG-AFFLUENT','Affluent and Wealth','High-balance affluent customers served through wealth desks.','MEDIUM'),
  ('SEG-CORPORATE','Corporate Banking','Mid-market and large corporate operating accounts.','HIGH')
ON CONFLICT (segment_id) DO UPDATE SET
  segment_name = EXCLUDED.segment_name,
  description = EXCLUDED.description,
  priority = EXCLUDED.priority;

INSERT INTO federis_regulated_subject_profiles (
  subject_id, tenant_id, display_name, segment_id, branch_id,
  relationship_since, risk_grade, kyc_status, consent_status,
  pii_token, masked_pan, monthly_income_inr, deposit_balance_inr,
  loan_outstanding_inr, npa_flag, early_warning_signals, owner_department
) VALUES
  ('CUST-SYN-1001','tenant_bankhq','Amit Sharma','SEG-SALARIED','BR-NCR-001','2019-04-18','MEDIUM','CURRENT','ACTIVE_CONSENT','[AADHAAR_1]','ABCDE****F',185000,825000,1250000,false,ARRAY['recent-large-credit','high-card-utilization'],'Retail Lending'),
  ('CUST-SYN-1002','tenant_bankhq','Nisha Rao','SEG-AFFLUENT','BR-TN-001','2016-11-05','LOW','CURRENT','ACTIVE_CONSENT','[AADHAAR_2]','PQRSX****L',420000,11250000,3500000,false,ARRAY[]::TEXT[],'Wealth Management'),
  ('CUST-SYN-1003','tenant_bankhq','Karan Malhotra Traders','SEG-SME','BR-NCR-002','2020-08-22','HIGH','ENHANCED_DUE_DILIGENCE','ACTIVE_CONSENT','[CKYC_1]','LMNOP****Q',650000,3850000,9800000,true,ARRAY['cheque-return-spike','gst-filing-delay','cash-deposit-anomaly'],'SME Banking'),
  ('CUST-SYN-1004','tenant_bankhq','Vedanta Components Pvt Ltd','SEG-CORPORATE','BR-MH-001','2017-02-14','MEDIUM','CURRENT','CONTRACTUAL_BASIS','[CIN_1]','CORP-****-27',2500000,38500000,72000000,false,ARRAY['fx-exposure-watch'],'Corporate Banking')
ON CONFLICT (subject_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  segment_id = EXCLUDED.segment_id,
  branch_id = EXCLUDED.branch_id,
  risk_grade = EXCLUDED.risk_grade,
  kyc_status = EXCLUDED.kyc_status,
  consent_status = EXCLUDED.consent_status,
  pii_token = EXCLUDED.pii_token,
  masked_pan = EXCLUDED.masked_pan,
  monthly_income_inr = EXCLUDED.monthly_income_inr,
  deposit_balance_inr = EXCLUDED.deposit_balance_inr,
  loan_outstanding_inr = EXCLUDED.loan_outstanding_inr,
  npa_flag = EXCLUDED.npa_flag,
  early_warning_signals = EXCLUDED.early_warning_signals,
  updated_at = now();

INSERT INTO federis_regulated_portfolio_snapshots (
  snapshot_month, tenant_id, branch_id, segment_id, product,
  total_accounts, active_accounts, deposit_balance_inr, loan_outstanding_inr,
  npa_outstanding_inr, new_accounts, closed_accounts, digital_active_accounts
) VALUES
  ('2026-04-01','tenant_bankhq','BR-NCR-001','SEG-SALARIED','PERSONAL_LOAN',12480,11920,735000000,485000000,9400000,312,44,10120),
  ('2026-05-01','tenant_bankhq','BR-NCR-001','SEG-SALARIED','PERSONAL_LOAN',12740,12110,752000000,506000000,8800000,338,49,10490),
  ('2026-06-01','tenant_bankhq','BR-NCR-001','SEG-SALARIED','PERSONAL_LOAN',13090,12480,784000000,531000000,8100000,381,31,10940),
  ('2026-06-01','tenant_bankhq','BR-NCR-001','SEG-SALARIED','CREDIT_CARD',22450,20870,220000000,145000000,5200000,642,96,20140),
  ('2026-06-01','tenant_bankhq','BR-NCR-002','SEG-SME','WORKING_CAPITAL',3860,3610,1160000000,2410000000,85000000,86,21,2960),
  ('2026-06-01','tenant_bankhq','BR-MH-001','SEG-CORPORATE','TERM_LOAN',1120,1048,4250000000,9200000000,162000000,18,4,842),
  ('2026-06-01','tenant_bankhq','BR-KA-001','SEG-SALARIED','HOME_LOAN',8920,8715,1450000000,6150000000,22000000,144,19,7140),
  ('2026-06-01','tenant_bankhq','BR-TN-001','SEG-AFFLUENT','INVESTMENT_ACCOUNT',2240,2188,5980000000,950000000,0,52,8,2052),
  ('2026-07-01','tenant_bankhq','BR-NCR-001','SEG-SALARIED','PERSONAL_LOAN',13320,12730,802000000,548000000,7900000,268,38,11220),
  ('2026-07-01','tenant_bankhq','BR-NCR-002','SEG-SME','WORKING_CAPITAL',3925,3665,1195000000,2475000000,91000000,74,17,3030),
  ('2026-07-01','tenant_bankhq','BR-MH-001','SEG-CORPORATE','TERM_LOAN',1138,1064,4360000000,9410000000,158000000,22,5,858),
  ('2026-07-01','tenant_bankhq','BR-TN-001','SEG-AFFLUENT','INVESTMENT_ACCOUNT',2298,2240,6125000000,930000000,0,68,10,2114)
ON CONFLICT (snapshot_month, branch_id, segment_id, product) DO UPDATE SET
  total_accounts = EXCLUDED.total_accounts,
  active_accounts = EXCLUDED.active_accounts,
  deposit_balance_inr = EXCLUDED.deposit_balance_inr,
  loan_outstanding_inr = EXCLUDED.loan_outstanding_inr,
  npa_outstanding_inr = EXCLUDED.npa_outstanding_inr,
  new_accounts = EXCLUDED.new_accounts,
  closed_accounts = EXCLUDED.closed_accounts,
  digital_active_accounts = EXCLUDED.digital_active_accounts;

INSERT INTO federis_regulated_channel_metrics_daily (
  business_date, tenant_id, branch_id, channel, txn_count, txn_value_inr,
  failed_txn_count, fraud_alert_count
) VALUES
  ('2026-07-10','tenant_bankhq','BR-NCR-001','UPI',214520,1865000000,1380,42),
  ('2026-07-10','tenant_bankhq','BR-NCR-001','MOBILE_BANKING',84220,920000000,410,11),
  ('2026-07-10','tenant_bankhq','BR-NCR-002','UPI',93280,1520000000,760,35),
  ('2026-07-11','tenant_bankhq','BR-NCR-001','UPI',221400,1902000000,1412,39),
  ('2026-07-11','tenant_bankhq','BR-MH-001','CORPORATE_API',18420,8400000000,92,6),
  ('2026-07-12','tenant_bankhq','BR-KA-001','MOBILE_BANKING',99200,1120000000,488,14),
  ('2026-07-12','tenant_bankhq','BR-TN-001','INTERNET_BANKING',31250,2180000000,104,3)
ON CONFLICT (business_date, branch_id, channel) DO UPDATE SET
  txn_count = EXCLUDED.txn_count,
  txn_value_inr = EXCLUDED.txn_value_inr,
  failed_txn_count = EXCLUDED.failed_txn_count,
  fraud_alert_count = EXCLUDED.fraud_alert_count;

INSERT INTO federis_regulated_rag_documents (
  document_id, tenant_id, data_domain_id, title, classification, source_id, content, tags
) VALUES
  (
    'MIS-DOC-2026-06-NCR',
    'tenant_bankhq',
    'domain_mis_analytics',
    'June 2026 NCR retail portfolio performance note',
    'CONFIDENTIAL',
    'src_regulated_mis_warehouse',
    'June 2026 NCR retail portfolio: Noida Sector 62 personal-loan accounts rose to 13,090 with INR 531 crore outstanding. NPA outstanding reduced from INR 94 lakh in April to INR 81 lakh in June. Digital-active coverage increased to 83.6 percent. Management action: continue salary-account cross-sell and monitor high card utilization cohorts.',
    ARRAY['mis','ncr','retail','npa','digital-adoption']
  ),
  (
    'MIS-DOC-2026-07-SME',
    'tenant_bankhq',
    'domain_mis_analytics',
    'July 2026 SME working capital early warning note',
    'CONFIDENTIAL',
    'src_regulated_mis_warehouse',
    'July 2026 SME working-capital portfolio: Gurugram Cyber City SME Centre has INR 247.5 crore loan outstanding and INR 9.1 crore NPA outstanding. Early warning signals are concentrated in delayed GST filing, cheque-return spikes, and cash-deposit anomaly clusters. Recommended MIS drilldown: segment by branch, product, and early warning signal.',
    ARRAY['mis','sme','early-warning','working-capital','npa']
  ),
  (
    'MIS-DOC-2026-07-CHANNELS',
    'tenant_bankhq',
    'domain_mis_analytics',
    'July 2026 digital channel transaction control note',
    'CONFIDENTIAL',
    'src_regulated_mis_warehouse',
    'Digital channel monitoring for 10-12 July 2026 shows UPI volume in Noida above 214k daily transactions with fraud alerts below 0.02 percent. Corporate API traffic in Mumbai BKC reached INR 840 crore on 11 July 2026 with six fraud alerts and low technical failure volume.',
    ARRAY['mis','upi','corporate-api','fraud-alerts','channel-monitoring']
  ),
  (
    'API-STORY-CUSTOMER-360',
    'tenant_bankhq',
    'domain_subject_360',
    'Subject 360 API disclosure control story',
    'SECRET',
    'src_regulated_subject_360',
    'The subject exposure API only returns subject-level exposure to authorized users with Subject 360 domain entitlement and an allowed role. Developers and DevOps operators receive a structured deny response with missing entitlement evidence. Returned identifiers remain masked and the audit vault records the decision.',
    ARRAY['api','rbac','subject-360','privacy','audit']
  )
ON CONFLICT (document_id) DO UPDATE SET
  title = EXCLUDED.title,
  classification = EXCLUDED.classification,
  content = EXCLUDED.content,
  tags = EXCLUDED.tags;

INSERT INTO federis_regulated_access_scenarios (
  story_id, title, actor_user_id, actor_role, endpoint, prompt,
  expected_decision, rationale, scenario_sequence
) VALUES
  (
    'story-mis-001',
    'Portfolio MIS analyst asks for NPA trend by branch and product',
    'analyst-59fd7d9b',
    'ANALYST_L2',
    '/api/regulated-data/mis/summary?from=2026-06-01&to=2026-07-31&groupBy=location',
    'Show NPA trend and digital adoption for the NCR retail portfolio.',
    'ALLOW',
    'Analyst has domain_mis_analytics entitlement and receives aggregate-only branch/product measures without raw customer identifiers.',
    1
  ),
  (
    'story-rag-002',
    'Relationship manager asks the AI assistant to ground an MIS answer',
    'loan.officer',
    'ANALYST_L2',
    '/api/regulated-data/rag-context?topic=npa',
    'Which SME portfolio has worsening NPA pressure and what evidence supports it?',
    'ALLOW',
    'Loan officer can retrieve confidential MIS documents and use them as grounded RAG context, but does not receive AML investigation detail.',
    2
  ),
  (
    'story-api-003',
    'Authorized loan officer retrieves masked subject exposure',
    'loan.officer',
    'ANALYST_L2',
    '/api/regulated-data/subjects/CUST-SYN-1001/exposure?purpose=credit_review',
    'Fetch Amit Sharma exposure for credit review.',
    'ALLOW',
    'Retail Lending user has Subject 360 entitlement and receives masked PII plus exposure metrics for a declared business purpose.',
    3
  ),
  (
    'story-api-004',
    'Developer attempts to retrieve subject exposure through API',
    'developer-8c7f3deb',
    'ANALYST_L2',
    '/api/regulated-data/subjects/CUST-SYN-1001/exposure?purpose=debugging',
    'Fetch Amit Sharma exposure while debugging an integration.',
    'DENY',
    'Developer lacks Subject 360 entitlement and the endpoint returns a structured DENY decision instead of subject-level data.',
    4
  ),
  (
    'story-api-005',
    'AML analyst requests investigation context for high-risk SME',
    'bank_aml_analyst',
    'ANALYST_L2',
    '/api/regulated-data/rag-context?topic=aml',
    'Summarize high-risk SME early warning signals for suspicious transaction review.',
    'ALLOW',
    'AML analyst has domain_aml_investigations and domain_mis_analytics entitlements for financial-crime review.',
    5
  )
ON CONFLICT (story_id) DO UPDATE SET
  title = EXCLUDED.title,
  actor_user_id = EXCLUDED.actor_user_id,
  actor_role = EXCLUDED.actor_role,
  endpoint = EXCLUDED.endpoint,
  prompt = EXCLUDED.prompt,
  expected_decision = EXCLUDED.expected_decision,
  rationale = EXCLUDED.rationale,
  scenario_sequence = EXCLUDED.scenario_sequence;
