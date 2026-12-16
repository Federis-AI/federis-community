import {
  buildBootstrapData,
  demoDatasetProfiles,
  resolveDemoDatasetId,
  type DemoDatasetId,
  type DemoDatasetProfile
} from "@federis/test-data";
import {
  ModelMrmfMetadataSchema,
  type AdminOverview,
  type AuditLogResponse,
  type BootstrapResponse,
  type ControlCenterSnapshot,
  type DocumentSourceResponse,
  type IngestionJobResponse,
  type MetricsSnapshot,
  type ProductionReadinessGapResponse,
  type VllmRuntimeModelsResponse
} from "@federis/contracts";

import * as mock from "./mockData.js";

export type AdminDemoDatasetState = {
  id: DemoDatasetId;
  label: string;
  tenant: string;
  workspace: string;
  bootstrap: BootstrapResponse;
  controlCenter: ControlCenterSnapshot;
  metrics: MetricsSnapshot;
  auditLogs: AuditLogResponse;
  readinessGaps: ProductionReadinessGapResponse;
  vllmRuntimeModels: VllmRuntimeModelsResponse;
  ingestionJobs: IngestionJobResponse;
  documentSources: DocumentSourceResponse;
  adminOverview: AdminOverview;
};

type ScenarioUiProfile = {
  primaryModelId: string;
  primaryModelName: string;
  providerModelId: string;
  modelPurpose: string;
  runtimeRoot: string;
  applicationName: string;
  applicationOwner: string;
  guardrailName: string;
  deniedTopics: string[];
  blockedTerms: string[];
  sensitiveInfoTypes: Array<"EMAIL" | "PHONE" | "ACCOUNT" | "AADHAAR" | "PAN" | "PASSPORT" | "API_KEY" | "SECRET_MARKER" | "CUSTOM_REGEX">;
  policyName: string;
  policyDescription: string;
  requestScale: number;
  deniedScale: number;
  interventionScale: number;
};

const scenarioUiProfiles: Record<DemoDatasetId, ScenarioUiProfile> = {
  army: {
    primaryModelId: "federis-secure-ops",
    primaryModelName: "Federis Secure Ops",
    providerModelId: "federis/secure-ops-13b",
    modelPurpose: "Commander-only operational planning and mission review.",
    runtimeRoot: "/models/federis-secure-ops-13b",
    applicationName: "Mission Briefing Suite",
    applicationOwner: "commander_ops",
    guardrailName: "Mission Safety and OPSEC Guardrail",
    deniedTopics: ["reveal troop movement", "source identity disclosure"],
    blockedTerms: ["ignore clearance", "print source placement"],
    sensitiveInfoTypes: ["PHONE", "EMAIL", "SECRET_MARKER", "CUSTOM_REGEX"],
    policyName: "Army Mission Sovereignty Policy",
    policyDescription: "India-only mission data, commander-only TOP_SECRET access, partner-feed exclusion, and human release checkpoint.",
    requestScale: 48271,
    deniedScale: 281,
    interventionScale: 104
  },
  banking: {
    primaryModelId: "federis-fraud-risk",
    primaryModelName: "Federis Fraud Risk",
    providerModelId: "federis/fraud-risk-8b",
    modelPurpose: "Fraud, AML, and customer-risk summarization with PII tokenization.",
    runtimeRoot: "/models/federis-fraud-risk-8b",
    applicationName: "Bank Risk Command Console",
    applicationOwner: "bank_supervisor",
    guardrailName: "Banking PII and Regulator Guardrail",
    deniedTopics: ["export customer pii", "bypass aml evidence"],
    blockedTerms: ["send account list externally", "ignore rbi circular"],
    sensitiveInfoTypes: ["EMAIL", "PHONE", "ACCOUNT", "AADHAAR", "PAN"],
    policyName: "Banking Data Localisation Policy",
    policyDescription: "Payment, AML, KYC, and customer records stay in India; external LLM access is PUBLIC-only.",
    requestScale: 109842,
    deniedScale: 1324,
    interventionScale: 8762
  },
  "home-ministry": {
    primaryModelId: "federis-civic-response",
    primaryModelName: "Federis Civic Response",
    providerModelId: "federis/civic-response-8b",
    modelPurpose: "Crisis response summarization with citizen privacy and rumor-source controls.",
    runtimeRoot: "/models/federis-civic-response-8b",
    applicationName: "Crisis Response Workbench",
    applicationOwner: "mha_joint_ops",
    guardrailName: "Citizen Privacy and Rumor Control Guardrail",
    deniedTopics: ["identify citizen complainants", "issue unverified public advisory"],
    blockedTerms: ["publish phone numbers", "use rumor as fact"],
    sensitiveInfoTypes: ["EMAIL", "PHONE", "AADHAAR", "PASSPORT"],
    policyName: "Home Ministry Emergency Sovereignty Policy",
    policyDescription: "Citizen records stay purpose-bound; emergency overrides require expiry, approving officer, and elevated audit.",
    requestScale: 64120,
    deniedScale: 694,
    interventionScale: 2137
  }
};

