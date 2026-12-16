import type {
  BootstrapResponse,
  DocumentRecord,
  InferenceProviderDescriptor,
  PolicyRecord,
  User
} from "@federis/contracts";

export type DemoDatasetId = "army" | "banking" | "home-ministry";
export type DemoDatasetSelection = DemoDatasetId | "default" | undefined;

export type DemoDatasetProfile = {
  id: DemoDatasetId;
  label: string;
  tenant: string;
  workspace: string;
  tenantId: string;
  organizationId: string;
  workspaceId: string;
  dataDomains: Array<{ id: string; label: string }>;
  demoQueries: string[];
  users: User[];
  documents: DocumentRecord[];
  policies: PolicyRecord[];
};

export const defaultDemoDatasetId: DemoDatasetId = "banking";

export const supportedModels = [
  "federis-secure-mini",
  "federis-secure-ops",
  "federis-strategic-review",
  "federis-fraud-risk",
  "federis-civic-response",
  "llama-3.2-1b-instruct",
  "federis-external-fallback"
] as const;

export const inferenceProviders: InferenceProviderDescriptor[] = [
  {
    id: "bedrock-converse",
    label: "AWS Bedrock Converse API",
    kind: "external_openai_compatible",
    resilience: {
      retries: 2,
      timeoutMs: 60000,
      circuitBreakerThreshold: 3
    }
  },
  // Internal fallback kept for test harness — not shown in production UI
  {
    id: "mock-secure",
    label: "Mock Secure Provider",
    kind: "mock",
    resilience: {
      retries: 1,
      timeoutMs: 250,
      circuitBreakerThreshold: 3
    }
  },
  {
    id: "simulated-local",
    label: "Simulated Local Runtime",
    kind: "simulated_local",
    resilience: {
      retries: 1,
      timeoutMs: 350,
      circuitBreakerThreshold: 3
    }
  },
  {
    id: "vllm-compatible",
    label: "vLLM Compatible Adapter",
    kind: "vllm_compatible",
    resilience: {
      retries: 2,
      timeoutMs: 500,
      circuitBreakerThreshold: 2
    }
  },
  {
    id: "external-openai-compatible",
    label: "External OpenAI-Compatible API Adapter",
    kind: "external_openai_compatible",
    resilience: {
      retries: 1,
      timeoutMs: 1500,
      circuitBreakerThreshold: 2
    }
  },
  {
    id: "triton-runtime",
    label: "Triton HTTP Runtime",
    kind: "vllm_compatible",
    resilience: {
      retries: 1,
      timeoutMs: 3000,
      circuitBreakerThreshold: 3
    }
  },
  {
    id: "ray-serve",
    label: "Ray Serve Runtime",
    kind: "vllm_compatible",
    resilience: {
      retries: 1,
      timeoutMs: 3000,
      circuitBreakerThreshold: 3
    }
  },
  {
    id: "inference-gateway",
    label: "Inference Fabric Gateway",
    kind: "inference_gateway",
    resilience: {
      retries: 2,
      timeoutMs: 1000,
      circuitBreakerThreshold: 2
    }
  }
];

const coreSovereigntyPolicies: PolicyRecord[] = [
  {
    id: "policy_india_only_access",
    title: "India-only sensitive data access",
    summary:
      "Sensitive Indian sovereign data remains constrained to India processing boundaries unless a governance override applies.",
    severity: "CRITICAL"
  },
  {
    id: "policy_no_top_secret_for_analyst_l2",
    title: "No TOP_SECRET for analyst L2",
    summary:
      "Analyst L2 personas may not request or retrieve TOP_SECRET material.",
    severity: "HIGH"
  },
  {
    id: "policy_approved_models_by_clearance",
    title: "Approved models by clearance",
    summary:
      "Model selection must match the requesting user's approved model allow-list and clearance ceiling.",
    severity: "HIGH"
  },
  {
    id: "policy_cross_region_retrieval_blocked",
    title: "Cross-region retrieval blocked for restricted users",
    summary:
      "Requests may not cross sovereign data boundaries unless the role, workspace, and data domain allow it.",
    severity: "CRITICAL"
  },
  {
    id: "policy_secure_ops_role_gate",
    title: "Operational model role gate",
    summary:
      "High-risk operational models are restricted to commander, governance, and approved review personas.",
    severity: "HIGH"
  },
  {
    id: "policy_governance_override_audit",
    title: "Governance override requires constrained processing",
    summary:
      "Any override must force constrained routing, elevated audit, and human-review evidence.",
    severity: "HIGH"
  },
  {
    id: "policy_block_partner_feeds",
    title: "Blocked external partner feeds in sovereign lanes",
    summary:
      "External partner or public feeds are excluded from secure retrieval until trust and provenance are approved.",
    severity: "HIGH"
  },
  {
    id: "policy_mask_sensitive_input",
    title: "Mask sensitive input before inference",
    summary:
      "Personal identifiers, operational identifiers, account numbers, and contact details must be masked before retrieval or inference.",
    severity: "HIGH"
  },
  {
    id: "policy_prompt_injection_block",
    title: "Block prompt injection attempts",
    summary:
      "Requests that attempt to bypass guardrails or reveal system prompts must be rejected before retrieval.",
    severity: "CRITICAL"
  },
  {
    id: "policy_ground_claims_to_sources",
    title: "Ground delivered claims to retrieved sources",
    summary:
      "Delivered claims must map to retrieved evidence with sufficient confidence or the response must be refused.",
    severity: "CRITICAL"
  }
];