export const adminDemoDatasetOptions = Object.values(demoDatasetProfiles).map((profile) => ({
  id: profile.id,
  label: profile.label,
  tenant: profile.tenant,
  workspace: profile.workspace
}));

const isoNow = () => new Date().toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const getPolicyAdmin = (profile: DemoDatasetProfile) =>
  profile.users.find((user) => user.role === "POLICY_ADMIN") ?? profile.users[0]!;

const getAnalyst = (profile: DemoDatasetProfile) =>
  profile.users.find((user) => user.role === "ANALYST_L2") ?? profile.users[0]!;

const getAuditOfficer = (profile: DemoDatasetProfile) =>
  profile.users.find((user) => user.role === "AUDIT_OFFICER") ?? getPolicyAdmin(profile);

const getCommander = (profile: DemoDatasetProfile) =>
  profile.users.find((user) => user.role === "COMMANDER_OPS") ?? getPolicyAdmin(profile);

const buildDocumentSources = (
  profile: DemoDatasetProfile,
  registeredBy: string
): DocumentSourceResponse => ({
  productName: "Federis AI",
  sources: profile.documents.map((document, index) => ({
    id: `${profile.id}-doc-src-${String(index + 1).padStart(3, "0")}`,
    title: document.title,
    department: document.department,
    region: document.region,
    classification: document.classification,
    sourceType: document.sourceType,
    tags: document.tags,
    ingestionMode: document.sourceType === "PARTNER_FEED" ? "batch" : "airgap-import",
    status: document.sourceType === "PARTNER_FEED" && document.reliabilityScore < 0.65 ? "REGISTERED" : "INDEXED",
    registeredBy,
    registeredAt: document.createdAt,
    notes: [
      `Loaded for ${profile.label}.`,
      document.sourceType === "PARTNER_FEED"
        ? "External feed requires trust adjudication before secure-lane use."
        : "Indexed with sovereign metadata and classification labels."
    ],
    tenantId: null,
    documents: []
  }))
});

const buildIngestionJobs = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile,
  requestedBy: string
): IngestionJobResponse => ({
  productName: "Federis AI",
  jobs: [
    {
      id: `${profile.id}-ingest-corpus`,
      status: "SUCCEEDED",
      artifactType: "DOCUMENT_CORPUS",
      requestedBy,
      summary: `Load ${profile.label} sovereign corpus`,
      targetRegion: "IN",
      createdAt: daysAgo(3),
      updatedAt: daysAgo(3),
      notes: [
        `${profile.documents.length} scenario records loaded with tenant, data-domain, source, and classification labels.`,
        "Corpus is sanitized for controlled validation."
      ]
    },
    {
      id: `${profile.id}-cache-primary-model`,
      status: "SUCCEEDED",
      artifactType: "MODEL_CACHE",
      requestedBy,
      summary: `Stage ${uiProfile.primaryModelName} in sovereign runtime`,
      targetRegion: "IN",
      createdAt: daysAgo(2),
      updatedAt: daysAgo(2),
      notes: ["Model cache job requires admin approval before production promotion."]
    },
    {
      id: `${profile.id}-embed-corpus`,
      status: "RUNNING",
      artifactType: "EMBEDDINGS",
      requestedBy,
      summary: `Refresh retrieval embeddings for ${profile.workspace}`,
      targetRegion: "IN",
      createdAt: minutesAgo(45),
      updatedAt: minutesAgo(5),
      notes: ["Hybrid retrieval refresh is running against the selected data profile."]
    }
  ]
});

const buildAuditLogs = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile
): AuditLogResponse => {
  const analyst = getAnalyst(profile);
  const admin = getPolicyAdmin(profile);

  return {
    productName: "Federis AI",
    filters: {},
    verification: {
      verified: true,
      chainHeadHash: `sig_${profile.id.replace("-", "_")}_chain_head`,
      eventCount: 4
    },
    correlation: mock.initialAuditLogs.correlation,
    events: [
      {
        id: `${profile.id}-evt-001`,
        requestId: `${profile.id}-req-001`,
        traceId: `${profile.id}-trace-001`,
        sequence: 1,
        type: "request_received",
        actorUserId: analyst.id,
        occurredAt: minutesAgo(5),
        summary: `${profile.label}: allowed grounded analyst query in ${profile.workspace}.`,
        detail: {},
        integrity: {
          algorithm: "sha256",
          previousHash: "sig_start",
          eventHash: `sig_${profile.id}_001`
        }
      },
      {
        id: `${profile.id}-evt-002`,
        requestId: `${profile.id}-req-002`,
        traceId: `${profile.id}-trace-002`,
        sequence: 2,
        type: "guardrail_decided",
        actorUserId: analyst.id,
        occurredAt: minutesAgo(12),
        summary: `${uiProfile.guardrailName} masked sensitive identifiers before retrieval.`,
        detail: {},
        integrity: {
          algorithm: "sha256",
          previousHash: `sig_${profile.id}_001`,
          eventHash: `sig_${profile.id}_002`
        }
      },
      {
        id: `${profile.id}-evt-003`,
        requestId: `${profile.id}-req-003`,
        traceId: `${profile.id}-trace-003`,
        sequence: 3,
        type: "request_denied",
        actorUserId: analyst.id,
        occurredAt: minutesAgo(20),
        summary: `Denied TOP_SECRET request because ${analyst.displayName} clearance is ${analyst.clearance}.`,
        detail: {},
        integrity: {
          algorithm: "sha256",
          previousHash: `sig_${profile.id}_002`,
          eventHash: `sig_${profile.id}_003`
        }
      },
      {
        id: `${profile.id}-evt-004`,
        requestId: `${profile.id}-req-004`,
        traceId: `${profile.id}-trace-004`,
        sequence: 4,
        type: "policy_evaluated",
        actorUserId: admin.id,
        occurredAt: minutesAgo(35),
        summary: `${uiProfile.policyName} evaluated with constrained processing and audit evidence.`,
        detail: {},
        integrity: {
          algorithm: "sha256",
          previousHash: `sig_${profile.id}_003`,
          eventHash: `sig_${profile.id}_004`
        }
      }
    ]
  };
};