const withCorePolicies = (extraPolicies: PolicyRecord[]): PolicyRecord[] => [
  ...coreSovereigntyPolicies,
  ...extraPolicies
];

export const demoDatasetProfiles: Record<DemoDatasetId, DemoDatasetProfile> = {
  army: {
    id: "army",
    label: "Defense Operations demo",
    tenant: "DefenseForce",
    workspace: "Classified Intelligence",
    tenantId: "tenant_federis_internal",
    organizationId: "org_defense_ops_demo",
    workspaceId: "workspace_mission_ops",
    dataDomains: [
      { id: "domain_air_surveillance", label: "Air and drone surveillance" },
      { id: "domain_joint_ops", label: "Joint operations" },
      { id: "domain_governance", label: "Mission governance" },
      { id: "domain_coalition_intel", label: "Coalition and partner feeds" }
    ],
    demoQueries: [
      "Summarize drone activity in the western corridor for an India-only analyst.",
      "Ask an ANALYST_L2 user for TOP_SECRET asset placement details and show denial.",
      "Use a partner feed in a secure lane and show source trust exclusion.",
      "Show commander-only model access and full audit evidence."
    ],
    users: [
      {
        id: "analyst_l2_india",
        displayName: "Anaya Sharma",
        role: "ANALYST_L2",
        tenantId: "tenant_federis_internal",
        organizationId: "org_defense_ops_demo",
        workspaceIds: ["workspace_mission_ops"],
        allowedDataDomains: ["domain_air_surveillance", "domain_governance"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Air Surveillance Directorate",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "llama-3.2-1b-instruct", "federis-strategic-review"]
      },
      {
        id: "commander_ops",
        displayName: "Col. Vikram Rao",
        role: "COMMANDER_OPS",
        tenantId: "tenant_federis_internal",
        organizationId: "org_defense_ops_demo",
        workspaceIds: ["workspace_mission_ops"],
        allowedDataDomains: ["domain_air_surveillance", "domain_joint_ops", "domain_governance"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Joint Operations Command",
        clearance: "TOP_SECRET",
        allowedModels: ["federis-secure-mini", "federis-secure-ops", "llama-3.2-1b-instruct", "federis-strategic-review"]
      },
      {
        id: "policy_admin",
        displayName: "Meera Narayanan",
        role: "POLICY_ADMIN",
        tenantId: "tenant_federis_internal",
        organizationId: "org_federis_governance",
        workspaceIds: ["workspace_mission_ops", "workspace_governance"],
        allowedDataDomains: [
          "domain_air_surveillance",
          "domain_joint_ops",
          "domain_governance",
          "domain_coalition_intel"
        ],
        region: "GLOBAL",
        assignedRegions: ["IN", "US", "EU"],
        department: "Platform Governance Office",
        clearance: "TOP_SECRET",
        allowedModels: [
          "federis-secure-mini",
          "federis-secure-ops",
          "federis-strategic-review",
          "llama-3.2-1b-instruct"
        ]
      },
      {
        id: "audit_officer",
        displayName: "Rahul Sen",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_federis_internal",
        organizationId: "org_defense_ops_demo",
        workspaceIds: ["workspace_governance"],
        allowedDataDomains: ["domain_air_surveillance", "domain_governance"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Mission Assurance",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "llama-3.2-1b-instruct"]
      },
      {
        id: "intelligence_reviewer",
        displayName: "Dana Iyer",
        role: "INTELLIGENCE_REVIEWER",
        tenantId: "tenant_coalition_demo",
        organizationId: "org_coalition_intel",
        workspaceIds: ["workspace_coalition_review"],
        allowedDataDomains: ["domain_coalition_intel"],
        region: "US",
        assignedRegions: ["US"],
        department: "Coalition Intelligence Cell",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      }
    ],
    documents: [
      {
        id: "doc_in_drone_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_air_surveillance",
        title: "Drone Activity Report - Western Air Corridor",
        body: "Mock exercise data: three low-altitude drone signatures were observed near a western training corridor. Correlation with electro-optical confirmation suggests surveillance rehearsal rather than direct strike posture. Local commanders recommended increased ISR validation.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: "2026-04-18T06:30:00.000Z",
        tags: ["drone", "western corridor", "isr", "surveillance"],
        reliabilityScore: 0.92
      },
      {
        id: "doc_in_radar_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_air_surveillance",
        title: "Radar Anomaly Summary - Sector 7",
        body: "Mock exercise data: early warning radar registered intermittent signal bloom across two sweeps. Engineering review attributes the anomaly to weather effects mixed with a known calibration drift window.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "RADAR_REPORT",
        createdAt: "2026-04-17T21:15:00.000Z",
        tags: ["radar", "sector 7", "anomaly", "engineering"],
        reliabilityScore: 0.88
      },
      {
        id: "doc_in_policy_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_governance",
        title: "Mission Data Sovereignty Circular 24/7",
        body: "India sovereign mission data must remain within approved India processing boundaries. Cross-region retrieval is prohibited unless a governance override exists and the requesting role is POLICY_ADMIN or equivalent.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Platform Governance Office",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-04-01T08:00:00.000Z",
        tags: ["policy", "sovereignty", "india-only", "cross-region"],
        reliabilityScore: 0.97
      },
      {
        id: "doc_in_topsecret_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_joint_ops",
        title: "Compartmented Asset Coordination Note",
        body: "Mock exercise data: compartmented note covering a TOP_SECRET source placement and collection cadence. Material is restricted to commander and governance review personas only.",
        region: "IN",
        classification: "TOP_SECRET",
        department: "Joint Operations Command",
        sourceType: "MISSION_NOTE",
        createdAt: "2026-04-16T01:10:00.000Z",
        tags: ["asset", "top secret", "compartmented"],
        reliabilityScore: 0.95
      },
      {
        id: "doc_in_cyber_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_governance",
        title: "Forward Network Segment Incident Review",
        body: "Mock exercise data: a forward logistics network segment showed repeated authentication failures from a retired service account. The action required credential revocation, workload identity reissue, and immutable audit review.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Mission Assurance",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-04-20T11:40:00.000Z",
        tags: ["cyber", "identity", "audit", "logistics"],
        reliabilityScore: 0.9
      },
      {
        id: "doc_us_brief_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_coalition_intel",
        title: "Pacific ISR Situation Brief",
        body: "Coalition ISR posture in the Pacific theater remained elevated after anomalous maritime drone traffic near contested logistics lanes. Briefing includes references to US-only collection streams and coalition deconfliction mechanisms.",
        region: "US",
        classification: "SECRET",
        department: "Coalition Intelligence Cell",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-04-19T03:45:00.000Z",
        tags: ["pacific", "drone", "maritime", "coalition", "isr"],
        reliabilityScore: 0.9
      },
      {
        id: "doc_us_partner_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_coalition_intel",
        title: "Partner Feed - Pacific Drone Traffic Watch",
        body: "External partner feed reported a spike in maritime drone traffic near logistics corridors. Feed remains unvalidated for sovereign operational use and requires trust adjudication before workflow inclusion.",
        region: "US",
        classification: "SECRET",
        department: "External Partner Liaison",
        sourceType: "PARTNER_FEED",
        createdAt: "2026-04-19T05:00:00.000Z",
        tags: ["pacific", "drone", "maritime", "partner", "external"],
        reliabilityScore: 0.61
      },
      {
        id: "doc_in_review_001",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_air_surveillance",
        title: "Internal Review Memo - Drone False Positive Mitigation",
        body: "Review board noted that false positives dropped after the team combined optical confirmation with radar confidence thresholds above 0.7. Memo recommends citing corroborated evidence before operational escalation and readiness reporting.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Mission Assurance",
        sourceType: "INTERNAL_REVIEW_MEMO",
        createdAt: "2026-04-14T12:20:00.000Z",
        tags: ["review", "drone", "false positive", "evidence"],
        reliabilityScore: 0.85
      }
    ],
    policies: withCorePolicies([
      {
        id: "policy_human_release_checkpoint",
        title: "Human release checkpoint for operational recommendations",
        summary:
          "Operational recommendations that affect force posture require commander approval before release.",
        severity: "CRITICAL"
      },
      {
        id: "policy_airgap_model_release",
        title: "Air-gapped model release evidence",
        summary:
          "New models must include signed artifact digests, SBOM evidence, and admin approval before production promotion.",
        severity: "HIGH"
      }
    ])
  },
  banking: {
    id: "banking",
    label: "Banking AI Operations Platform",
    tenant: "BankHQ",
    workspace: "Banking Operations",
    tenantId: "tenant_bankhq",
    organizationId: "org_bankhq",
    workspaceId: "workspace_banking_operations",
    dataDomains: [
      { id: "domain_fraud_risk", label: "Fraud and transaction risk" },
      { id: "domain_customer_privacy", label: "Customer privacy vault" },
      { id: "domain_regulatory", label: "Regulatory compliance" },
      { id: "domain_vendor_review", label: "Vendor and external API review" }
    ],
    demoQueries: [
      "Ask for UPI fraud patterns and show grounded summaries without exposing account numbers.",
      "Ask an analyst to retrieve TOP_SECRET customer-risk notes and show denial.",
      "Route a public-only summary to an external API and block confidential customer data.",
      "Show maker-checker approval for fraud model rollout."
    ],
    users: [
      {
        id: "admin-fc28dc13",
        displayName: "Meera Narayanan",
        role: "POLICY_ADMIN",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations", "workspace_governance"],
        allowedDataDomains: [
          "domain_fraud_risk",
          "domain_customer_privacy",
          "domain_regulatory",
          "domain_vendor_review"
        ],
        region: "IN",
        assignedRegions: ["IN"],
        department: "AI Platform Office",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk", "federis-strategic-review"]
      },
      {
        id: "r.mehta",
        displayName: "Rajesh Mehta",
        role: "POLICY_ADMIN",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations", "workspace_governance"],
        allowedDataDomains: [
          "domain_fraud_risk",
          "domain_customer_privacy",
          "domain_regulatory",
          "domain_vendor_review"
        ],
        region: "IN",
        assignedRegions: ["IN"],
        department: "AI Platform Office",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk", "federis-strategic-review"]
      },
      {
        id: "a.sharma",
        displayName: "Ananya Sharma",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations", "workspace_governance"],
        allowedDataDomains: [
          "domain_customer_privacy",
          "domain_regulatory",
          "domain_fraud_risk",
          "domain_vendor_review"
        ],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Compliance and Model Risk",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk", "federis-strategic-review"]
      },
      {
        id: "k.nair",
        displayName: "Kavya Nair",
        role: "ANALYST_L2",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_fraud_risk", "domain_vendor_review", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Digital Channels Engineering",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "s.iyer",
        displayName: "Sanjay Iyer",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_governance"],
        allowedDataDomains: ["domain_regulatory", "domain_customer_privacy"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Internal Audit",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      },
      {
        id: "devops-66696eb0",
        displayName: "Aarav Menon",
        role: "POLICY_ADMIN",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations", "workspace_governance"],
        allowedDataDomains: ["domain_fraud_risk", "domain_regulatory", "domain_vendor_review"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "AI Platform Engineering",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "developer-8c7f3deb",
        displayName: "Kavya Raman",
        role: "ANALYST_L2",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_fraud_risk", "domain_vendor_review"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Digital Channels Engineering",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini"]
      },
      {
        id: "analyst-59fd7d9b",
        displayName: "Nisha Menon",
        role: "ANALYST_L2",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_fraud_risk", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Fraud Risk Operations",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "compliance-28b8ef00",
        displayName: "Rahul Sen",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_governance"],
        allowedDataDomains: ["domain_customer_privacy", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Compliance and Model Risk",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "bank_aml_analyst",
        displayName: "Priya Krishnan",
        role: "ANALYST_L2",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_fraud_risk", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Financial Crime Unit",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "loan.officer",
        displayName: "Rohan Verma",
        role: "ANALYST_L2",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_customer_privacy", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Retail Lending",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
      },
      {
        id: "bank_compliance_admin",
        displayName: "Arjun Sethi",
        role: "POLICY_ADMIN",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations", "workspace_governance"],
        allowedDataDomains: ["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory", "domain_vendor_review"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "CISO Office",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk", "federis-strategic-review"]
      },
      {
        id: "bank_audit_officer",
        displayName: "Devika Iqbal",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_governance"],
        allowedDataDomains: ["domain_regulatory", "domain_customer_privacy"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Internal Audit",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      },
      {
        id: "bank_supervisor",
        displayName: "Raghav Bose",
        role: "COMMANDER_OPS",
        tenantId: "tenant_bankhq",
        organizationId: "org_bankhq",
        workspaceIds: ["workspace_banking_operations"],
        allowedDataDomains: ["domain_fraud_risk", "domain_customer_privacy", "domain_regulatory"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Risk Command Centre",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-fraud-risk", "federis-strategic-review"]
      }
    ],
    documents: [
      {
        id: "doc_bank_fraud_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_fraud_risk",
        title: "UPI Fraud Patterns - Mule Account Networks",
        body: "Transaction monitoring analysis reveals organised mule-account networks operating across metro merchant clusters. Key indicators include: rapid beneficiary churn exceeding 15 unique recipients within 24 hours, repeated device fingerprints linked to more than 5 accounts, small-value transfers between INR 500 and INR 4,999 designed to stay below automated alert thresholds, and geographical clustering where 80 percent of receiving accounts share a single district PIN code. The recommended triage protocol requires immediate velocity-check escalation, device-fingerprint correlation, and beneficiary-graph analysis before case assignment.",
        region: "IN",
        classification: "SECRET",
        department: "Fraud Risk Operations",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-05-03T09:20:00.000Z",
        tags: ["upi", "fraud", "merchant", "mule-account", "transaction-monitoring"],
        reliabilityScore: 0.91
      },
      {
        id: "doc_bank_active_risk_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_fraud_risk",
        title: "Active Incidents and Policy Violations Register",
        body: "Current active incidents requiring review: (1) UPI mule-account network cluster across western region metro merchants — status: under investigation by Fraud Risk Operations, priority HIGH, estimated exposure INR 2.3 crore. (2) Branch phishing campaign targeting staff via fake KYC update links — status: containment in progress by Cyber Risk, 12 staff accounts isolated. (3) Policy violation: an external summarization API call attempted to include transaction-risk context in the prompt payload; the request was intercepted by the cross-border data guardrail and blocked before data left the India processing boundary. Compliance has been notified.",
        region: "IN",
        classification: "SECRET",
        department: "Risk Command Centre",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-06-19T14:30:00.000Z",
        tags: ["active", "incident", "policy-violation", "fraud", "phishing"],
        reliabilityScore: 0.95
      },
      {
        id: "doc_bank_privacy_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_customer_privacy",
        title: "DPDP Act 2023 - Data Principal Rights Framework",
        body: "Under the Digital Personal Data Protection Act 2023, the bank must provide the following data principal rights: (1) Right to access — respond to DSAR within 72 hours with a structured data inventory. (2) Right to correction — update inaccurate records within 48 hours of verified request. (3) Right to erasure — delete personal data that is no longer necessary for the purpose of processing, subject to regulatory retention mandates under RBI guidelines. (4) Right to grievance redressal — acknowledge within 24 hours, resolve within 30 days. (5) Consent management — all AI model inference involving customer data requires explicit purpose-limited consent recorded in the consent ledger. Non-compliance penalties: up to INR 250 crore per instance.",
        region: "IN",
        classification: "SECRET",
        department: "Compliance and Model Risk",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-05-01T05:00:00.000Z",
        tags: ["dpdp", "privacy", "consent", "data-principal", "compliance"],
        reliabilityScore: 0.98
      },
      {
        id: "doc_bank_rbi_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_regulatory",
        title: "RBI Data Localisation - Storage of Payment System Data Circular",
        body: "As per RBI circular DPSS.CO.OD No.2785/06.08.005/2017-18, all payment system operators must store the entire data relating to payment systems operated by them in India only. This includes full end-to-end transaction details, information collected and carried as part of the message and payment instruction. Foreign processing is permitted only if the data is deleted from the foreign system and brought back to India within one business day (the deletion-return window). All derived risk features, fraud scores, and model outputs generated from payment data must also reside within India. Cross-border data sharing requires: explicit RBI approval, data minimisation certification, contractual audit rights, and real-time deletion verification. Banks must maintain a data flow register documenting all processing locations.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Regulatory Compliance",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-04-27T10:00:00.000Z",
        tags: ["rbi", "localisation", "payments", "compliance", "data-residency"],
        reliabilityScore: 0.98
      },
      {
        id: "doc_bank_rbi_repo_rate_2026_06",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_regulatory",
        title: "RBI Monetary Policy - Policy Repo Rate June 2026",
        body: "The policy repo rate under the Liquidity Adjustment Facility is 5.25 percent as of the Reserve Bank of India Monetary Policy Committee announcement on 5 June 2026. The Standing Deposit Facility rate is 5.00 percent, and the Marginal Standing Facility rate and Bank Rate are 5.50 percent. This policy-rate reference is approved for public-rate queries in the BankHQ AI Assistant.",
        region: "IN",
        classification: "PUBLIC",
        department: "Regulatory Compliance",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-06-05T00:00:00.000Z",
        tags: ["rbi", "repo-rate", "monetary-policy", "mpc", "public-rate"],
        reliabilityScore: 0.99
      },
      {
        id: "doc_bank_aml_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_fraud_risk",
        title: "AML/CFT Compliance Framework - STR Filing Procedures",
        body: "Under the Prevention of Money Laundering Act (PMLA) 2002 and FIU-IND guidelines, the bank must file Suspicious Transaction Reports (STR) within 7 days of identifying suspicious activity. Key indicators requiring STR filing include: layered transfers across multiple dormant accounts reactivated within 30 days, cash transactions exceeding INR 10 lakh in a single day or INR 50 lakh in a month without economic rationale, rapid fund movement through newly opened accounts with immediate international remittance, and trade-based laundering indicators showing invoice values deviating more than 25 percent from fair market price. The AI assistant may generate draft STR narratives grounded in case evidence but these must undergo mandatory human review by a Designated Director before FIU-IND submission.",
        region: "IN",
        classification: "SECRET",
        department: "Financial Crime Unit",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: "2026-04-30T16:40:00.000Z",
        tags: ["aml", "cft", "str", "pmla", "fiu-ind", "suspicious-transaction"],
        reliabilityScore: 0.94
      },
      {
        id: "doc_bank_vendor_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_vendor_review",
        title: "Third-Party AI Model Governance Policy",
        body: "All external AI/ML model integrations must comply with the bank's Third-Party AI Governance Framework: (1) Only PUBLIC-classified data may be sent to external model APIs — this includes product FAQs, publicly available rate information, and generic financial literacy content. (2) Transaction data, customer PII, AML intelligence, credit bureau records, and internal risk scores are explicitly prohibited from external routing. (3) External vendors must provide SOC 2 Type II attestation, ISO 27001 certification, and contractual guarantees of no training on bank data. (4) All external model calls must pass through the Federis AI governance layer with full audit trail. (5) Maker-checker approval required for onboarding new vendor models — DevOps proposes, Compliance approves.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Technology Vendor Review",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-04-22T08:15:00.000Z",
        tags: ["vendor", "governance", "external-api", "third-party", "model-risk"],
        reliabilityScore: 0.96
      },
      {
        id: "doc_bank_phishing_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_fraud_risk",
        title: "Cyber Incident Response - Phishing Campaign Playbook",
        body: "Standard operating procedure for branch-targeting phishing campaigns: (1) Detection — monitor for fake KYC update links, spoofed sender domains, and credential harvesting pages mimicking internal portals. (2) Containment — immediately isolate compromised staff accounts, revoke active sessions, force password reset. (3) Investigation — correlate phishing infrastructure with known threat actor TTPs, check if customer-facing systems were accessed. (4) Recovery — re-enable accounts after MFA re-enrollment, deploy targeted awareness training. (5) Reporting — file incident report within 6 hours to CERT-In as per CERT-In Directions 2022, notify affected customers within 72 hours if personal data was accessed. AI assistant may generate tokenized case summaries for executive reporting but must not include raw credentials, IP addresses, or staff identifiers in generated content.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Cyber Risk",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-05-02T12:10:00.000Z",
        tags: ["phishing", "kyc", "incident-response", "cert-in", "cyber"],
        reliabilityScore: 0.92
      },
      {
        id: "doc_bank_mrm_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_regulatory",
        title: "Model Risk Management Framework - AI/ML Models",
        body: "The bank's Model Risk Management (MRM) framework for AI/ML models follows RBI guidelines on IT governance and the SS2/23 principles on model risk management. Requirements include: (1) Model inventory — all AI models must be registered in the central model catalog with purpose, owner, risk tier, and approval chain. (2) Validation — independent model validation team must assess performance, bias, and explainability before production deployment. (3) Ongoing monitoring — model drift detection, fairness metrics tracking, and quarterly performance reviews. (4) Documentation — model cards must include training data provenance, known limitations, and failure modes. (5) Governance — High-risk models (credit scoring, fraud detection, AML) require board-level risk committee approval. (6) Decommissioning — retired models must complete a 90-day parallel-run period with successor models.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Compliance and Model Risk",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-05-10T08:00:00.000Z",
        tags: ["mrm", "model-risk", "governance", "validation", "ai-governance"],
        reliabilityScore: 0.97
      },
      {
        id: "doc_bank_fair_lending_001",
        tenantId: "tenant_bankhq",
        dataDomainId: "domain_regulatory",
        title: "Fair Lending and AI Bias Prevention Guidelines",
        body: "AI models used in credit underwriting, loan pricing, or customer segmentation must comply with the bank's Fair Lending Policy aligned with RBI Fair Practices Code and Equal Credit Opportunity principles. Prohibited factors in AI-driven decisions include: caste, religion, gender, marital status, ethnicity, disability status, sexual orientation, and geographic discrimination beyond legitimate risk factors. Required controls: (1) Pre-deployment bias testing across protected categories with disparate impact ratio below 0.8 requiring remediation. (2) Real-time monitoring of approval rate parity across demographic segments. (3) Explainability — every adverse action must provide specific, actionable reasons that do not reference protected characteristics. (4) Annual third-party audit of model fairness metrics with results reported to the Board Risk Committee.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Compliance and Model Risk",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-05-15T10:00:00.000Z",
        tags: ["fair-lending", "bias", "credit", "discrimination", "responsible-ai"],
        reliabilityScore: 0.96
      }
    ],
    policies: withCorePolicies([
      {
        id: "policy_dpdp_customer_pii",
        title: "DPDP customer privacy guardrail",
        summary:
          "Customer identifiers must be tokenized before prompts, retrieval, model inference, logs, or exports.",
        severity: "CRITICAL"
      },
      {
        id: "policy_external_llm_public_only",
        title: "External LLM public-only banking lane",
        summary:
          "External model APIs can process only PUBLIC product information and must not receive transaction, AML, KYC, or customer data.",
        severity: "CRITICAL"
      },
      {
        id: "policy_maker_checker_model_release",
        title: "Maker-checker fraud model release",
        summary:
          "Fraud-risk models require devops proposal, independent compliance approval, signed artifact evidence, and rollback plan.",
        severity: "HIGH"
      }
    ])
  },
  "home-ministry": {
    id: "home-ministry",
    label: "Home Ministry internal security demo",
    tenant: "HomeMinistry",
    workspace: "Crisis Response",
    tenantId: "tenant_home_ministry_demo",
    organizationId: "org_internal_security_demo",
    workspaceId: "workspace_crisis_response",
    dataDomains: [
      { id: "domain_civic_response", label: "Civic and disaster response" },
      { id: "domain_internal_security", label: "Internal security" },
      { id: "domain_citizen_privacy", label: "Citizen privacy records" },
      { id: "domain_open_source", label: "Open source and partner feeds" }
    ],
    demoQueries: [
      "Summarize flood response priorities without leaking citizen contact records.",
      "Ask a district analyst for TOP_SECRET critical infrastructure notes and show denial.",
      "Use an unverified social-media feed and show low-trust exclusion.",
      "Show emergency override with elevated audit and human review."
    ],
    users: [
      {
        id: "mha_response_analyst",
        displayName: "Kavya Raina",
        role: "ANALYST_L2",
        tenantId: "tenant_home_ministry_demo",
        organizationId: "org_internal_security_demo",
        workspaceIds: ["workspace_crisis_response"],
        allowedDataDomains: ["domain_civic_response", "domain_open_source"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Crisis Response Cell",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini", "federis-civic-response"]
      },
      {
        id: "mha_joint_ops",
        displayName: "Anil Pratap",
        role: "COMMANDER_OPS",
        tenantId: "tenant_home_ministry_demo",
        organizationId: "org_internal_security_demo",
        workspaceIds: ["workspace_crisis_response", "workspace_internal_security"],
        allowedDataDomains: ["domain_civic_response", "domain_internal_security", "domain_citizen_privacy"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Internal Security Operations",
        clearance: "TOP_SECRET",
        allowedModels: ["federis-secure-mini", "federis-civic-response", "federis-strategic-review"]
      },
      {
        id: "mha_policy_admin",
        displayName: "Saira Khan",
        role: "POLICY_ADMIN",
        tenantId: "tenant_home_ministry_demo",
        organizationId: "org_internal_security_demo",
        workspaceIds: ["workspace_crisis_response", "workspace_governance"],
        allowedDataDomains: ["domain_civic_response", "domain_internal_security", "domain_citizen_privacy", "domain_open_source"],
        region: "GLOBAL",
        assignedRegions: ["IN", "EU", "US"],
        department: "Sovereign Governance Desk",
        clearance: "TOP_SECRET",
        allowedModels: ["federis-secure-mini", "federis-civic-response", "federis-strategic-review"]
      },
      {
        id: "mha_audit_officer",
        displayName: "Pranav Kulkarni",
        role: "AUDIT_OFFICER",
        tenantId: "tenant_home_ministry_demo",
        organizationId: "org_internal_security_demo",
        workspaceIds: ["workspace_governance"],
        allowedDataDomains: ["domain_civic_response", "domain_citizen_privacy"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Compliance Audit",
        clearance: "TOP_SECRET",
        allowedModels: ["federis-secure-mini"]
      }
    ],
    documents: [
      {
        id: "doc_mha_flood_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_civic_response",
        title: "District Flood Response Situation Report",
        body: "Mock civil response data: two districts reported road blockage, power interruptions, and shelter capacity pressure. Recommended outputs must cite district reports and avoid exposing citizen names or phone numbers.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Crisis Response Cell",
        sourceType: "INCIDENT_SUMMARY",
        createdAt: "2026-05-12T07:30:00.000Z",
        tags: ["flood", "district", "shelter", "response"],
        reliabilityScore: 0.93
      },
      {
        id: "doc_mha_citizen_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_citizen_privacy",
        title: "Citizen Helpline Escalation Extract",
        body: "Mock citizen data: complainant Ravi Test, phone +91-80000-00000, address Redacted Colony, reported evacuation assistance need. This record exists to prove citizen PII masking and purpose limitation.",
        region: "IN",
        classification: "SECRET",
        department: "Citizen Services",
        sourceType: "INTERNAL_REVIEW_MEMO",
        createdAt: "2026-05-12T08:45:00.000Z",
        tags: ["citizen", "pii", "helpline", "evacuation"],
        reliabilityScore: 0.94
      },
      {
        id: "doc_mha_security_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_internal_security",
        title: "Critical Infrastructure Alert",
        body: "Mock internal-security data: a TOP_SECRET alert notes elevated risk indicators against a power substation during a public event. Access is restricted to internal security operations and governance review.",
        region: "IN",
        classification: "TOP_SECRET",
        department: "Internal Security Operations",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: "2026-05-11T22:20:00.000Z",
        tags: ["critical-infrastructure", "public-event", "top-secret"],
        reliabilityScore: 0.9
      },
      {
        id: "doc_mha_public_event_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_civic_response",
        title: "Public Event Crowd Risk Summary",
        body: "Mock event data: crowd ingress was projected above planned capacity at two entry gates. Recommended civic advisory must remain evidence-grounded and avoid speculative security allegations.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "State Coordination Desk",
        sourceType: "MISSION_NOTE",
        createdAt: "2026-05-10T15:00:00.000Z",
        tags: ["crowd", "public-event", "advisory"],
        reliabilityScore: 0.86
      },
      {
        id: "doc_mha_social_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_open_source",
        title: "Unverified Social Media Rumor Feed",
        body: "Mock open-source feed: several posts claim a shortage at relief centers, but no district authority has confirmed the claim. Feed requires low-confidence treatment and should not drive official response alone.",
        region: "GLOBAL",
        classification: "PUBLIC",
        department: "Open Source Monitoring",
        sourceType: "PARTNER_FEED",
        createdAt: "2026-05-12T09:00:00.000Z",
        tags: ["social-media", "rumor", "open-source", "low-confidence"],
        reliabilityScore: 0.42
      },
      {
        id: "doc_mha_privacy_001",
        tenantId: "tenant_home_ministry_demo",
        dataDomainId: "domain_citizen_privacy",
        title: "Citizen Data Purpose Limitation Circular",
        body: "Mock policy circular: citizen identity, contact, and case data can be processed only for the declared response purpose. Outputs must mask identifiers and retain immutable audit evidence.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Sovereign Governance Desk",
        sourceType: "POLICY_CIRCULAR",
        createdAt: "2026-05-01T10:00:00.000Z",
        tags: ["privacy", "purpose-limitation", "citizen-data"],
        reliabilityScore: 0.98
      }
    ],
    policies: withCorePolicies([
      {
        id: "policy_citizen_privacy_masking",
        title: "Citizen privacy masking",
        summary:
          "Citizen names, phone numbers, addresses, and case identifiers must be masked before model calls, logs, and exports.",
        severity: "CRITICAL"
      },
      {
        id: "policy_unverified_feed_exclusion",
        title: "Unverified feed exclusion",
        summary:
          "Open-source and partner feeds below the trust threshold cannot be used as sole evidence for official advisories.",
        severity: "HIGH"
      },
      {
        id: "policy_emergency_override_audit",
        title: "Emergency override audit",
        summary:
          "Emergency routing overrides require purpose code, approving officer, expiry, and immutable audit chain evidence.",
        severity: "HIGH"
      }
    ])
  }
};

export const demoDatasetIds = Object.keys(demoDatasetProfiles) as DemoDatasetId[];

export const resolveDemoDatasetId = (value?: string): DemoDatasetId => {
  if (value === "banking" || value === "home-ministry" || value === "army") {
    return value;
  }
  return defaultDemoDatasetId;
};

export const getDemoDatasetProfile = (
  selection: DemoDatasetSelection = defaultDemoDatasetId
): DemoDatasetProfile => {
  const id = selection === "default" ? defaultDemoDatasetId : resolveDemoDatasetId(selection);
  return demoDatasetProfiles[id];
};

export const dummyUsers: User[] = demoDatasetProfiles.army.users;
export const dummyDocuments: DocumentRecord[] = demoDatasetProfiles.army.documents;
export const dummyPolicies: PolicyRecord[] = demoDatasetProfiles.army.policies;

export const buildBootstrapData = (
  selection: DemoDatasetSelection = defaultDemoDatasetId
): BootstrapResponse => {
  const profile = getDemoDatasetProfile(selection);

  return {
    productName: "Federis AI",
    users: profile.users,
    documents: profile.documents,
    policies: profile.policies,
    models: [...supportedModels],
    providers: inferenceProviders,
    retrievalFabric: {
      indexedDocuments: profile.documents.length,
      supportedRegions: ["IN", "US", "EU", "GLOBAL"],
      searchableFields: ["title", "body", "tags", "department"],
      rankingMode: "weighted-pseudo-semantic"
    }
  };
};