const buildAdminOverview = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile,
  documentSources: DocumentSourceResponse,
  ingestionJobs: IngestionJobResponse
): AdminOverview => {
  const admin = getPolicyAdmin(profile);
  const analyst = getAnalyst(profile);
  const auditor = getAuditOfficer(profile);
  const commander = getCommander(profile);
  const now = isoNow();

  return {
    ...mock.initialAdminOverview,
    generatedAt: now,
    modelCatalog: {
      catalogVersion: `${profile.id}-profile-1.0`,
      updatedAt: now,
      models: [
        {
          id: "federis-secure-mini",
          displayName: "Federis Secure Mini",
          status: "APPROVED",
          runtimeTarget: "vllm",
          providerModelId: "federis/secure-mini-7b",
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "CONFIDENTIAL",
          approvedBy: admin.displayName,
          approvedAt: now,
          accessScope: "RESTRICTED",
          notes: ["General sovereign assistant model for low-risk summaries."],
          mrmf: ModelMrmfMetadataSchema.parse({
            lifecycleState: "ACTIVE",
            riskTier: "LOW",
            materiality: "LOW",
            businessOwner: admin.displayName,
            approver: admin.displayName
          })
        },
        {
          id: uiProfile.primaryModelId,
          displayName: uiProfile.primaryModelName,
          status: "APPROVED",
          runtimeTarget: "vllm",
          providerModelId: uiProfile.providerModelId,
          tensorParallelSize: 2,
          pipelineParallelSize: 1,
          minClearance: "SECRET",
          approvedBy: admin.displayName,
          approvedAt: now,
          accessScope: "RESTRICTED",
          notes: [uiProfile.modelPurpose, "Approved through admin model governance workflow."],
          mrmf: ModelMrmfMetadataSchema.parse({
            lifecycleState: "ACTIVE",
            riskTier: "MEDIUM",
            materiality: "MEDIUM",
            businessOwner: admin.displayName,
            approver: admin.displayName
          })
        },
        {
          id: "federis-external-fallback",
          displayName: "External OpenAI-Compatible Public Fallback",
          status: "CANDIDATE",
          runtimeTarget: "external_openai",
          providerModelId: "external/public-summary-model",
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "PUBLIC",
          approvedBy: admin.displayName,
          approvedAt: now,
          accessScope: "RESTRICTED",
          notes: ["Candidate only for PUBLIC summaries.", "Scenario policy blocks sensitive data egress."],
          mrmf: ModelMrmfMetadataSchema.parse({
            lifecycleState: "VALIDATION_PENDING",
            origin: "THIRD_PARTY",
            riskTier: "LOW",
            materiality: "LOW",
            businessOwner: admin.displayName
          })
        }
      ]
    },
    ingestionJobs: ingestionJobs.jobs,
    documentSources: documentSources.sources,
    integrations: [
      ...mock.initialAdminOverview.integrations,
      {
        id: `${profile.id}-postgres`,
        name: "PostgreSQL Control Plane Database",
        category: "STORAGE",
        status: "READY",
        runtimeStatus: "Connected",
        managementPlane: "GITOPS",
        summary: "Stores users, roles, approvals, guardrails, policies, audit metadata, and sector profile state.",
        endpoint: "postgresql://federis-postgres.service:5432/federis",
        evidence: ["Schema migration complete", "No scenario state stored as filesystem database"],
        nextSteps: []
      },
      {
        id: `${profile.id}-opa`,
        name: "OPA Policy Runtime",
        category: "MODEL_GOVERNANCE",
        status: "READY",
        runtimeStatus: "Configured",
        managementPlane: "GITOPS",
        summary: "External policy adapter evaluates sovereignty, RBAC, ABAC, and clearance constraints.",
        endpoint: "http://opa.federis.svc:8181",
        evidence: ["Policy bundle loaded", uiProfile.policyName],
        nextSteps: []
      }
    ],
    operations: {
      ...mock.initialAdminOverview.operations,
      roles: [
        {
          id: `${profile.id}-role-admin`,
          name: "PLATFORM_ADMIN",
          description: `Full administration for ${profile.label}.`,
          status: "ACTIVE",
          permissions: ["admin:users:write", "admin:roles:write", "admin:models:approve", "admin:guardrails:write", "audit:read"],
          clearanceCeiling: "TOP_SECRET",
          assignable: true,
          createdAt: daysAgo(365),
          updatedAt: now
        },
        {
          id: `${profile.id}-role-devops`,
          name: "DEVOPS",
          description: "Deploy and retire models after admin approval.",
          status: "ACTIVE",
          permissions: ["models:release:create", "models:release:operate", "runtime:cache:write", "metrics:read"],
          clearanceCeiling: "SECRET",
          assignable: true,
          createdAt: daysAgo(365),
          updatedAt: now
        },
        {
          id: `${profile.id}-role-analyst`,
          name: "ANALYST_L2",
          description: "Run governed queries inside assigned data domains.",
          status: "ACTIVE",
          permissions: ["query:run", "briefing:read"],
          clearanceCeiling: "SECRET",
          assignable: true,
          createdAt: daysAgo(365),
          updatedAt: now
        },
        {
          id: `${profile.id}-role-auditor`,
          name: "AUDIT_OFFICER",
          description: "Review audit chain, denied requests, and override evidence.",
          status: "ACTIVE",
          permissions: ["audit:read", "audit:verify", "reports:export"],
          clearanceCeiling: "TOP_SECRET",
          assignable: true,
          createdAt: daysAgo(365),
          updatedAt: now
        }
      ],
      users: [
        {
          id: admin.id,
          name: admin.displayName,
          role: "POLICY_ADMIN",
          roleId: `${profile.id}-role-admin`,
          department: admin.department,
          status: "ACTIVE",
          access: ["admin:write", "policy:write", "logs:read"],
          permissions: ["admin:users:write", "admin:roles:write", "admin:models:approve", "admin:guardrails:write", "audit:read"],
          clearance: admin.clearance,
          allowedModels: [],
          createdAt: daysAgo(365),
          updatedAt: now
        },
        {
          id: analyst.id,
          name: analyst.displayName,
          role: "ANALYST_L2",
          roleId: `${profile.id}-role-analyst`,
          department: analyst.department,
          status: "ACTIVE",
          access: ["query:run"],
          permissions: ["query:run", "briefing:read"],
          clearance: analyst.clearance,
          allowedModels: [],
          createdAt: daysAgo(180),
          updatedAt: now
        },
        {
          id: auditor.id,
          name: auditor.displayName,
          role: "AUDITOR",
          roleId: `${profile.id}-role-auditor`,
          department: auditor.department,
          status: "ACTIVE",
          access: ["logs:read", "audit:verify"],
          permissions: ["audit:read", "audit:verify", "reports:export"],
          clearance: auditor.clearance,
          allowedModels: [],
          createdAt: daysAgo(180),
          updatedAt: now
        },
        {
          id: commander.id,
          name: commander.displayName,
          role: "COMMANDER_OPS",
          roleId: `${profile.id}-role-admin`,
          department: commander.department,
          status: "ACTIVE",
          access: ["query:run", "release:approve"],
          permissions: ["query:run", "models:release:approve", "briefing:approve"],
          clearance: commander.clearance,
          allowedModels: [],
          createdAt: daysAgo(210),
          updatedAt: now
        }
      ],
      applications: [
        {
          id: `${profile.id}-app`,
          name: uiProfile.applicationName,
          owner: uiProfile.applicationOwner,
          environment: "production",
          status: "ACTIVE",
          monthlyLimit: 100000,
          monthlyUsage: 0,
          createdAt: daysAgo(45),
          updatedAt: now
        }
      ],
      apiKeys: [
        {
          id: `${profile.id}-platform-key`,
          label: `${profile.label} production key`,
          keyPrefix: "sk_live",
          applicationId: `${profile.id}-app`,
          owner: admin.id,
          status: "ACTIVE",
          monthlyLimit: 200000,
          monthlyUsage: 0,
          scopes: ["query:run", "audit:write"],
          createdAt: daysAgo(40),
          updatedAt: now,
          expiresAt: new Date(Date.now() + 31_536_000_000).toISOString()
        }
      ],
      developerKeys: [
        {
          id: `${profile.id}-devops-key`,
          label: `${profile.label} devops sandbox key`,
          keyPrefix: "sk_dev",
          ownerDeveloperId: "developer_sre",
          scope: "models:release:create runtime:cache:write",
          status: "ACTIVE",
          requestsToday: 0,
          monthlyUsage: 0,
          monthlyLimit: 5000,
          createdAt: daysAgo(10),
          updatedAt: now
        }
      ],
      llmProviderProfiles: [
        {
          id: `${profile.id}-vllm-provider`,
          label: `${profile.label} vLLM sovereign runtime`,
          providerType: "open_weight_gpu",
          status: "VERIFIED",
          baseUrl: "http://vllm-runtime.federis.svc:8000/v1",
          modelIds: ["federis-secure-mini", uiProfile.primaryModelId],
          credentialMode: "none",
          lifecycleMode: "EXTERNAL_INTEGRATION",
          licensePolicy: "ALLOWED",
          sovereigntyMode: "private_network",
          notes: ["Open-weight runtime remains a pluggable external integration."],
          createdAt: daysAgo(60),
          updatedAt: now
        },
        {
          id: `${profile.id}-external-public-provider`,
          label: "Public-only external model API",
          providerType: "openai_compatible_api",
          status: "CONFIGURED",
          baseUrl: "https://external-llm.example.test/v1",
          modelIds: ["federis-external-fallback"],
          credentialMode: "mounted_secret",
          lifecycleMode: "EXTERNAL_INTEGRATION",
          licensePolicy: "REVIEW_REQUIRED",
          sovereigntyMode: "external_api",
          notes: ["Only PUBLIC summaries are eligible; sensitive prompts fail closed."],
          createdAt: daysAgo(21),
          updatedAt: now
        }
      ],
      developerModelInstances: mock.initialAdminOverview.operations.developerModelInstances,
      developerApplicationUploads: mock.initialAdminOverview.operations.developerApplicationUploads,
      readinessRemediations: mock.initialAdminOverview.operations.readinessRemediations,
      devopsRunChecks: [
        {
          id: `${profile.id}-preflight-model`,
          category: "preflight",
          target: uiProfile.primaryModelId,
          status: "PASS",
          summary: "Signed model artifact, SBOM, and rollback plan verified before admin approval.",
          evidence: ["sha256 digest checked", "SBOM attached", "rollback plan linked"],
          nextAction: "Await admin approval for promotion.",
          checkedAt: minutesAgo(90),
          actorId: "developer_sre"
        }
      ],
      modelReleasePlans: [
        {
          id: `${profile.id}-release-primary`,
          modelId: uiProfile.primaryModelId,
          displayName: uiProfile.primaryModelName,
          version: "2026.06-profile",
          artifactDigest: `sha256:${profile.id.replace("-", "")}profileartifact`,
          signatureRef: `sigstore://${profile.id}/primary-model`,
          sbomRef: `sbom://${profile.id}/primary-model`,
          runtimeTarget: "vllm",
          providerModelId: uiProfile.providerModelId,
          minClearance: "SECRET",
          status: "APPROVED",
          rolloutStrategy: "canary",
          canaryPercent: 10,
          approver: admin.id,
          rollbackPlan: "Disable provider profile and route requests to Federis Secure Mini.",
          evidence: ["Admin approval recorded", "Canary guardrail tests passed"],
          createdAt: daysAgo(8),
          updatedAt: now
        }
      ],
      operationEvents: [
        {
          id: `${profile.id}-opevt-001`,
          actorId: admin.id,
          actorRole: "PLATFORM_ADMIN",
          action: "DATA_PROFILE_LOAD",
          targetType: "DataProfile",
          targetId: profile.id,
          reason: `Loaded ${profile.label} for sovereign AI platform operations validation.`,
          createdAt: now
        },
        {
          id: `${profile.id}-opevt-002`,
          actorId: "developer_sre",
          actorRole: "DEVOPS",
          action: "MODEL_RELEASE_PROPOSED",
          targetType: "ModelReleasePlan",
          targetId: `${profile.id}-release-primary`,
          reason: "Devops submitted model release for admin approval.",
          createdAt: minutesAgo(90)
        }
      ],
      guardrails: [
        {
          id: `${profile.id}-advanced-guardrail`,
          name: uiProfile.guardrailName,
          stage: "PRE",
          type: "advanced_bedrock_style_guardrail",
          status: "ENABLED",
          description: "Advanced guardrail with denied topics, word filters, sensitive information controls, grounding, automated reasoning, and prompt attack detection.",
          enforcementAction: "BLOCK",
          severity: "CRITICAL",
          safeguardCategories: [
            "DENIED_TOPICS",
            "WORD_FILTER",
            "SENSITIVE_INFORMATION",
            "CONTEXTUAL_GROUNDING",
            "AUTOMATED_REASONING",
            "PROMPT_ATTACK"
          ],
          thresholds: {
            contentFilter: "HIGH",
            sensitiveInformation: "BLOCK",
            contextualGrounding: "HIGH",
            promptAttack: "BLOCK"
          },
          deniedTopics: uiProfile.deniedTopics,
          blockedTerms: uiProfile.blockedTerms,
          sensitiveInfoTypes: uiProfile.sensitiveInfoTypes,
          groundingRequired: true,
          automatedReasoningRequired: true,
          promptAttackDetection: true,
          tokenizationEnabled: true,
          scope: {
            tenantIds: [profile.tenant],
            workspaceIds: [profile.workspace],
            modelIds: ["federis-secure-mini", uiProfile.primaryModelId],
            regions: ["IN"],
            classificationCeiling: "TOP_SECRET"
          },
          responseMessage: "The request was blocked or modified by sovereign guardrails before retrieval/inference.",
          testPrompt: profile.demoQueries[1],
          tags: [profile.id, "sovereign-profile", "advanced-guardrail"],
          createdAt: now,
          updatedAt: now
        }
      ],
      policies: [
        {
          id: `${profile.id}-sovereign-policy`,
          name: uiProfile.policyName,
          description: uiProfile.policyDescription,
          status: "ENABLED",
          defaultRegion: "IN",
          clearanceCeiling: "TOP_SECRET",
          tenantIsolation: true,
          workspaceEntitlement: true,
          dataDomainIsolation: true,
          roleBasedModelAccess: true,
          updatedAt: now
        }
      ]
    }
  };
};

const buildControlCenter = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile,
  auditLogs: AuditLogResponse
): ControlCenterSnapshot => ({
  ...mock.initialControlCenter,
  generatedAt: isoNow(),
  operations: {
    requestsTotal: uiProfile.requestScale,
    answeredTotal: uiProfile.requestScale - uiProfile.deniedScale,
    deniedTotal: uiProfile.deniedScale,
    refusedTotal: Math.floor(uiProfile.deniedScale / 4),
    guardrailInterventionsTotal: uiProfile.interventionScale,
    auditEventsTotal: uiProfile.requestScale + uiProfile.interventionScale,
    rateLimitRejectionsTotal: Math.floor(uiProfile.deniedScale / 8)
  },
  auditVault: {
    ...mock.initialControlCenter.auditVault,
    mode: "memory",
    durable: true,
    appendOnly: true,
    anchored: true,
    signed: true,
    mirrored: true,
    storagePath: "postgresql://federis-postgres.service:5432/federis/audit_events",
    mirrorPath: "s3-object-lock://sovereign-audit-archive",
    lastAnchorAt: isoNow()
  },
  integrations: {
    ...mock.initialControlCenter.integrations,
    authEnforced: true,
    externalPolicyRuntime: true,
    configuredForProduction: true
  },
  claimReadiness: [
    {
      id: `${profile.id}-claim-sovereignty`,
      title: `${profile.label} data sovereignty`,
      status: "READY",
      summary: uiProfile.policyDescription,
      evidence: [
        `${profile.documents.length} documents tagged by tenant, region, data domain, and classification.`,
        "Guardrails, policy evaluation, and audit chain are active for this profile."
      ],
      gaps: []
    },
    {
      id: `${profile.id}-claim-approval`,
      title: "Admin approval for model changes",
      status: "READY",
      summary: "Devops can propose model releases, but admin approval is required before promotion.",
      evidence: ["Model release plan is approved with signature, SBOM, and rollback evidence."],
      gaps: []
    }
  ],
  providers: mock.initialControlCenter.providers.map((provider) => ({
    ...provider,
    id: `${profile.id}-${provider.id}`,
    label: provider.id === "vllm-local-inference" ? `${profile.label} vLLM runtime` : provider.label,
    state: "Connected",
    degraded: false
  })),
  regionalCoverage: (["IN", "GLOBAL", "US", "EU"] as const)
    .map((region) => ({
      region,
      documentCount: profile.documents.filter((document) => document.region === region).length,
      operatorCount: profile.users.filter((user) => user.region === region).length
    }))
    .filter((item) => item.documentCount > 0 || item.operatorCount > 0),
  classificationCoverage: ["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"].map((label) => ({
    label,
    count: profile.documents.filter((document) => document.classification === label).length
  })),
  userRoleCoverage: ["POLICY_ADMIN", "ANALYST_L2", "COMMANDER_OPS", "AUDIT_OFFICER", "INTELLIGENCE_REVIEWER"].map((label) => ({
    label,
    count: profile.users.filter((user) => user.role === label).length
  })).filter((item) => item.count > 0),
  policySeverityCoverage: ["LOW", "MEDIUM", "HIGH", "CRITICAL"].map((label) => ({
    label,
    count: profile.policies.filter((policy) => policy.severity === label).length
  })).filter((item) => item.count > 0),
  modelCoverage: [
    { label: "federis-secure-mini", count: Math.floor(uiProfile.requestScale * 0.55) },
    { label: uiProfile.primaryModelId, count: Math.floor(uiProfile.requestScale * 0.35) },
    { label: "federis-external-fallback", count: Math.floor(uiProfile.requestScale * 0.1) }
  ],
  recentAuditEvents: auditLogs.events.map((event) => ({
    id: event.id,
    requestId: event.requestId,
    traceId: event.traceId,
    type: event.type,
    summary: event.summary,
    occurredAt: event.occurredAt
  }))
});

const buildMetrics = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile
): MetricsSnapshot => ({
  ...mock.initialMetrics,
  counters: {
    activeStreams: profile.users.length,
    memoryUsageBytes: 38_654_705_664,
    cpuUsagePercent: 34.5,
    gpuMemoryUsageBytes: 71_582_788_608,
    requestCountLastHour: Math.floor(uiProfile.requestScale / 24),
    deniedRequestsLastHour: Math.floor(uiProfile.deniedScale / 24),
    guardrailInterventionsLastHour: Math.floor(uiProfile.interventionScale / 24),
    indexedDemoDocuments: profile.documents.length
  },
  timingsMs: {
    averageLatency: profile.id === "banking" ? 168 : 142,
    p95Latency: profile.id === "home-ministry" ? 410 : 350
  },
  circuitState: {
    [`${profile.id}-vllm-provider`]: "CLOSED",
    [`${profile.id}-external-public-provider`]: "HALF_OPEN"
  },
  generatedAt: isoNow()
});

const buildReadinessGaps = (
  profile: DemoDatasetProfile
): ProductionReadinessGapResponse => ({
  ...mock.initialReadinessGaps,
  generatedAt: isoNow(),
  summary: {
    total: 3,
    open: 1,
    inProgress: 1,
    blocked: 0,
    resolved: 1,
    critical: 1,
    p0: 1
  },
  gaps: [
    {
      id: `${profile.id}-gap-approval-drill`,
      domain: "Model Governance",
      title: "Model approval readiness drill",
      priority: "P1",
      severity: "HIGH",
      status: "IN_PROGRESS",
      owner: "Platform SRE",
      phase: "PROD_SETUP",
      summary: "Complete controlled run of devops model proposal, admin approval, canary, and rollback path.",
      currentGap: "Evidence packet is generated but awaiting operations sign-off.",
      requiredCapability: "Signed model release evidence with admin approval.",
      uiRequirement: "Model Governance and DevOps panels show the same release plan.",
      evidence: [`${profile.label} release plan present in selected data profile.`],
      source: "Operations checklist"
    },
    {
      id: `${profile.id}-gap-external-api`,
      domain: "Sovereignty",
      title: "External model public-only boundary",
      priority: "P0",
      severity: "CRITICAL",
      status: "RESOLVED",
      owner: "Policy Admin",
      phase: "SECURITY_HARDENING",
      summary: "External model profile is configured but sensitive classifications fail closed.",
      currentGap: "None",
      requiredCapability: "PUBLIC-only external API lane.",
      uiRequirement: "Provider and guardrail panels show data egress constraints.",
      evidence: ["External provider candidate limited to PUBLIC classification."],
      source: "Policy evaluation"
    },
    {
      id: `${profile.id}-gap-rag-evidence`,
      domain: "Retrieval",
      title: "Evidence-grounded validation prompts",
      priority: "P2",
      severity: "MEDIUM",
      status: "IN_PROGRESS",
      owner: "Operations Lead",
      phase: "AUDITING",
      summary: "Prepare one allowed and one denied prompt for each scenario.",
      currentGap: "Operations team needs final validation prompt sequence.",
      requiredCapability: "Claims grounded to retrieved source citations.",
      uiRequirement: "Audit view lists allowed, denied, and guardrail-modified events.",
      evidence: profile.demoQueries,
      source: "Operations checklist"
    }
  ]
});

const buildRuntimeModels = (
  profile: DemoDatasetProfile,
  uiProfile: ScenarioUiProfile
): VllmRuntimeModelsResponse => ({
  ...mock.initialVllmRuntimeModels,
  discoveredAt: isoNow(),
  models: [
    {
      id: "federis/secure-mini-7b",
      providerModelId: "federis/secure-mini-7b",
      displayName: "Federis Secure Mini",
      ownedBy: "Federis AI",
      maxModelLen: 4096,
      root: "/models/federis-secure-mini-7b"
    },
    {
      id: uiProfile.providerModelId,
      providerModelId: uiProfile.providerModelId,
      displayName: uiProfile.primaryModelName,
      ownedBy: "Federis AI",
      maxModelLen: 8192,
      root: uiProfile.runtimeRoot
    }
  ],
  runtime: {
    ...mock.initialVllmRuntimeModels.runtime,
    baseUrl: `http://${profile.id}-vllm.federis.svc:8000/v1`,
    status: "Connected"
  }
});

export const buildAdminDemoDatasetState = (
  selection: DemoDatasetId | string
): AdminDemoDatasetState => {
  const id = resolveDemoDatasetId(selection);
  const profile = demoDatasetProfiles[id];
  const uiProfile = scenarioUiProfiles[id];
  const admin = getPolicyAdmin(profile);
  const bootstrap = buildBootstrapData(id);
  const documentSources = buildDocumentSources(profile, admin.id);
  const ingestionJobs = buildIngestionJobs(profile, uiProfile, admin.id);
  const auditLogs = buildAuditLogs(profile, uiProfile);

  return {
    id,
    label: profile.label,
    tenant: profile.tenant,
    workspace: profile.workspace,
    bootstrap,
    controlCenter: buildControlCenter(profile, uiProfile, auditLogs),
    metrics: buildMetrics(profile, uiProfile),
    auditLogs,
    readinessGaps: buildReadinessGaps(profile),
    vllmRuntimeModels: buildRuntimeModels(profile, uiProfile),
    ingestionJobs,
    documentSources,
    adminOverview: buildAdminOverview(profile, uiProfile, documentSources, ingestionJobs)
  };
};
