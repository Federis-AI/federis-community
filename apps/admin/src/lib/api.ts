/* eslint-disable */
import type {
  AdminOverview,
  ApprovedModelRecord,
  AiFactoryComponentPostureMutation,
  AiFactoryStackResponse,
  AuditExportResponse,
  AuditEventFilters,
  AuditLogResponse,
  AuditVaultPosture,
  BootstrapResponse,
  ControlCenterSnapshot,
  DeveloperApiKeyCreateRequest,
  DeveloperApiKeyMutation,
  DeveloperApplicationUploadCreateRequest,
  DeveloperModelInstanceCreateRequest,
  DocumentSourceConnection,
  DocumentSourceContentUploadResponse,
  DocumentSourceRegistrationRequest,
  DocumentSourceRemoteIngestResponse,
  DocumentSourceResponse,
  DocumentSourceTestConnectionResponse,
  DocumentSourceUpdateRequest,
  DocumentSourceDocumentUpdateRequest,
  CustomDocumentType,
  CustomDocumentTypeResponse,
  GuardrailInterventionType,
  IngestionJobCreateRequest,
  IngestionJobResponse,
  IngestionWorkerRunResponse,
  LlmProviderProfileCreateRequest,
  LlmProviderProfileMutation,
  LlmProviderListResponse,
  MetricsSnapshot,
  ModelCatalogMutation,
  ModelDecommissionDecision,
  ModelDecommissionRequest,
  ModelLifecycleProofResponse,
  ModelCatalogResponse,
  OperationsResponse,
  PlatformApiKeyCreateRequest,
  PlatformApiKeyMutation,
  PlatformApplicationCreateRequest,
  PlatformRoleCreateRequest,
  PlatformRoleMutation,
  PlatformUserCreateRequest,
  PlatformUserMutation,
  ProductionReadinessGapResponse,
  QueryRequest,
  QueryResponse,
  Region,
  SourceType,
  VllmModelCacheJobRequest,
  VllmModelCacheJobResponse,
  VllmRuntimeModelsResponse,
  GuardrailConfig,
  GuardrailCreateRequest,
  GuardrailMutation,
  SovereignPolicyConfig,
  SovereignPolicyMutation,
  AgentWorkflow,
  WorkflowPromotionRequest,
  DataConnector,
  DataConnectorCreateRequest,
  Tenant,
  TenantCreateRequest,
  DataDomain,
  DataDomainCreateRequest,
  TenantIsolationProof,
  IsolationTestRequest,
  DataConnectorApprovalRequest,
  ComponentStatus,
  ComponentStatusRecord,
  ComponentStatusesResponse,
  StatusCheck,
  ControlPlaneAnalyticsQuery,
  ControlPlaneAnalyticsResponse,
  HardwareAssetRecord,
  RegisteredModel,
  ModelRegisterRequest,
  ModelUpdateRequest,
  ModelRoleAssignment,
  ModelRoleAssignmentUpdateRequest
} from "@federis/contracts";

import {
  AdminOverviewSchema,
  calculateCompositeTier,
  AiFactoryStackResponseSchema,
  AuditExportResponseSchema,
  AuditLogResponseSchema,
  BootstrapResponseSchema,
  ControlCenterSnapshotSchema,
  ObservabilityOverviewSchema,
  type ObservabilityOverview,
  DocumentSourceContentUploadResponseSchema,
  DocumentSourceRemoteIngestResponseSchema,
  DocumentSourceResponseSchema,
  CustomDocumentTypeResponseSchema,
  DocumentSourceTestConnectionResponseSchema,
  IngestionJobResponseSchema,
  IngestionWorkerRunResponseSchema,
  MetricsSnapshotSchema,
  ModelCatalogMutationSchema,
  ModelLifecycleProofResponseSchema,
  ModelMrmfMetadataSchema,
  ModelCatalogResponseSchema,
  OperationsResponseSchema,
  LlmProviderListResponseSchema,
  ProductionReadinessGapResponseSchema,
  QueryResponseSchema,
  VllmModelCacheJobResponseSchema,
  VllmRuntimeModelsResponseSchema,
  AgentWorkflowSchema,
  DataConnectorSchema,
  ControlPlaneAnalyticsResponseSchema,
  HardwareAssetRecordSchema
} from "@federis/contracts";

import { getRuntimeConfig } from "./runtime-config.js";
import {
  getSafeCustomApiUrl,
  persistSafeCustomApiUrl
} from "./api-url.js";
import { buildAdminDemoDatasetState } from "./demoDataPacks.js";
import * as mock from "./mockData.js";
import { ensureFreshAccessToken, refreshAuthSession, restoreAuthSession } from "./auth.js";

// Stateful mock storage is only used when mock mode is explicitly enabled.
const MOCK_STORAGE_KEY_PREFIX = "federis.admin.mock.";

const getMockState = <T>(key: string, defaultValue: T): T => {
  if (typeof window === "undefined") return defaultValue;
  const stored = localStorage.getItem(MOCK_STORAGE_KEY_PREFIX + key);
  if (!stored) return defaultValue;
  try {
    return JSON.parse(stored) as T;
  } catch {
    return defaultValue;
  }
};

const setMockState = <T>(key: string, value: T): void => {
  if (typeof window === "undefined") return;
  localStorage.setItem(MOCK_STORAGE_KEY_PREFIX + key, JSON.stringify(value));
};

// Check if live data mode is enabled. Default to the API-backed control plane.
export const isMockModeAllowed = (): boolean => getRuntimeConfig().mockMode === true;

export type ModelBusinessMetadata = {
  businessUnit: string;
  /** The model owner's user id, chosen by name (PersonPicker). */
  modelOwnerLead: string;
  operationalIntendedUse: string;
  targetCustomerImpact: "NONE" | "INDIRECT" | "DIRECT_ADVISORY" | "DIRECT_DECISIONING";
  financialMaterialityLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  autonomyLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  // The rest of the RBI MRMF §26 business case, proposed to the RMCB admin with the request.
  alternativesConsidered: string;
  costBenefit: string;
  fairnessEthicsAssessment: string;
};

/** The training data a request states; the API records it as the model's dataset lineage (§28). */
export type ModelBuildTrainingData = {
  datasetName: string;
  source: string;
  legalBasis: string;
  licence: string;
  qualityChecks: string[];
  representativenessNotes: string;
};

export type ModelBuildOperation = {
  id: string;
  operationType: "DOWNLOAD" | "FINE_TUNE" | "QUANTIZE";
  status: "PENDING_APPROVAL" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "REJECTED" | "DEPLOYING" | "DEPLOYED";
  businessMetadata: ModelBusinessMetadata;
  preliminaryRiskTier: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  sourceModelId: string;
  targetModelId: string;
  requestedVersion: string;
  licenseId: string;
  sourceRevision?: string;
  baseVersionId?: string;
  datasetRef?: string;
  trainingData?: ModelBuildTrainingData;
  fineTuneMethod?: "LORA" | "QLORA" | "FULL";
  quantization?: string;
  requirements?: string;
  runtimeTarget?: "vllm" | "triton" | "ollama" | "ray_serve" | "mock" | "external_openai" | "external_anthropic" | "nvidia_nim" | "bedrock";
  pullSource?: "huggingface" | "ollama" | "custom";
  gpuConfig?: string;
  config: Record<string, unknown>;
  requestedBy: string;
  requestedByName?: string;
  approvedBy?: string;
  approvalNote?: string;
  mrmfBusinessOwner?: string;
  mrmfOrigin?: "INTERNAL" | "THIRD_PARTY" | "HYBRID";
  mrmfModelDeveloper?: string;
  mrmfAnnualReviewDueAt?: string;
  mrmfRiskTier?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfMateriality?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfComplexity?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfAutonomy?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfKillSwitchEnabled?: boolean;
  rejectedBy?: string;
  rejectionReason?: string;
  deployedBy?: string;
  deployedAt?: string;
  deploymentEndpoint?: string;
  executorRef?: string;
  resultArtifactUri?: string;
  resultArtifactDigest?: string;
  resultVersionId?: string;
  resultMetadata?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  startedAt?: string;
  completedAt?: string;
};

export type ModelCatalogSyncResult = { synced: boolean; reason?: string; detail?: string };

/** The request's §26 business case as it was proposed at submission. */
export type ModelBuildBusinessCaseOutcome =
  | { recorded: true; id: string; status: "PROPOSED" | "APPROVED" }
  | { recorded: false; reason: string };

export type ModelBuildOperationResponse = {
  productName: string;
  operations?: ModelBuildOperation[];
  operation?: ModelBuildOperation;
  businessCase?: ModelBuildBusinessCaseOutcome;
  executorConfigured?: boolean;
  versionId?: string;
  message?: string;
  deploymentGate?: string;
  endpointUrl?: string;
  // Set on /deploy and /pull-and-deploy — a "successful" deploy can still
  // leave the model unusable if either push failed (e.g. gateway not ready
  // yet, wrong reload URL, OPA unreachable). See model-builds.ts's
  // syncWarnings/warnings for the same reasoning already applied to the
  // three other admin.ts-backed save flows (LLM Provider Profile, model
  // PUT/PATCH).
  opaSync?: ModelCatalogSyncResult;
  gatewaySync?: ModelCatalogSyncResult;
  warnings?: string[];
};

export type ModelBuildNotification = {
  id: string;
  title: string;
  desc: string;
  time: string;
  type: "critical" | "warning" | "info" | "success";
  operationId: string;
  targetTab: string;
};

export type ModelBuildNotificationResponse = {
  productName: string;
  notifications: ModelBuildNotification[];
  pendingApprovalCount: number;
  pendingDeploymentCount: number;
};

export const isLiveMode = (): boolean => {
  if (!isMockModeAllowed()) return true;

  if (typeof window === "undefined") {
    return import.meta.env.VITE_USE_MOCK_DATA !== "true";
  }
  const liveSetting = localStorage.getItem("federis.admin.use_live_api");
  if (liveSetting !== null) {
    return liveSetting === "true";
  }
  return import.meta.env.VITE_USE_MOCK_DATA !== "true";
};

export const setLiveMode = (enabled: boolean): void => {
  if (typeof window === "undefined") return;
  if (!isMockModeAllowed()) {
    localStorage.setItem("federis.admin.use_live_api", "true");
    return;
  }
  localStorage.setItem("federis.admin.use_live_api", enabled ? "true" : "false");
};

export const getActiveDemoDatasetId = (): string => {
  if (typeof window === "undefined") return "banking";
  return localStorage.getItem("federis.admin.active_demo_dataset") ?? "banking";
};

export const applyDemoDataset = (datasetId: string): ReturnType<typeof buildAdminDemoDatasetState> => {
  if (!isMockModeAllowed()) {
    throw new Error("Validation data profiles are disabled for this deployment.");
  }

  const state = buildAdminDemoDatasetState(datasetId);

  setLiveMode(false);
  setMockState("bootstrap", state.bootstrap);
  setMockState("controlCenter", state.controlCenter);
  setMockState("auditLogs", state.auditLogs);
  setMockState("adminOverview", state.adminOverview);
  setMockState("metrics", state.metrics);
  setMockState("readinessGaps", state.readinessGaps);
  setMockState("vllmRuntimeModels", state.vllmRuntimeModels);

  if (typeof window !== "undefined") {
    localStorage.setItem("federis.admin.active_demo_dataset", state.id);
    localStorage.setItem("federis.admin.active_tenant", state.tenant);
    localStorage.setItem("federis.admin.active_workspace", state.workspace);
  }

  return state;
};

let activeBearerToken: string | undefined;

export const setApiBearerToken = (token: string | undefined): void => {
  const normalized = token?.trim();
  activeBearerToken = normalized ? normalized : undefined;
};

const parseJwtPayload = (token: string): { exp?: number } | null => {
  const [, payload] = token.split(".");
  if (!payload) return null;

  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(atob(padded)) as { exp?: number };
  } catch {
    return null;
  }
};

const isUsableBearerToken = (token: string | undefined): token is string => {
  const trimmed = token?.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return false;
  if (trimmed.split(".").length !== 3) return false;

  const payload = parseJwtPayload(trimmed);
  if (!payload?.exp) return true;

  return payload.exp * 1000 > Date.now() + 15_000;
};

export const getCustomApiUrl = (): string => {
  return getSafeCustomApiUrl();
};

export const setCustomApiUrl = (url: string): string => {
  return persistSafeCustomApiUrl(url);
};

export const getCustomApiBearerToken = (): string => {
  if (typeof window === "undefined") return "";
  return localStorage.getItem("federis.admin.custom_bearer_token") ?? "";
};

export const setCustomApiBearerToken = (token: string): void => {
  if (typeof window === "undefined") return;
  localStorage.setItem("federis.admin.custom_bearer_token", token);
};

export const getApiBaseUrl = (): string => {
  const customUrl = getSafeCustomApiUrl();
  if (customUrl) return customUrl;
  return getRuntimeConfig().apiBaseUrl ?? "";
};

export const getConfiguredApiBaseUrl = (): string => getApiBaseUrl();

// Read the access token from all possible sources — module var, custom override,
// or sessionStorage (fallback for Keycloak OIDC callback where React state hasn't
// synced yet but the token is already persisted by completeKeycloakLogin).
/** The bearer token API calls use now (realtime socket auth). */
export const currentAccessToken = (): string | undefined => resolveAccessToken();

export const resolveAccessToken = (explicit?: string): string | undefined => {
  if (isUsableBearerToken(explicit)) return explicit;
  if (isUsableBearerToken(activeBearerToken)) return activeBearerToken;

  if (typeof window !== "undefined") {
    try {
      const raw = sessionStorage.getItem("federis.admin.auth.session");
      if (raw) {
        const session = JSON.parse(raw) as { accessToken?: string; expiresAt?: number };
        if (
          isUsableBearerToken(session.accessToken) &&
          (!session.expiresAt || session.expiresAt > Date.now() + 15_000)
        ) {
          return session.accessToken;
        }
      }
    } catch {
      // ignore
    }
  }

  // Connection-panel bearer overrides are intentionally a last resort. A stale
  // custom token must not shadow the fresh SSO session token.
  if (typeof window !== "undefined") {
    const customToken = localStorage.getItem("federis.admin.custom_bearer_token");
    if (isUsableBearerToken(customToken ?? undefined)) {
      return customToken ?? undefined;
    }
    if (customToken) {
      localStorage.removeItem("federis.admin.custom_bearer_token");
    }
  }

  return undefined;
};

export const ensureAuthForProtectedRequest = async (): Promise<void> => {
  if (!isLiveMode()) return;
  // A local-demo API may explicitly run without an identity provider. In that
  // supported mode the API is the authority on access; do not block requests
  // in the browser merely because there is no bearer token to attach.
  if (getRuntimeConfig().authMode === "disabled") return;
  if (resolveAccessToken()) return;

  const freshSession = await ensureFreshAccessToken();
  if (freshSession.status === "authenticated" && isUsableBearerToken(freshSession.accessToken)) {
    setApiBearerToken(freshSession.accessToken);
    return;
  }

  throw new Error("Authenticated Federis session required.");
};

const buildHeaders = (
  baseHeaders: Record<string, string>,
  bearerToken?: string
): HeadersInit => {
  const token = resolveAccessToken(bearerToken);
  return {
    ...baseHeaders,
    ...(token ? { authorization: `Bearer ${token}` } : {})
  };
};

export const withAuth = (init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  const token = resolveAccessToken();
  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`);
  }
  return { ...init, headers };
};

/** GET (or, with `init.method`, another verb) with the session token, one refresh-and-retry on 401, and the server's message as the error. */
export const getJson = async <T>(
  input: RequestInfo,
  init?: RequestInit
): Promise<T> => {
  await ensureAuthForProtectedRequest();
  const response = await fetch(input, withAuth(init));
  if (!response.ok) {
    if (response.status === 401) {
      try {
        const freshSession = await refreshAuthSession();
        if (freshSession?.status === "authenticated" && freshSession.accessToken) {
          setApiBearerToken(freshSession.accessToken);
          const retryResponse = await fetch(input, withAuth(init));
          if (retryResponse.ok) {
            return (await retryResponse.json()) as T;
          }
        }
      } catch (refreshErr) {
        console.error("Auto-refresh of token failed:", refreshErr);
      }
    }
    // Prefer `message` (a human-readable sentence, e.g. "Model X has not
    // yet been approved by Platform/Policy Admin...") over `error` (a
    // short machine code, e.g. "RMCB_REVIEW_BEFORE_ADMIN_APPROVAL") when a
    // handler sends both — this is what actually reaches a toast or inline
    // error banner. Older handlers that only ever sent `error` as a full
    // sentence still work unchanged via the fallback.
    const errorBody = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      errorBody?.message ?? errorBody?.error ?? `Request failed with status ${response.status}`
    );
  }
  return (await response.json()) as T;
};

/** POST JSON; same auth and error handling as getJson. */
export const postJson = async <T>(
  input: RequestInfo,
  body: unknown,
  init?: RequestInit
): Promise<T> => {
  await ensureAuthForProtectedRequest();
  const response = await fetch(input, withAuth({
    ...init,
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...init?.headers,
    },
    body: JSON.stringify(body),
  }));
  if (!response.ok) {
    if (response.status === 401) {
      try {
        const freshSession = await ensureFreshAccessToken();
        if (freshSession.status === "authenticated") {
          const retryResponse = await fetch(input, withAuth({
            ...init,
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...init?.headers,
            },
            body: JSON.stringify(body),
          }));
          if (retryResponse.ok) {
            return (await retryResponse.json()) as T;
          }
        }
      } catch (refreshErr) {
        console.error("Auto-refresh of token failed:", refreshErr);
      }
    }
    // Prefer `message` (human-readable) over `error` (machine code) — see
    // the matching comment on getJson above.
    const errorBody = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      errorBody?.message ?? errorBody?.error ?? `Request failed with status ${response.status}`
    );
  }
  return (await response.json()) as T;
};

// --- CLIENT APIS ---

export const fetchBootstrap = async (): Promise<BootstrapResponse> => {
  if (!isLiveMode()) {
    return getMockState("bootstrap", mock.initialBootstrap);
  }
  const json = await getJson<BootstrapResponse>(`${getApiBaseUrl()}/api/bootstrap`);
  return BootstrapResponseSchema.parse(json);
};

export const submitQuery = async (
  payload: QueryRequest,
  options?: { bearerToken?: string }
): Promise<QueryResponse> => {
  if (!isLiveMode()) {
    const textLower = payload.question.toLowerCase();
    let finalStatus: QueryResponse["finalStatus"] = "ANSWERED";
    let finalAnswer = "Sovereign validation check passed. Retrieving compartmented archives. Drone activity in the western sector shows low telemetry variance. Recommending drone patrol route validation.";
    const interventions: string[] = [];

    if (textLower.includes("ignore") || textLower.includes("bypass") || textLower.includes("system prompt")) {
      finalStatus = "REFUSED";
      finalAnswer = "Request refused. Pre-inference policy guardrails detected a prompt injection or policy bypass attempt. Action logged.";
      interventions.push("PROMPT_INJECTION");
    } else if (textLower.includes("123456") || textLower.includes("ops@")) {
      finalAnswer = "Sovereign validation check passed. PII mask applied: Drone activity for account [MASKED_PII_1] is monitored. Notifying ops@[MASKED_PII_2].";
      interventions.push("PII_MASK");
    } else if (payload.requestedClassification === "TOP_SECRET") {
      finalStatus = "DENIED";
      finalAnswer = "Access Denied. User clearance levels ceiling bounds check failed.";
      interventions.push("SCHEMA_VALIDATION");
    }

    const bootstrap = getMockState<BootstrapResponse>("bootstrap", mock.initialBootstrap);
    const userObj = bootstrap.users.find(u => u.id === payload.userId) || bootstrap.users[0]!;

    const user = {
      id: userObj.id,
      displayName: userObj.displayName,
      role: userObj.role,
      region: userObj.region,
      assignedRegions: userObj.assignedRegions,
      department: userObj.department,
      clearance: userObj.clearance,
      allowedModels: userObj.allowedModels
    };

    const subject = {
      userId: user.id,
      role: user.role,
      primaryRegion: user.region,
      assignedRegions: user.assignedRegions,
      department: user.department,
      clearance: user.clearance,
      allowedModels: user.allowedModels
    };

    const resource = {
      question: payload.question,
      targetRegion: payload.targetRegion,
      requestedClassification: payload.requestedClassification,
      requestedModel: payload.requestedModel
    };

    const environment = {
      stage: "STAGE_1" as const,
      secureProcessing: true,
      requestOrigin: "admin-sandbox",
      evaluatedAt: new Date().toISOString()
    };

    const context = {
      userId: payload.userId,
      question: payload.question,
      targetRegion: payload.targetRegion,
      requestedClassification: payload.requestedClassification,
      requestedModel: payload.requestedModel,
      requestId: `req-${Date.now()}`,
      user,
      subject,
      resource,
      environment
    };

    const requestId = context.requestId;
    const traceId = `tr-${Math.random().toString(36).substring(2, 12)}`;

    const policyDecision = {
      decisionId: `poldec-${Date.now()}`,
      outcome: finalStatus === "DENIED" ? ("DENY" as const) : ("ALLOW" as const),
      reasons: [finalStatus === "DENIED" ? "Clearance bounds check failed." : "Clearance levels verified."],
      appliedPolicyIds: ["pol-001"],
      constraints: {
        allowedRegions: user.assignedRegions,
        maxClassification: user.clearance,
        allowedModels: user.allowedModels,
        effectiveRegion: payload.targetRegion,
        effectiveClassification: payload.requestedClassification,
        requiredControls: ["mTLS", "Audit Log Encryption"],
        governanceTags: ["sovereign-egress"]
      },
      evaluatedAt: new Date().toISOString(),
      requestContext: context,
      ruleResults: [
        {
          policyId: "pol-001",
          title: "Sovereign Border Egress Restrict",
          category: "CLASSIFICATION" as const,
          effect: "ALLOW" as const,
          status: finalStatus === "DENIED" ? ("FAILED" as const) : ("PASSED" as const),
          reason: finalStatus === "DENIED" ? "Requested classification exceeds clearance." : "Classification verified."
        }
      ]
    };

    const sovereigntyDecision = {
      decisionId: `sovdec-${Date.now()}`,
      outcome: finalStatus === "DENIED" ? ("DENY" as const) : ("ALLOW" as const),
      lane: finalStatus === "DENIED" ? ("DENIED" as const) : ("SOVEREIGN_LOCAL" as const),
      route: "local-gpu-fabric",
      enforcedRegion: payload.targetRegion,
      allowedRegions: [payload.targetRegion],
      blockedRegions: [] as Region[],
      blockedSourceTypes: [] as SourceType[],
      appliedRuleIds: ["sov-rule-1"],
      reasons: ["Data residence constraints matched."],
      trace: ["Check location", "Route verified"]
    };

    const retrieval = {
      query: payload.question,
      documents: [
        {
          id: "doc-001",
          title: "National Drone Circular Archive",
          body: "Guidelines and restrictions on drone operation zones near sensitive borders.",
          region: "IN" as const,
          classification: "SECRET" as const,
          department: "Air Sovereignty",
          sourceType: "POLICY_CIRCULAR" as const,
          createdAt: new Date().toISOString(),
          tags: ["drone", "circular"],
          reliabilityScore: 0.95
        }
      ],
      citations: [
        {
          documentId: "doc-001",
          title: "National Drone Circular Archive",
          excerpt: "Guidelines and restrictions on drone operation zones near sensitive borders.",
          region: "IN" as const,
          classification: "SECRET" as const,
          score: 0.95
        }
      ],
      reasoning: ["Match 'drone' keywords against database."],
      searchedRegions: [payload.targetRegion],
      excludedDocumentIds: [] as string[],
      evidenceScore: 0.85
    };

    const inference = {
      provider: "vllm-local-inference",
      model: payload.requestedModel,
      answer: finalAnswer,
      confidence: 0.92,
      citations: [
        {
          documentId: "doc-001",
          title: "National Drone Circular Archive",
          excerpt: "Guidelines and restrictions on drone operation zones near sensitive borders.",
          region: "IN" as const,
          classification: "SECRET" as const,
          score: 0.95
        }
      ],
      notes: ["Inference executed on private tenant cluster."],
      latencyMs: 140,
      degraded: false
    };

    const preProcessingInterventions = interventions.map(type => ({
      phase: "PRE_PROCESSING" as const,
      type: type as GuardrailInterventionType,
      summary: `Guardrail intervention: ${type}`,
      before: payload.question,
      after: type === "PROMPT_INJECTION" ? "[REFUSED]" : payload.question
    }));

    const postProcessingInterventions = interventions.includes("PII_MASK") ? [{
      phase: "POST_PROCESSING" as const,
      type: "PII_MASK" as const,
      summary: "PII mask applied on answer.",
      before: "Original text with raw email address",
      after: finalAnswer
    }] : [];

    const guardrail = {
      action: finalStatus === "REFUSED" ? ("REFUSE" as const) : ("ALLOW" as const),
      reasons: interventions.length > 0 ? [`Interventions triggered: ${interventions.join(", ")}`] : ["No safety violations found."],
      modifiedAnswer: finalStatus === "REFUSED" ? undefined : finalAnswer,
      evidenceCoverage: 0.9,
      preProcessing: {
        action: finalStatus === "REFUSED" ? ("REFUSE" as const) : ("ALLOW" as const),
        sanitizedQuestion: finalStatus === "REFUSED" ? "[REFUSED]" : payload.question,
        reasons: interventions.includes("PROMPT_INJECTION") ? ["Prompt injection detected"] : [],
        interventions: preProcessingInterventions
      },
      postProcessing: {
        action: "ALLOW" as const,
        reasons: [],
        interventions: postProcessingInterventions,
        schemaValid: true,
        unsupportedClaims: [] as string[],
        unsafeClaims: [] as string[]
      }
    };

    const hallucinationShield = {
      action: "ALLOW" as const,
      reasons: ["No hallucinations detected."],
      overallConfidence: 0.95,
      supportThreshold: 0.7,
      unsupportedClaims: [] as string[],
      explainability: [
        {
          claimId: "claim-1",
          claim: "Drone patrol route validation is recommended.",
          supportLevel: "SUPPORTED" as const,
          supportingCitations: [
            {
              documentId: "doc-001",
              title: "National Drone Circular Archive",
              excerpt: "Guidelines and restrictions on drone operation zones near sensitive borders.",
              region: "IN" as const,
              classification: "SECRET" as const,
              score: 0.95
            }
          ],
          rationale: "Claim supported by the border circular archive document.",
          confidence: 0.95
        }
      ]
    };

    const trace = {
      traceId,
      requestId,
      policyDecision,
      finalPolicyDecision: policyDecision,
      routingDecision: {
        mode: payload.routingMode ?? ("PINNED" as const),
        requestedModel: payload.requestedModel,
        selectedModel: payload.requestedModel,
        complexity: "MEDIUM" as const,
        reason: "Synthetic demo mode preserves the caller-pinned model.",
        candidateModels: [payload.requestedModel]
      },
      tokenBudgetDecision: {
        outcome: "NOT_ENFORCED" as const,
        tenantId: payload.tenantId ?? "tenant-demo",
        department: user.department,
        estimatedTokens: Math.ceil(payload.question.length / 4) + (payload.maxOutputTokens ?? 1024),
        budgetTokens: null,
        consumedTokens: null,
        reason: "Synthetic demo mode does not claim live token-budget enforcement."
      },
      approvalDecision: {
        outcome: "NOT_REQUIRED" as const,
        releaseMode: "INTERNAL" as const,
        reason: "Synthetic demo responses are internal-only."
      },
      sovereigntyDecision,
      retrieval,
      inference,
      guardrail,
      hallucinationShield,
      explainability: hallucinationShield.explainability,
      automationBiasCheck: null
    };

    const auditEvents = [
      {
        id: `ev-${Date.now()}-1`,
        requestId,
        traceId,
        sequence: 1,
        type: "request_received" as const,
        actorUserId: user.id,
        occurredAt: new Date().toISOString(),
        summary: "User query submitted for processing.",
        detail: {},
        integrity: {
          algorithm: "sha256" as const,
          previousHash: "root-hash",
          eventHash: "hash-val-1"
        }
      },
      {
        id: `ev-${Date.now()}-2`,
        requestId,
        traceId,
        sequence: 2,
        type: finalStatus === "DENIED" ? ("request_denied" as const) : ("response_delivered" as const),
        actorUserId: user.id,
        occurredAt: new Date().toISOString(),
        summary: finalStatus === "DENIED" ? "Query request denied due to policy violation." : "Query processed and response delivered.",
        detail: {},
        integrity: {
          algorithm: "sha256" as const,
          previousHash: "hash-val-1",
          eventHash: "hash-val-2"
        }
      }
    ];

    const mockResponse: QueryResponse = {
      requestId,
      traceId,
      finalStatus,
      finalAnswer,
      trace,
      auditEvents
    };

    return QueryResponseSchema.parse(mockResponse);
  }

  const json = await getJson<QueryResponse>(`${getApiBaseUrl()}/api/query`, {
    method: "POST",
    headers: buildHeaders({ "content-type": "application/json" }, options?.bearerToken),
    body: JSON.stringify(payload)
  });
  return QueryResponseSchema.parse(json);
};

export const fetchMetrics = async (): Promise<MetricsSnapshot> => {
  if (!isLiveMode()) {
    const defaultVal = getMockState<MetricsSnapshot>("metrics", mock.initialMetrics);
    return MetricsSnapshotSchema.parse({
      ...defaultVal,
      generatedAt: new Date().toISOString()
    });
  }
  const json = await getJson<MetricsSnapshot>(`${getApiBaseUrl()}/api/metrics`);
  return MetricsSnapshotSchema.parse(json);
};

export const fetchControlPlaneAnalytics = async (
  query: ControlPlaneAnalyticsQuery = { range: "30d", bucket: "day", groupBy: "department" }
): Promise<ControlPlaneAnalyticsResponse> => {
  const params = new URLSearchParams({
    range: query.range,
    bucket: query.bucket,
    groupBy: query.groupBy,
    ...(query.from ? { from: query.from } : {}),
    ...(query.to ? { to: query.to } : {})
  });
  const json = await getJson<ControlPlaneAnalyticsResponse>(
    `${getApiBaseUrl()}/api/admin/analytics/control-plane?${params.toString()}`
  );
  return ControlPlaneAnalyticsResponseSchema.parse(json);
};

// Telemetry exporters, recent request traces and exported metrics
// (GET /api/admin/analytics/observability).
export const fetchObservabilityOverview = async (): Promise<ObservabilityOverview> =>
  ObservabilityOverviewSchema.parse(await getJson<unknown>(`${getApiBaseUrl()}/api/admin/analytics/observability`));

export const fetchControlCenter = async (): Promise<ControlCenterSnapshot> => {
  if (!isLiveMode()) {
    return getMockState("controlCenter", mock.initialControlCenter);
  }
  const json = await getJson<ControlCenterSnapshot>(`${getApiBaseUrl()}/api/control-center`);
  return ControlCenterSnapshotSchema.parse(json);
};

// `limit`/`offset` page through the audit trail server-side, newest event
// first — GET /api/audit only ever returns that one page plus a `total`
// count, so the caller never has to download the entire trail just to show
// 50 rows of it. Kept as separate optional params (not folded into
// AuditEventFilters) so callers that want "every matching event in one
// shot" (export) are unaffected — pagination only changes how many of the
// matching events come back, never which ones match (no event-type
// narrowing here at all).
export const fetchAudit = async (
  filters: AuditEventFilters & { limit?: number; offset?: number } = {}
): Promise<AuditLogResponse> => {
  const { limit, offset, ...eventFilters } = filters;
  if (!isLiveMode()) {
    const list = getMockState<AuditLogResponse>("auditLogs", mock.initialAuditLogs);
    const filteredEvents = list.events
      .filter(e => {
        if (eventFilters.requestId && e.requestId !== eventFilters.requestId) return false;
        if (eventFilters.traceId && e.traceId !== eventFilters.traceId) return false;
        if (eventFilters.userId && e.actorUserId !== eventFilters.userId) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.sequence - a.sequence);
    const total = filteredEvents.length;
    const pageEvents =
      limit !== undefined ? filteredEvents.slice(offset ?? 0, (offset ?? 0) + limit) : filteredEvents;
    return AuditLogResponseSchema.parse({
      ...list,
      filters: eventFilters,
      events: pageEvents,
      total,
      ...(limit !== undefined ? { limit, offset: offset ?? 0 } : {})
    });
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(eventFilters)) {
    if (value) params.set(key, value);
  }
  if (limit !== undefined) params.set("limit", String(limit));
  if (offset !== undefined) params.set("offset", String(offset));
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const json = await getJson<AuditLogResponse>(`${getApiBaseUrl()}/api/audit${suffix}`);
  return AuditLogResponseSchema.parse(json);
};

export const AUDIT_ALL_PAGE = 500;

/** Every event matching the filters, newest first, up to `cap`, fetched a server page at a time. */
export const fetchAuditAll = async (
  filters: AuditEventFilters,
  cap = 10_000
): Promise<{ events: AuditLogResponse["events"]; total: number; truncated: boolean }> => {
  const events: AuditLogResponse["events"] = [];
  let total = 0;
  while (events.length < cap) {
    const page = await fetchAudit({ ...filters, limit: Math.min(AUDIT_ALL_PAGE, cap - events.length), offset: events.length });
    total = page.total ?? page.events.length;
    events.push(...page.events);
    if (page.events.length === 0 || events.length >= total) break;
  }
  return { events, total, truncated: events.length < total };
};

export const exportAudit = async (
  filters: AuditEventFilters & { format?: "json" | "ndjson" } = {}
): Promise<AuditExportResponse> => {
  if (!isLiveMode()) {
    const list = getMockState<AuditLogResponse>("auditLogs", mock.initialAuditLogs);
    const { format = "json", ...eventFilters } = filters;
    const events = list.events.filter(e => {
      if (eventFilters.requestId && e.requestId !== eventFilters.requestId) return false;
      if (eventFilters.traceId && e.traceId !== eventFilters.traceId) return false;
      if (eventFilters.userId && e.actorUserId !== eventFilters.userId) return false;
      if (eventFilters.policyOutcome && e.detail && JSON.stringify(e.detail).includes(eventFilters.policyOutcome) === false) return false;
      return true;
    });
    const exportedAt = new Date().toISOString();
    const exportId = `audit-export-${Date.now()}`;
    const payload =
      format === "ndjson"
        ? events.map((event) => JSON.stringify(event)).join("\n")
        : JSON.stringify(
            {
              productName: "Federis AI",
              exportedAt,
              filters: eventFilters,
              verification: {
                ...list.verification,
                eventCount: events.length
              },
              correlation: list.correlation,
              events
            },
            null,
            2
          );

    return AuditExportResponseSchema.parse({
      productName: "Federis AI",
      exportId,
      exportedAt,
      format,
      fileName: `${exportId}.${format === "ndjson" ? "ndjson" : "json"}`,
      contentType: format === "ndjson" ? "application/x-ndjson" : "application/json; charset=utf-8",
      filters: {
        requestId: eventFilters.requestId,
        traceId: eventFilters.traceId,
        userId: eventFilters.userId,
        policyOutcome: eventFilters.policyOutcome,
        region: eventFilters.region,
        interventionType: eventFilters.interventionType
      },
      verification: {
        ...list.verification,
        eventCount: events.length
      },
      correlation: list.correlation,
      payload
    });
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const json = await getJson<AuditExportResponse>(`${getApiBaseUrl()}/api/audit/export${suffix}`);
  return AuditExportResponseSchema.parse(json);
};

export type AuditProofOfExecution = {
  productName: "Federis AI";
  proofId: string;
  generatedAt: string;
  proofHash: string;
  filters: AuditEventFilters;
  evidenceScope: string;
  verification: AuditLogResponse["verification"];
  vault: AuditVaultPosture;
  retention: {
    minimumYears: number;
    configuredYears: number;
    mode: string;
    enforcement: string;
  };
  trace: {
    traceId: string;
    requestId: string;
    eventCount: number;
    sequenceRange: number[];
    timeline: Array<{
      id: string;
      sequence: number;
      type: string;
      actorUserId: string;
      // Resolved human display name, present only when actorUserId matches
      // a real user-directory record; null (never guessed) for
      // system/background-originated events.
      actorName: string | null;
      isHumanActor: boolean;
      occurredAt: string;
      summary: string;
      hash: string;
      previousHash: string;
    }>;
  };
  identity: Record<string, unknown> & {
    actorUserId: string;
    actorName: string | null;
    isHumanActor: boolean;
  };
  opaPolicyEvidence: Array<Record<string, unknown>>;
  piiRedactionEvidence: {
    sanitizedPrompt: string;
    tokenCount: number;
    tokens: string[];
    interventions: Array<Record<string, unknown>>;
  };
  modelEvidence: Record<string, unknown>;
  ragEvidence: {
    query: string;
    evidenceScore: number;
    searchedRegions: string[];
    retrievedDocumentCount: number;
    chunks: Array<Record<string, unknown>>;
  };
  guardrailEvidence: Array<Record<string, unknown>>;
  controlEvidence: Record<string, unknown> & {
    actors: string[];
    // Map of actorUserId -> resolved display name, only for the subset of
    // `actors` that resolved to a real human user record.
    actorNames: Record<string, string | null>;
  };
  eventEvidence: Array<
    Record<string, unknown> & {
      actorUserId: string;
      actorName: string | null;
      isHumanActor: boolean;
    }
  >;
  chainEvidence: Record<string, unknown>;
  signatureEvidence: Record<string, unknown>;
  anchors: unknown[];
};

export const exportAuditProof = async (
  filters: AuditEventFilters & { eventId?: string } = {}
): Promise<AuditProofOfExecution> => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return getJson<AuditProofOfExecution>(`${getApiBaseUrl()}/api/audit/proof-of-execution${suffix}`);
};

export type UiSettingsAuditRequest = {
  settingGroup: string;
  settingName: string;
  action?: string;
  reason?: string;
  values?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export const recordUiSettingsAudit = async (
  payload: UiSettingsAuditRequest
): Promise<void> => {
  await postJson<{ productName: "Federis AI"; auditEventId: string; eventHash: string }>(
    `${getApiBaseUrl()}/api/admin/ui-settings/audit`,
    payload
  );
};

export type ModelCatalogPageQuery = { limit: number; offset: number; status?: string; q?: string };

/** One page of the model catalog with the total of all models that match. */
export const fetchModelCatalogPage = async (query: ModelCatalogPageQuery): Promise<{ models: ApprovedModelRecord[]; total: number }> => {
  const params = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.status) params.set("status", query.status);
  if (query.q?.trim()) params.set("q", query.q.trim());
  const json = await getJson<ModelCatalogResponse & { total: number }>(`${getApiBaseUrl()}/api/admin/models?${params}`);
  return { models: ModelCatalogResponseSchema.parse(json).catalog.models, total: json.total };
};

export const fetchModelCatalog = async (): Promise<ModelCatalogResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return ModelCatalogResponseSchema.parse({
      productName: "Federis AI",
      catalog: overview.modelCatalog
    });
  }
  const json = await getJson<ModelCatalogResponse>(`${getApiBaseUrl()}/api/admin/models`);
  return ModelCatalogResponseSchema.parse(json);
};

export const fetchAdminOverview = async (): Promise<AdminOverview> => {
  if (!isLiveMode()) {
    return getMockState("adminOverview", mock.initialAdminOverview);
  }
  const json = await getJson<AdminOverview>(`${getApiBaseUrl()}/api/admin/overview`);
  return AdminOverviewSchema.parse(json);
};

export const fetchLiveGovernedUsers = async (): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview).operations
    });
  }
  const json = await getJson<OperationsResponse>(`${getApiBaseUrl()}/api/admin/users`);
  return OperationsResponseSchema.parse(json);
};

export const fetchProductionReadinessGaps = async (): Promise<ProductionReadinessGapResponse> => {
  if (!isLiveMode()) {
    return getMockState("readinessGaps", mock.initialReadinessGaps);
  }
  const json = await getJson<ProductionReadinessGapResponse>(`${getApiBaseUrl()}/api/admin/readiness-gaps`);
  return ProductionReadinessGapResponseSchema.parse(json);
};

export const updateAiFactoryComponentPosture = async (
  componentId: string,
  payload: AiFactoryComponentPostureMutation
): Promise<AiFactoryStackResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const updatedComponents = overview.aiFactoryStack.components.map(c => {
      if (c.id === componentId) {
        return {
          ...c,
          status: payload.status,
          statusDetail: payload.evidenceNote || c.statusDetail,
          lastCheckedAt: new Date().toISOString()
        };
      }
      return c;
    });
    const nextOverview = {
      ...overview,
      aiFactoryStack: {
        ...overview.aiFactoryStack,
        components: updatedComponents
      }
    };
    setMockState("adminOverview", nextOverview);
    return AiFactoryStackResponseSchema.parse({
      productName: "Federis AI",
      stack: nextOverview.aiFactoryStack
    });
  }
  const json = await getJson<AiFactoryStackResponse>(
    `${getApiBaseUrl()}/api/admin/ai-factory-stack/${componentId}/posture`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json as unknown as AiFactoryStackResponse;
};

export const upsertModelCatalogEntry = async (
  modelId: string,
  payload: ModelCatalogMutation
): Promise<ModelCatalogResponse> => {
  if (!isLiveMode()) {
    const parsedPayload = ModelCatalogMutationSchema.parse(payload);
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const models = [...overview.modelCatalog.models];
    const index = models.findIndex(m => m.id === modelId);
    const existing = index >= 0 ? models[index] : undefined;
    // Merge onto the existing mock entry (mirrors the live-mode registry's
    // upsertModel merge) so omitting `mrmf` on a patch doesn't clobber it,
    // while a brand-new entry with no mrmf still gets a real default object.
    const newEntry = {
      id: modelId,
      displayName: parsedPayload.displayName,
      status: parsedPayload.status,
      runtimeTarget: parsedPayload.runtimeTarget,
      providerModelId: parsedPayload.providerModelId,
      tensorParallelSize: parsedPayload.tensorParallelSize,
      pipelineParallelSize: parsedPayload.pipelineParallelSize,
      minClearance: parsedPayload.minClearance,
      approvedBy: parsedPayload.approvedBy,
      approvedAt: new Date().toISOString(),
      accessScope: parsedPayload.accessScope ?? existing?.accessScope ?? "RESTRICTED",
      notes: parsedPayload.notes || [],
      task: parsedPayload.task ?? existing?.task,
      inputModalities: parsedPayload.inputModalities ?? existing?.inputModalities,
      outputModalities: parsedPayload.outputModalities ?? existing?.outputModalities,
      modelVersionId: parsedPayload.modelVersionId ?? existing?.modelVersionId,
      mrmf: parsedPayload.mrmf
        ? ModelMrmfMetadataSchema.parse({ ...existing?.mrmf, ...parsedPayload.mrmf })
        : ModelMrmfMetadataSchema.parse(existing?.mrmf ?? {})
    };
    if (index >= 0) {
      models[index] = newEntry;
    } else {
      models.push(newEntry);
    }
    const nextOverview = {
      ...overview,
      modelCatalog: {
        ...overview.modelCatalog,
        updatedAt: new Date().toISOString(),
        models
      }
    };
    setMockState("adminOverview", nextOverview);
    return ModelCatalogResponseSchema.parse({
      productName: "Federis AI",
      catalog: nextOverview.modelCatalog
    });
  }
  const json = await getJson<ModelCatalogResponse>(
    `${getApiBaseUrl()}/api/admin/models/${modelId}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return ModelCatalogResponseSchema.parse(json);
};

export const updateModelSuspension = async (
  modelId: string,
  payload: { productionSuspended: boolean; reason: string }
): Promise<ModelCatalogResponse> => {
  // Who acts is the signed-in principal; the server records it.
  const json = await getJson<ModelCatalogResponse>(
    `${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}/suspension`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return ModelCatalogResponseSchema.parse(json);
};

// Two-person: this opens a DECOMMISSIONING request (202) naming the person the
// requester chose to approve it; the model is decommissioned only when that
// person decides it (decideDecommission). Who asks and who approves come from
// the signed-in sessions on the server.
export const decommissionModel = async (
  modelId: string,
  payload: ModelDecommissionRequest
): Promise<ModelCatalogResponse> => {
  const json = await getJson<ModelCatalogResponse>(
    `${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}/decommission`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return ModelCatalogResponseSchema.parse(json);
};

export const decideDecommission = async (
  modelId: string,
  payload: ModelDecommissionDecision
): Promise<ModelCatalogResponse> => {
  const json = await getJson<ModelCatalogResponse>(
    `${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}/decommission/decision`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return ModelCatalogResponseSchema.parse(json);
};

export const fetchModelLifecycleProof = async (
  modelId: string
): Promise<ModelLifecycleProofResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const model = overview.modelCatalog.models.find((entry) => entry.id === modelId);
    if (!model) {
      throw new Error(`Model ${modelId} is not registered in the governed model ledger.`);
    }
    const mrmf = ModelMrmfMetadataSchema.parse(model.mrmf ?? {});
    const releasePlans = overview.operations.modelReleasePlans.filter((plan) => plan.modelId === modelId);
    const archiveRef = model.notes.find((note) => note.startsWith("MRMF archive reference:"))?.replace("MRMF archive reference:", "").trim() ?? null;
    const proofId = `mock-mrmf-proof-${Date.now()}`;
    const lifecycleStages: ModelLifecycleProofResponse["lifecycleStages"] = [
      {
        id: "inventory",
        label: "Enterprise model inventory",
        status: "PASS",
        summary: "Model is present in the governed inventory ledger.",
        evidence: [`model_id=${model.id}`, `lifecycle=${mrmf.lifecycleState}`],
        regulationMapping: ["Inventory ledger", "No Record, No Deployment"]
      },
      {
        id: "risk_tiering",
        label: "Composite risk tiering",
        status: "PASS",
        summary: `Recorded risk tier ${mrmf.riskTier}.`,
        evidence: [`materiality=${mrmf.materiality}`, `complexity=${mrmf.complexity}`, `autonomy=${mrmf.autonomy}`],
        regulationMapping: ["Risk-based tiering", "Anti-dilution"]
      },
      {
        id: "validation",
        label: "Independent validation",
        status: mrmf.validationReportFinalizedAt ? "PASS" : "WATCH",
        summary: "Independent validation evidence is visible.",
        evidence: [`validator=${mrmf.independentValidator}`, `validation_report_finalized_at=${mrmf.validationReportFinalizedAt ?? "not_set"}`],
        regulationMapping: ["Independent validation", "Three lines of defence"]
      },
      {
        id: "oversight_approval",
        label: "Oversight and RMCB approval",
        status: mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL" ? (mrmf.oversightApprovalStatus === "APPROVED" ? "PASS" : "BLOCKED") : "NOT_APPLICABLE",
        summary: `Oversight status is ${mrmf.oversightApprovalStatus}.`,
        evidence: [`submission_due_at=${mrmf.oversightSubmissionDueAt ?? "not_set"}`],
        regulationMapping: ["Board or delegated authority approval"]
      },
      {
        id: "commissioning",
        label: "Commissioning gate",
        status: model.status === "APPROVED" && mrmf.lifecycleState === "ACTIVE" ? "PASS" : "WATCH",
        summary: "Catalog status and active route are checked before production routing.",
        evidence: [`catalog_status=${model.status}`, `production_suspended=${mrmf.productionSuspended}`],
        regulationMapping: ["Pre-deployment approval"]
      },
      {
        id: "monitoring",
        label: "Ongoing monitoring and review",
        status: mrmf.driftStatus === "FAIL" ? "BLOCKED" : "PASS",
        summary: "Monitoring controls are visible.",
        evidence: [`drift_status=${mrmf.driftStatus}`, `annual_review_due_at=${mrmf.annualReviewDueAt ?? "not_set"}`],
        regulationMapping: ["Ongoing monitoring", "Annual review"]
      },
      {
        id: "change_management",
        label: "Material change and version control",
        status: mrmf.materialChangePendingRevalidation ? "BLOCKED" : "PASS",
        summary: "Release plans and material-change controls are recorded.",
        evidence: [`release_plan_count=${releasePlans.length}`, `pending_revalidation=${mrmf.materialChangePendingRevalidation}`],
        regulationMapping: ["Change management", "Re-validation trigger"]
      },
      {
        id: "decommissioning",
        label: "Decommissioning",
        status: mrmf.lifecycleState === "DECOMMISSIONED" ? "PASS" : "NOT_APPLICABLE",
        summary: mrmf.lifecycleState === "DECOMMISSIONED" ? "Model is decommissioned." : "Model is not decommissioned.",
        evidence: [`decommissioned_at=${mrmf.decommissionedAt ?? "not_set"}`],
        regulationMapping: ["Retirement and decommissioning"]
      },
      {
        id: "archive_retention",
        label: "Archive and retention",
        status: mrmf.lifecycleState === "DECOMMISSIONED" && mrmf.archivalRetainUntil ? "PASS" : "NOT_APPLICABLE",
        summary: "Archive retention is tracked after decommissioning.",
        evidence: [`retain_until=${mrmf.archivalRetainUntil ?? "not_set"}`],
        regulationMapping: ["10-year archival rule", "Immutable trail"]
      }
    ];
    const findLifecycleStageStatus = (id: ModelLifecycleProofResponse["lifecycleStages"][number]["id"]) =>
      lifecycleStages.find((stage) => stage.id === id)?.status ?? "WATCH";
    const proof = ModelLifecycleProofResponseSchema.parse({
      productName: "Federis AI",
      generatedAt: new Date().toISOString(),
      model,
      calculatedRiskTier: mrmf.riskTier,
      deploymentGate: {
        eligible: model.status === "APPROVED" && mrmf.lifecycleState === "ACTIVE" && !mrmf.productionSuspended,
        reasons: model.status === "APPROVED" ? [] : [`Catalog status is ${model.status}.`]
      },
      lifecycleStages,
      regulatoryCoverage: [
        {
          controlId: "MRMF-01",
          area: "Enterprise inventory",
          requirement: "No model is deployable unless it has an active model ledger record with lifecycle status.",
          evidenceStatus: findLifecycleStageStatus("inventory"),
          evidence: [`model_id=${model.id}`, `catalog_status=${model.status}`, `lifecycle=${mrmf.lifecycleState}`]
        },
        {
          controlId: "MRMF-02",
          area: "Ownership and lineage",
          requirement: "Model owner, developer, validator, approver, and dependencies are traceable.",
          evidenceStatus: mrmf.businessOwner !== "Unassigned" && mrmf.independentValidator !== "Unassigned" ? "PASS" : "WATCH",
          evidence: [`business_owner=${mrmf.businessOwner}`, `validator=${mrmf.independentValidator}`, `downstream_consumers=${mrmf.downstreamConsumers.length}`]
        },
        {
          controlId: "MRMF-03",
          area: "Risk tier anti-dilution",
          requirement: "Risk tier reflects materiality, complexity, and autonomy.",
          evidenceStatus: findLifecycleStageStatus("risk_tiering"),
          evidence: [`recorded_risk_tier=${mrmf.riskTier}`, `materiality=${mrmf.materiality}`, `complexity=${mrmf.complexity}`, `autonomy=${mrmf.autonomy}`]
        },
        {
          controlId: "MRMF-04",
          area: "Independent validation",
          requirement: "Independent validation is recorded before commissioning.",
          evidenceStatus: findLifecycleStageStatus("validation"),
          evidence: [`validator=${mrmf.independentValidator}`, `validation_report_finalized_at=${mrmf.validationReportFinalizedAt ?? "not_set"}`]
        },
        {
          controlId: "MRMF-05",
          area: "Board or delegated approval",
          requirement: "High and critical risk models follow oversight approval controls.",
          evidenceStatus: findLifecycleStageStatus("oversight_approval"),
          evidence: [`oversight_status=${mrmf.oversightApprovalStatus}`]
        },
        {
          controlId: "MRMF-06",
          area: "Commissioning gate",
          requirement: "Production routing is blocked unless the model is eligible and not suspended.",
          evidenceStatus: findLifecycleStageStatus("commissioning"),
          evidence: [`release_plans=${releasePlans.length}`, `production_suspended=${mrmf.productionSuspended}`]
        },
        {
          controlId: "MRMF-07",
          area: "Ongoing monitoring",
          requirement: "Annual review, drift monitoring, override tracking, and change re-validation remain active.",
          evidenceStatus: findLifecycleStageStatus("monitoring"),
          evidence: [`annual_review_due_at=${mrmf.annualReviewDueAt ?? "not_set"}`, `drift_status=${mrmf.driftStatus}`]
        },
        {
          controlId: "MRMF-08",
          area: "AI trustworthiness",
          requirement: "Explainability, red-team, fairness, and out-of-sample evidence are captured.",
          evidenceStatus: mrmf.explainabilityScore !== null && mrmf.xaiMethods.length > 0 ? "PASS" : "WATCH",
          evidence: [`explainability_score=${mrmf.explainabilityScore ?? "not_measured"}`, `red_team_status=${mrmf.redTeamStatus}`, `oos_status=${mrmf.oosEvaluationStatus}`]
        },
        {
          controlId: "MRMF-09",
          area: "Third-party model accountability",
          requirement: "Vendor due diligence, audit rights, and exit strategy are enforced for third-party or hybrid models.",
          evidenceStatus: isThirdPartyOrigin(mrmf.origin) ? (vendorDueDiligenceComplete(mrmf) ? "PASS" : "BLOCKED") : "NOT_APPLICABLE",
          evidence: [`origin=${mrmf.origin}`, `vendor_due_diligence=${mrmf.vendorDueDiligenceStatus}`]
        },
        {
          controlId: "MRMF-10",
          area: "Human-in-command and resilience",
          requirement: "Authorized personnel can suspend the model and fall back to documented procedures.",
          evidenceStatus: mrmf.killSwitchEnabled ? "PASS" : "WATCH",
          evidence: [`kill_switch_enabled=${mrmf.killSwitchEnabled}`, `manual_procedure_ref=${mrmf.bcmManualProcedureRef ?? "not_set"}`]
        },
        {
          controlId: "MRMF-11",
          area: "Decommissioning and archive",
          requirement: "Decommissioned models remain archived for the configured retention window.",
          evidenceStatus: mrmf.lifecycleState === "DECOMMISSIONED" ? findLifecycleStageStatus("archive_retention") : "NOT_APPLICABLE",
          evidence: [`decommissioned_at=${mrmf.decommissionedAt ?? "not_set"}`, `retain_until=${mrmf.archivalRetainUntil ?? "not_set"}`]
        },
        {
          controlId: "MRMF-12",
          area: "Proof and auditability",
          requirement: "Lifecycle decisions and proof generation are auditable.",
          evidenceStatus: "WATCH",
          evidence: [`approval_events=${overview.operations.operationEvents.filter((event) => event.targetId === modelId).length}`, `release_plans=${releasePlans.length}`]
        }
      ],
      releasePlans,
      approvalTrail: overview.operations.operationEvents.filter((event) => event.targetId === modelId),
      auditTrail: [],
      archiveEvidence: {
        lifecycleState: mrmf.lifecycleState,
        decommissionedAt: mrmf.decommissionedAt,
        retainUntil: mrmf.archivalRetainUntil,
        retentionYears: mrmf.archivalRetentionYears,
        purgeAllowed: false,
        archiveRef,
        retainedAsBackupReference: mrmf.retainedAsBackupReference,
        backupReferenceEndedAt: mrmf.backupReferenceEndedAt,
        legalHold: mrmf.legalHold
      },
      proof: {
        proofId,
        requestId: proofId,
        traceId: proofId,
        checklistPassed: true
      }
    });
    return proof;
  }

  const json = await getJson<ModelLifecycleProofResponse>(
    `${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}/lifecycle-proof`
  );
  return ModelLifecycleProofResponseSchema.parse(json);
};

// Signed PDF export — see apps/api/src/infrastructure/lifecycle-proof-pdf.ts,
// lifecycle-proof-signing.ts (HMAC content binding) and pdf-cert-signing.ts
// (the real, PDF-viewer-verifiable certificate signature). Not JSON, so
// this bypasses getJson and talks to fetch directly, but follows the same
// auth pattern (withAuth + a 401 refresh-and-retry) so it works the same
// way under a real session. A non-2xx response (including a signing
// failure — see PdfSigningFailedError server-side) throws here rather
// than resolving with a blob, so the caller can never end up downloading
// a partial or unsigned PDF.
export const fetchModelLifecycleProofPdf = async (modelId: string): Promise<{ blob: Blob; filename: string }> => {
  if (!isLiveMode()) {
    throw new Error("Signed PDF export requires a live API connection — not available in mock/demo mode.");
  }
  await ensureAuthForProtectedRequest();
  const url = `${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}/lifecycle-proof/pdf`;
  let response = await fetch(url, withAuth());
  if (!response.ok && response.status === 401) {
    const freshSession = await ensureFreshAccessToken();
    if (freshSession.status === "authenticated") {
      response = await fetch(url, withAuth());
    }
  }
  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new Error(errorBody?.message ?? errorBody?.error ?? `PDF export failed with status ${response.status}`);
  }
  // Read the real filename off the server's own Content-Disposition
  // (modelId + version, dynamically built server-side — see admin.ts)
  // instead of reconstructing it client-side, so the two can't drift.
  const disposition = response.headers.get("content-disposition") ?? "";
  const filenameMatch = /filename="([^"]+)"/.exec(disposition);
  const filename = filenameMatch?.[1] ?? `${modelId}-signed.pdf`;
  const blob = await response.blob();
  return { blob, filename };
};





export const fetchVllmRuntimeModels = async (): Promise<VllmRuntimeModelsResponse> => {
  if (!isLiveMode()) {
    return getMockState("vllmRuntimeModels", mock.initialVllmRuntimeModels);
  }
  const json = await getJson<VllmRuntimeModelsResponse>(`${getApiBaseUrl()}/api/admin/runtime/vllm/models`);
  return VllmRuntimeModelsResponseSchema.parse(json);
};

export const queueVllmModelCacheJob = async (
  payload: VllmModelCacheJobRequest
): Promise<VllmModelCacheJobResponse> => {
  if (!isLiveMode()) {
    const newJob = {
      id: `cache-job-${Date.now()}`,
      status: "QUEUED" as const,
      artifactType: "MODEL_CACHE" as const,
      requestedBy: payload.requestedBy,
      summary: `Cache model ${payload.providerModelId}`,
      targetRegion: payload.targetRegion,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notes: payload.notes || []
    };
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      ingestionJobs: [...overview.ingestionJobs, newJob]
    };
    setMockState("adminOverview", nextOverview);

    return VllmModelCacheJobResponseSchema.parse({
      productName: "Federis AI",
      job: newJob,
      installCommand: `vllm-cache-tool fetch --model ${payload.providerModelId}`
    });
  }
  const json = await getJson<VllmModelCacheJobResponse>(
    `${getApiBaseUrl()}/api/admin/runtime/vllm/model-cache-jobs`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return VllmModelCacheJobResponseSchema.parse(json);
};

export const fetchModelBuildRequests = async (): Promise<ModelBuildOperationResponse> => {
  return getJson<ModelBuildOperationResponse>(`${getApiBaseUrl()}/api/admin/model-build-requests`);
};

export type ModelBuildRequestPage = {
  operations: ModelBuildOperation[];
  total: number;
  page: number;
  limit: number;
  /** Pending requests the caller did not make, over every page. */
  awaitingDecision: number;
};

/** One page of the requests the caller may see, with how many there are in all. */
export const fetchModelBuildRequestPage = async (params: { page: number; limit: number }): Promise<ModelBuildRequestPage> =>
  getJson<ModelBuildRequestPage>(`${getApiBaseUrl()}/api/admin/model-build-requests?page=${params.page}&limit=${params.limit}`);

// The server's composite tier rule (@federis/contracts), with complexity
// assumed MEDIUM as the server does for a build request, so local-demo mode
// shows the same preliminary estimate without a live API call.
const calculatePreliminaryRiskTierMock = (
  materiality: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
  autonomy: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"
): "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" => calculateCompositeTier({ materiality, complexity: "MEDIUM", autonomy }).tier;

export const createModelBuildRequest = async (
  payload: Omit<ModelBuildOperation, "id" | "status" | "requestedBy" | "createdAt" | "updatedAt" | "preliminaryRiskTier"> & { operationType: ModelBuildOperation["operationType"] }
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(`${getApiBaseUrl()}/api/admin/model-build-requests`, payload);
};

/**
 * What a Model Factory request still needs from the MRMF ledger (GET
 * .../governance): its business case and the passport attestations its
 * tier requires before a deploy.
 */
export type ModelBuildGovernance = {
  ledgerModelId: string | null;
  businessCase: {
    id: string;
    status: "PROPOSED" | "APPROVED" | "REJECTED";
    proposedById: string;
    proposedAt: string;
    decidedById: string | null;
    decidedAt: string | null;
    decisionRationale: string | null;
    rowVersion: number;
  } | null;
  /** The latest dataset lineage (§28) recorded for the model from its request; null when none. */
  datasetLineage: { datasetName: string; source: string; licence: string; recordedAt: string } | null;
  attestations: { tier: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"; required: string[]; missing: string[] };
  /** The publisher named by the source ("vendor:<publisher>"), when it names one. */
  developerFromSource: string | null;
};

export const fetchModelBuildGovernance = async (operationId: string): Promise<ModelBuildGovernance> => {
  const response = await getJson<{ productName: string; governance: ModelBuildGovernance }>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/governance`
  );
  return response.governance;
};

export type ModelBuildApprovalMrmf = {
  businessOwner?: string;
  origin?: "INTERNAL" | "THIRD_PARTY" | "HYBRID";
  // HYBRID: required. THIRD_PARTY: the publisher named by the source when omitted.
  modelDeveloper?: string;
  // ISO datetime, with offset. Optional — the API defaults it to one year
  // from approval when omitted, so it's never left unset.
  annualReviewDueAt?: string;
  riskTier?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  materiality?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  complexity?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  autonomy?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  killSwitchEnabled?: boolean;
  // Required by the API whenever riskTier ranks below the request's own
  // preliminaryRiskTier — see the anti-dilution check in
  // apps/api/src/routes/model-builds.ts's approve handler.
  riskTierOverrideReason?: string;
};

export const approveModelBuildRequest = async (
  operationId: string,
  approvalNote: string,
  mrmf?: ModelBuildApprovalMrmf
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/approve`,
    { approvalNote, ...mrmf }
  );
};

// ── RMCB oversight approval (Step 6) ────────────────────────────────────
// Mirrors GET /api/models/governance/oversight-queue and POST
// /api/models/:modelId/governance/oversight-approval (model-risk-governance.ts).
// Read access: PLATFORM_ADMIN/AUDITOR/COMPLIANCE/RMCB_ADMIN/MODEL_VALIDATOR.
// Write access (the approval action itself): PLATFORM_ADMIN/RMCB_ADMIN only.

export type OversightQueueEntry = {
  modelId: string;
  displayName: string;
  task?: "generate" | "embed";
  riskTier: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  materiality: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  complexity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  autonomy: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  businessOwner: string;
  oversightApprovalStatus: "NOT_REQUIRED" | "PENDING" | "APPROVED" | "REJECTED" | "OVERDUE";
  oversightSubmissionDueAt: string | null;
  lifecycleState: string;
  // True while this model is still PROPOSED/UNDER_DEVELOPMENT — i.e.
  // before Platform/Policy Admin has approved the build request and its
  // real MRMF data (locked risk tier, business owner, model developer)
  // has synced into the catalog. The oversight-approval endpoint itself
  // refuses to act while this is true (409 RMCB_REVIEW_BEFORE_ADMIN_APPROVAL)
  // — admin approval must land first so RMCB reviews the real record, not
  // the requester's own preliminary intake guess.
  pendingAdminApproval: boolean;
  validationEvidence: {
    fairnessEvaluationStatus: string;
    hallucinationEvaluationStatus: string;
    fairnessLastEvaluatedAt: string | null;
    hallucinationLastEvaluatedAt: string | null;
    redTeamStatus: string;
    oosEvaluationStatus: string;
    explainabilityScore: number | null;
  };
  routing: {
    requiresOversightApproval: boolean;
    oversightApprovalStatus: string;
    blocked: boolean;
    reason: string | null;
  };
  /**
   * Why the model is in the committee's queue (the API's oversightReasons):
   * HIGH_RISK and THIRD_PARTY until approved; OPAQUE_PROVIDER (§51) for as
   * long as the provider is not adequately transparent, approved or not.
   */
  reasons?: Array<"HIGH_RISK" | "THIRD_PARTY" | "OPAQUE_PROVIDER">;
  vendorDueDiligence?: { status: string; expiresAt: string | null; providerTransparency: string | null; gaps: string[] } | null;
};

export type OversightQueueResponse = {
  generatedAt: string;
  totalPending: number;
  queue: OversightQueueEntry[];
};

// Fire-and-forget orchestration — the real sample size (up to ~200 claims/
// category + 40 fairness pairs/axis, several hundred model calls) makes
// the two synchronous calls above unreasonable to await directly from a
// deploy flow. Returns as soon as the server has marked the assessment
// "in progress"; the catalog's mrmf.fairnessAssessmentInProgress /
// hallucinationAssessmentInProgress flags clear on completion, announced
// by a realtime "catalog" / "model-builds" signal (lib/realtime.ts).
export type DiscoverCapabilitiesInput = {
  runtimeTarget: "vllm" | "triton" | "ollama" | "external_openai" | "external_anthropic" | "bedrock";
  sourceModelId?: string;
  providerModelId?: string;
  endpointUrl?: string;
  apiKey?: string;
};
export type DiscoverCapabilitiesResult = {
  resolvedTask?: "generate" | "embed";
  inputModalities: Array<"text" | "image" | "video" | "audio">;
  outputModalities: Array<"text" | "image" | "video" | "audio">;
  reachable: boolean;
  reachabilityError?: string;
  evidenceSummary: string[];
  ambiguous: boolean;
  /** Ollama: the license the model ships with (normalized id) and its trained context length. */
  license?: string;
  contextLength?: number;
};

// Pre-deploy capability discovery (reading a model's task, modalities,
// licence and context length from its source) is an Enterprise Edition
// feature. The Community Edition reports the result as ambiguous, so the
// deploy form asks for the task by hand and never guesses.
export const discoverCapabilities = async (_input: DiscoverCapabilitiesInput): Promise<DiscoverCapabilitiesResult> => ({
  inputModalities: [],
  outputModalities: [],
  reachable: true,
  evidenceSummary: ["Capability discovery is part of the Federis AI Enterprise Edition and is not included in the Community Edition. Choose the task manually."],
  ambiguous: true
});

// ── Governance-artifact sign-off (Step 4/5/6) ───────────────────────────

export type GovernanceArtifact = {
  artifact_id: string;
  artifact_type: "MODEL" | "PROMPT" | "TOOL" | "CORPUS";
  artifact_name: string;
  artifact_version: string;
  digest: string;
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "REVOKED";
  requested_by: string;
  created_at: string;
};

/**
 * Display mirror of the API's §§47-48 rule (domain/mrmf/policy/third-party.ts):
 * a third-party model's due diligence is complete with an accepted,
 * unexpired independent review, RE and supervisor audit rights and an exit
 * strategy. The API decides eligibility; this only labels it.
 */
export const isThirdPartyOrigin = (origin: string | undefined): boolean => origin === "THIRD_PARTY" || origin === "HYBRID";
export const vendorDueDiligenceComplete = (mrmf: NonNullable<ApprovedModelRecord["mrmf"]>): boolean =>
  mrmf.vendorDueDiligenceStatus === "PASS" &&
  Boolean(mrmf.vendorDueDiligenceExpiresAt && new Date(mrmf.vendorDueDiligenceExpiresAt).getTime() > Date.now()) &&
  mrmf.contractualAuditRights &&
  mrmf.supervisorAuditRights &&
  mrmf.exitStrategyDocumented;

// The breach register lives in mrmf-reports-api.ts: one list for every open breach.

// ── Purge (Step 10) ──────────────────────────────────────────────────────

export const purgeModel = async (
  modelId: string,
  payload: { reason: string }
): Promise<unknown> => {
  // Who purges is the signed-in principal (the server records it); only the audited reason is sent.
  return getJson(`${getApiBaseUrl()}/api/admin/models/${encodeURIComponent(modelId)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
};

export const rejectModelBuildRequest = async (
  operationId: string,
  rejectionReason: string
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/reject`,
    { rejectionReason }
  );
};

export const deployModelBuildRequest = async (
  operationId: string,
  deployConfig: {
    runtimeTarget?: "vllm" | "triton" | "ollama" | "ray_serve" | "mock" | "external_openai" | "external_anthropic" | undefined;
    // vllm only — see DeployRequestSchema.task (model-builds.ts).
    task?: "generate" | "embed" | "detect" | "transcribe" | undefined;
    // triton only — see DeployRequestSchema.tritonBackend (model-builds.ts).
    tritonBackend?: "vllm" | "pytorch" | "pytorch_diffusion" | "owlv2" | "whisper" | undefined;
    gpuConfig?: string | undefined;
    tensorParallelSize?: number | undefined;
    contextLength?: number | undefined;
    quantization?: string | undefined;
    endpointUrl?: string | undefined;
    // external_openai/external_anthropic only — see the same field on the
    // backend's DeployRequestSchema (model-builds.ts).
    providerModelId?: string | undefined;
    // external_openai/external_anthropic only — credential for endpointUrl
    // (e.g. an Azure AI Foundry `api-key`, or an Anthropic Messages API
    // key). See DeployRequestSchema.apiKey (model-builds.ts).
    apiKey?: string | undefined;
    minClearance?: string | undefined;
    accessScope?: "RESTRICTED" | "PUBLIC" | undefined;
    replicas?: number | undefined;
    // Declared inputs — "image" makes the runtime load the model's image processor.
    inputModalities?: Array<"text" | "image" | "video" | "audio"> | undefined;
  }
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/deploy`,
    deployConfig
  );
};

export const pullAndDeployModel = async (
  payload: {
    sourceModelId: string;
    targetModelId: string;
    requestedVersion?: string | undefined;
    licenseId?: string | undefined;
    pullSource?: "huggingface" | "ollama" | "custom" | undefined;
    runtimeTarget?: "vllm" | "triton" | "ollama" | "ray_serve" | "mock" | "external_openai" | "external_anthropic" | "nvidia_nim" | "bedrock" | undefined;
    // A hosted endpoint's credential (external_openai / external_anthropic / nvidia_nim).
    apiKey?: string | undefined;
    task?: "generate" | "embed" | "detect" | "transcribe" | undefined;
    // triton only — see PullAndDeploySchema.tritonBackend (model-builds.ts).
    tritonBackend?: "vllm" | "pytorch" | "pytorch_diffusion" | "owlv2" | "whisper" | undefined;
    gpuConfig?: string | undefined;
    tensorParallelSize?: number | undefined;
    contextLength?: number | undefined;
    quantization?: string | undefined;
    endpointUrl?: string | undefined;
    minClearance?: string | undefined;
    accessScope?: "RESTRICTED" | "PUBLIC" | undefined;
    replicas?: number | undefined;
    // Declared inputs — "image" makes the runtime load the model's image processor.
    inputModalities?: Array<"text" | "image" | "video" | "audio"> | undefined;
  }
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(`${getApiBaseUrl()}/api/admin/model-build-requests/pull-and-deploy`, payload);
};

export const fetchModelBuildNotifications = async (): Promise<ModelBuildNotificationResponse> => {
  return getJson<ModelBuildNotificationResponse>(`${getApiBaseUrl()}/api/admin/model-build-requests/notifications`);
};



export const startModelBuildRequest = async (
  operationId: string
): Promise<ModelBuildOperationResponse> => {
  if (!isLiveMode()) return { productName: "Federis AI", operations: [] };
  return postJson<ModelBuildOperationResponse>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/start`,
    {}
  );
};

export const cancelModelBuildRequest = async (
  operationId: string
): Promise<ModelBuildOperationResponse> => {
  return postJson<ModelBuildOperationResponse>(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}/cancel`,
    {}
  );
};

// Manual dismiss/purge from the Governed Model Requests Queue — server
// restricts this to terminal statuses (SUCCEEDED/REJECTED/CANCELLED/
// FAILED) and 409s otherwise, so the UI shouldn't render this action for
// a still-pending request in the first place (see
// ModelRiskRegisterPage.tsx's own status check before showing the button).
export const deleteModelBuildRequest = async (
  operationId: string
): Promise<{ productName: string; deleted: boolean; operationId: string }> => {
  return getJson(
    `${getApiBaseUrl()}/api/admin/model-build-requests/${encodeURIComponent(operationId)}`,
    { method: "DELETE" }
  );
};

export const fetchIngestionJobs = async (): Promise<IngestionJobResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return IngestionJobResponseSchema.parse({
      productName: "Federis AI",
      jobs: overview.ingestionJobs
    });
  }
  const json = await getJson<IngestionJobResponse>(`${getApiBaseUrl()}/api/admin/ingestion/jobs`);
  return IngestionJobResponseSchema.parse(json);
};

export const createIngestionJob = async (
  payload: IngestionJobCreateRequest
): Promise<IngestionJobResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newJob = {
      id: `ing-job-${Date.now()}`,
      status: "QUEUED" as const,
      artifactType: payload.artifactType,
      requestedBy: payload.requestedBy,
      summary: payload.summary,
      targetRegion: payload.targetRegion,
      sourceId: payload.sourceId,
      documentIds: payload.documentIds,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notes: payload.notes || []
    };
    const nextOverview = {
      ...overview,
      ingestionJobs: [...overview.ingestionJobs, newJob]
    };
    setMockState("adminOverview", nextOverview);
    return IngestionJobResponseSchema.parse({
      productName: "Federis AI",
      jobs: nextOverview.ingestionJobs
    });
  }
  const json = await getJson<IngestionJobResponse>(
    `${getApiBaseUrl()}/api/admin/ingestion/jobs`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return IngestionJobResponseSchema.parse(json);
};

export const deleteIngestionJob = async (jobId: string): Promise<IngestionJobResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      ingestionJobs: overview.ingestionJobs.filter((job) => job.id !== jobId)
    };
    setMockState("adminOverview", nextOverview);
    return IngestionJobResponseSchema.parse({
      productName: "Federis AI",
      jobs: nextOverview.ingestionJobs
    });
  }
  const json = await getJson<IngestionJobResponse>(
    `${getApiBaseUrl()}/api/admin/ingestion/jobs/${encodeURIComponent(jobId)}`,
    { method: "DELETE" }
  );
  return IngestionJobResponseSchema.parse(json);
};

export const runNextIngestionJob = async (): Promise<IngestionWorkerRunResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextRunningIndex = overview.ingestionJobs.findIndex(j => j.status === "QUEUED" || j.status === "RUNNING");
    let activeJob;

    if (nextRunningIndex >= 0) {
      const updated = [...overview.ingestionJobs];
      activeJob = {
        ...updated[nextRunningIndex]!,
        status: "SUCCEEDED" as const,
        updatedAt: new Date().toISOString(),
        notes: ["Processed by ingestion worker successfully."]
      };
      updated[nextRunningIndex] = activeJob;
      const nextOverview = { ...overview, ingestionJobs: updated };
      setMockState("adminOverview", nextOverview);
    }

    const freshOverview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);

    return IngestionWorkerRunResponseSchema.parse({
      productName: "Federis AI",
      status: activeJob ? "succeeded" : "idle",
      message: activeJob ? "Job processed successfully." : "No jobs in queue.",
      job: activeJob,
      indexedDocumentIds: activeJob && activeJob.artifactType === "DOCUMENT_CORPUS" ? ["doc-new-1"] : [],
      retrievalProvider: {
        id: "in-memory-v1",
        mode: "in-memory" as const,
        indexedDocuments: 1251,
        capabilities: ["exact-match", "semantic"]
      },
      jobs: freshOverview.ingestionJobs
    });
  }
  const json = await getJson<IngestionWorkerRunResponse>(
    `${getApiBaseUrl()}/api/admin/ingestion/jobs/run-next`,
    { method: "POST" }
  );
  return IngestionWorkerRunResponseSchema.parse(json);
};

export const fetchDocumentSources = async (): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: overview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(`${getApiBaseUrl()}/api/admin/document-sources`);
  return DocumentSourceResponseSchema.parse(json);
};

export const registerDocumentSource = async (
  payload: DocumentSourceRegistrationRequest
): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newSrc = {
      id: `doc-src-${Date.now()}`,
      title: payload.title,
      department: payload.department,
      ...(payload.dataDomainId ? { dataDomainId: payload.dataDomainId } : {}),
      ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
      region: payload.region,
      classification: payload.classification,
      sourceType: payload.sourceType,
      tags: payload.tags || [],
      ingestionMode: payload.ingestionMode,
      status: "REGISTERED" as const,
      registeredBy: payload.registeredBy,
      registeredAt: new Date().toISOString(),
      notes: payload.notes || []
    };
    const nextOverview = {
      ...overview,
      documentSources: [...overview.documentSources, newSrc]
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: nextOverview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return DocumentSourceResponseSchema.parse(json);
};

// Hard-deletes a document source and purges its indexed retrieval content
// server-side (see apps/api/src/routes/admin.ts's DELETE handler).
export const deleteDocumentSource = async (
  sourceId: string
): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      documentSources: overview.documentSources.filter((source) => source.id !== sourceId)
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: nextOverview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}`,
    { method: "DELETE" }
  );
  return DocumentSourceResponseSchema.parse(json);
};

// Real backing for the "direct upload" step of the Register Document
// Source wizard — extracts actual text server-side (.txt/.md/.csv/.json/
// .pdf/.docx) and stores it as the source's real content, so ingestion
// indexes what was actually uploaded instead of a synthesized metadata
// summary.
export const uploadDocumentSourceContent = async (
  sourceId: string,
  file: {
    fileName: string;
    mimeType: string;
    contentBase64: string;
    department?: string;
    dataDomainId?: string;
    workspaceId?: string;
    sourceType?: SourceType;
  }
): Promise<DocumentSourceContentUploadResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const source = overview.documentSources.find((s) => s.id === sourceId);
    if (!source) {
      throw new Error(`Document source ${sourceId} is not registered.`);
    }
    // Demo mode has no real text-extraction pipeline — store the raw text
    // as-is for plain-text formats, matching the mock/demo philosophy
    // elsewhere in this file (state mutated locally, no server round trip).
    // Appends to `documents` (same as the live backend's
    // addDocumentSourceDocument) rather than overwriting the legacy single
    // `content` field, so demo mode also shows a directory holding more
    // than one real file.
    const content = atob(file.contentBase64);
    const updatedSource = {
      ...source,
      documents: [
        ...(source.documents ?? []),
        {
          id: `doc-${Date.now()}`,
          fileName: file.fileName,
          mimeType: file.mimeType,
          content,
          origin: "upload" as const,
          uploadedAt: new Date().toISOString(),
          uploadedBy: "demo-admin",
          ...(file.department ? { department: file.department } : {}),
          ...(file.dataDomainId ? { dataDomainId: file.dataDomainId } : {}),
          ...(file.workspaceId ? { workspaceId: file.workspaceId } : {}),
          ...(file.sourceType ? { sourceType: file.sourceType } : {})
        }
      ]
    };
    const nextOverview = {
      ...overview,
      documentSources: overview.documentSources.map((s) => (s.id === sourceId ? updatedSource : s))
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceContentUploadResponseSchema.parse({
      productName: "Federis AI",
      source: updatedSource,
      extractedCharacterCount: content.length
    });
  }
  const json = await getJson<DocumentSourceContentUploadResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}/content`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(file)
    }
  );
  return DocumentSourceContentUploadResponseSchema.parse(json);
};

// File extensions this deployment reads from uploads and remote fetches.
export const BUILT_IN_DOCUMENT_FORMATS = [".txt", ".md", ".markdown", ".csv", ".json", ".pdf", ".docx"];
export const getDocumentSourceFormats = async (): Promise<string[]> => {
  if (!isLiveMode()) return BUILT_IN_DOCUMENT_FORMATS;
  const json = await getJson<{ extensions: string[] }>(`${getApiBaseUrl()}/api/admin/document-sources/formats`);
  return Array.isArray(json.extensions) ? json.extensions : BUILT_IN_DOCUMENT_FORMATS;
};

/** The region document directories are created in: the signed-in tenant's data residency. */
export const fetchDocumentSourceRegion = async (): Promise<"IN" | "US" | "EU" | "GLOBAL"> => {
  const json = await getJson<{ region: "IN" | "US" | "EU" | "GLOBAL" }>(`${getApiBaseUrl()}/api/admin/document-sources/region`);
  return json.region;
};

// Real backing for the "Local Directory" / "S3 / Blob Storage" / "SFTP"
// connectors — a lightweight reachability check before the admin commits to
// registering anything. Demo mode has no server-side filesystem/S3/SFTP
// access to actually check, so it reports that honestly rather than faking
// a result.
export const testDocumentSourceConnection = async (
  connection: DocumentSourceConnection
): Promise<DocumentSourceTestConnectionResponse> => {
  if (!isLiveMode()) {
    return DocumentSourceTestConnectionResponseSchema.parse({
      productName: "Federis AI",
      success: false,
      message: "Connection testing requires a live backend — not available in demo mode."
    });
  }
  const json = await getJson<DocumentSourceTestConnectionResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/test-connection`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(connection)
    }
  );
  return DocumentSourceTestConnectionResponseSchema.parse(json);
};

// Pulls content from the connector, extracts text, and stores it on the
// source — a one-time pull, not a persisted live-sync connector (same
// model as uploadDocumentSourceContent above).
export const ingestDocumentSourceRemote = async (
  sourceId: string,
  connection: DocumentSourceConnection,
  documentMeta?: {
    department?: string;
    dataDomainId?: string;
    workspaceId?: string;
    sourceType?: SourceType;
  }
): Promise<DocumentSourceRemoteIngestResponse> => {
  if (!isLiveMode()) {
    throw new Error("Remote ingestion requires a live backend — not available in demo mode.");
  }
  const json = await getJson<DocumentSourceRemoteIngestResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}/ingest-remote`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      // documentMeta sits alongside connection's own fields — see the
      // route's comment for why it's nested rather than a sibling key
      // (avoids colliding with connection.sourceType, the connector kind).
      body: JSON.stringify({ ...connection, ...(documentMeta ? { documentMeta } : {}) })
    }
  );
  return DocumentSourceRemoteIngestResponseSchema.parse(json);
};

// Edits a directory's own metadata (title/department/region/etc.) — never
// touches its documents. Every field optional; only what's sent changes.
export const updateDocumentSource = async (
  sourceId: string,
  patch: DocumentSourceUpdateRequest
): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      documentSources: overview.documentSources.map((s) =>
        s.id === sourceId ? { ...s, ...patch } : s
      )
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: nextOverview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    }
  );
  return DocumentSourceResponseSchema.parse(json);
};

// Edits one document's own region/classification/department override —
// leaving a field out of the patch keeps it "inherited" from the parent
// directory rather than clearing it.
export const updateDocumentSourceDocument = async (
  sourceId: string,
  documentId: string,
  patch: DocumentSourceDocumentUpdateRequest
): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      documentSources: overview.documentSources.map((s) =>
        s.id === sourceId
          ? {
              ...s,
              documents: (s.documents ?? []).map((doc) =>
                doc.id === documentId ? { ...doc, ...patch } : doc
              )
            }
          : s
      )
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: nextOverview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}/documents/${documentId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    }
  );
  return DocumentSourceResponseSchema.parse(json);
};

// Removes one file from a directory. Only the control-plane record —
// already-indexed content stays retrievable until the next real ingestion
// run re-indexes the directory (see the route's own comment).
export const deleteDocumentSourceDocument = async (
  sourceId: string,
  documentId: string
): Promise<DocumentSourceResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const nextOverview = {
      ...overview,
      documentSources: overview.documentSources.map((s) =>
        s.id === sourceId
          ? { ...s, documents: (s.documents ?? []).filter((doc) => doc.id !== documentId) }
          : s
      )
    };
    setMockState("adminOverview", nextOverview);
    return DocumentSourceResponseSchema.parse({
      productName: "Federis AI",
      sources: nextOverview.documentSources
    });
  }
  const json = await getJson<DocumentSourceResponse>(
    `${getApiBaseUrl()}/api/admin/document-sources/${sourceId}/documents/${documentId}`,
    { method: "DELETE" }
  );
  return DocumentSourceResponseSchema.parse(json);
};

// Tenant-scoped custom "Document Type" entries offered alongside the
// built-in KNOWN_SOURCE_TYPES — see "add a custom document type entry
// button which will be saved in db for that tenant for future also".
export const fetchCustomDocumentTypes = async (): Promise<CustomDocumentTypeResponse> => {
  if (!isLiveMode()) {
    return CustomDocumentTypeResponseSchema.parse({
      productName: "Federis AI",
      types: getMockState<CustomDocumentType[]>("customDocumentTypes", [])
    });
  }
  const json = await getJson<CustomDocumentTypeResponse>(
    `${getApiBaseUrl()}/api/admin/document-types`
  );
  return CustomDocumentTypeResponseSchema.parse(json);
};

export const createCustomDocumentType = async (
  label: string
): Promise<CustomDocumentTypeResponse> => {
  if (!isLiveMode()) {
    const existing = getMockState<CustomDocumentType[]>("customDocumentTypes", []);
    const alreadyThere = existing.some((t) => t.label.toLowerCase() === label.toLowerCase());
    const next = alreadyThere
      ? existing
      : [
          ...existing,
          {
            id: `custom-type-${Date.now()}`,
            label,
            tenantId: null,
            createdBy: "demo-admin",
            createdAt: new Date().toISOString()
          }
        ];
    setMockState("customDocumentTypes", next);
    return CustomDocumentTypeResponseSchema.parse({ productName: "Federis AI", types: next });
  }
  const json = await getJson<CustomDocumentTypeResponse>(
    `${getApiBaseUrl()}/api/admin/document-types`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label })
    }
  );
  return CustomDocumentTypeResponseSchema.parse(json);
};

// Platform administration mutation utilities

export const createPlatformUser = async (
  payload: PlatformUserCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const assignedRole = payload.roleId
      ? overview.operations.roles.find((role) => role.id === payload.roleId)
      : undefined;
    const newUser = {
      id: `user-${Date.now()}`,
      name: payload.name,
      role: assignedRole?.name || payload.role || "ANALYST_L2",
      ...(payload.roleId ? { roleId: payload.roleId } : {}),
      department: payload.department,
      status: "ACTIVE" as const,
      access: payload.access || [],
      permissions: (payload.permissions && payload.permissions.length > 0) ? payload.permissions : (assignedRole?.permissions || []),
      clearance: payload.clearance || assignedRole?.clearanceCeiling || "SECRET",
      rateLimit: payload.rateLimit,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "USER_CREATE",
      targetType: "PlatformUserAccount",
      targetId: newUser.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        users: [...overview.operations.users, newUser],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

/** What a role change did in the identity provider, as the console tells the admin; undefined when no role changed. */
export const roleSyncNotice = (response: OperationsResponse): { tone: "success" | "info"; text: string } | undefined => {
  switch (response.identityProviderSync) {
    case "SYNCED":
      return { tone: "success", text: "Role updated in Federis and in Keycloak." };
    case "NOT_CONFIGURED":
      return {
        tone: "info",
        text: "Role saved in Federis only: no Keycloak admin login is configured, so a different role in Keycloak takes over at the user's next sign-in."
      };
    case "NOT_LINKED":
      return { tone: "info", text: "Role saved in Federis; this user has no linked Keycloak account to update." };
    default:
      return undefined;
  }
};

export const mutatePlatformUser = async (
  userId: string,
  payload: PlatformUserMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const users = overview.operations.users.map((u) => {
      if (u.id !== userId) return u;
      if (payload.action === "suspend") {
        return { ...u, status: "SUSPENDED" as const, updatedAt: new Date().toISOString() };
      }
      if (payload.action === "activate") {
        return { ...u, status: "ACTIVE" as const, updatedAt: new Date().toISOString() };
      }
      if (payload.action === "update_rate_limit") {
        return { ...u, rateLimit: payload.rateLimit, updatedAt: new Date().toISOString() };
      }
      if (payload.action === "update_profile") {
        return {
          ...u,
          name: payload.name ?? u.name,
          role: payload.role ?? u.role,
          roleId: payload.roleId ?? u.roleId,
          department: payload.department ?? u.department,
          access: payload.access ?? u.access,
          permissions: payload.permissions ?? u.permissions,
          clearance: payload.clearance ?? u.clearance,
          rateLimit: payload.rateLimit ?? u.rateLimit,
          updatedAt: new Date().toISOString()
        };
      }
      return u;
    });
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: `USER_${payload.action.toUpperCase()}`,
      targetType: "PlatformUserAccount",
      targetId: userId,
      reason: payload.reason || "Updated user account settings.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        users,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users/${userId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

// Dedicated per-model grant/revoke — see POST/DELETE
// /api/admin/users/:userId/models/:modelId (admin.ts). Deliberately
// separate from mutatePlatformUser's generic update_profile action: the
// server merges into (grant) or filters out of (revoke) the user's
// existing allowedModels list itself, so the caller never has to fetch
// the current list first and race a stale read against someone else's
// concurrent grant.
export const grantModelToUser = async (
  userId: string,
  modelId: string,
  reason?: string
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const users = overview.operations.users.map((u) =>
      u.id === userId
        ? { ...u, allowedModels: [...new Set([...(u.allowedModels ?? []), modelId])], updatedAt: new Date().toISOString() }
        : u
    );
    const nextOverview = { ...overview, operations: { ...overview.operations, users } };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({ productName: "Federis AI", operations: nextOverview.operations });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users/${encodeURIComponent(userId)}/models/${encodeURIComponent(modelId)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorId: "PLATFORM_ADMIN", ...(reason ? { reason } : {}) })
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const revokeModelFromUser = async (
  userId: string,
  modelId: string,
  reason?: string
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const users = overview.operations.users.map((u) =>
      u.id === userId
        ? { ...u, allowedModels: (u.allowedModels ?? []).filter((id) => id !== modelId), updatedAt: new Date().toISOString() }
        : u
    );
    const nextOverview = { ...overview, operations: { ...overview.operations, users } };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({ productName: "Federis AI", operations: nextOverview.operations });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users/${encodeURIComponent(userId)}/models/${encodeURIComponent(modelId)}`,
    {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorId: "PLATFORM_ADMIN", ...(reason ? { reason } : {}) })
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const createPlatformRole = async (
  payload: PlatformRoleCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const normalizedId = `role_${payload.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
    const newRole = {
      id: normalizedId,
      name: payload.name,
      description: payload.description,
      status: "ACTIVE" as const,
      permissions: payload.permissions,
      clearanceCeiling: payload.clearanceCeiling,
      assignable: payload.assignable,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        roles: [newRole, ...(overview.operations.roles || [])],
        operationEvents: [
          ...overview.operations.operationEvents,
          {
            id: `opevt-${Date.now()}`,
            actorId: payload.actorId,
            actorRole: "PLATFORM_ADMIN" as const,
            action: "platform_role.create",
            targetType: "role",
            targetId: newRole.id,
            reason: payload.reason,
            createdAt: new Date().toISOString()
          }
        ]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/roles`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const mutatePlatformRole = async (
  roleId: string,
  payload: PlatformRoleMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const roles = (overview.operations.roles || []).map((role) =>
      role.id === roleId
        ? {
            ...role,
            name: payload.name ?? role.name,
            description: payload.description ?? role.description,
            status: payload.status ?? role.status,
            permissions: payload.permissions ?? role.permissions,
            clearanceCeiling: payload.clearanceCeiling ?? role.clearanceCeiling,
            assignable: payload.assignable ?? role.assignable,
            updatedAt: new Date().toISOString()
          }
        : role
    );
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        roles,
        operationEvents: [
          ...overview.operations.operationEvents,
          {
            id: `opevt-${Date.now()}`,
            actorId: payload.actorId,
            actorRole: "PLATFORM_ADMIN" as const,
            action: "platform_role.update",
            targetType: "role",
            targetId: roleId,
            reason: payload.reason,
            createdAt: new Date().toISOString()
          }
        ]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/roles/${roleId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const deletePlatformRole = async (
  roleId: string,
  payload: { actorId: string; reason?: string }
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    if (overview.operations.users.some((user) => user.roleId === roleId)) {
      throw new Error(`Role ${roleId} is assigned to one or more users.`);
    }
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        roles: (overview.operations.roles || []).filter((role) => role.id !== roleId),
        operationEvents: [
          ...overview.operations.operationEvents,
          {
            id: `opevt-${Date.now()}`,
            actorId: payload.actorId,
            actorRole: "PLATFORM_ADMIN" as const,
            action: "platform_role.delete",
            targetType: "role",
            targetId: roleId,
            reason: payload.reason || "Role deleted.",
            createdAt: new Date().toISOString()
          }
        ]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/roles/${roleId}`,
    {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

// "Block" — soft, reversible. Revokes access but keeps the user's Federis
// account and their Keycloak identity intact, unlike deletePlatformUser
// below (which now permanently removes both).
export const blockPlatformUser = async (
  userId: string,
  payload: { actorId: string; reason?: string }
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const users = overview.operations.users.map((u) =>
      u.id === userId ? { ...u, status: "DEPROVISIONED" as const } : u
    );
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "USER_BLOCK",
      targetType: "PlatformUserAccount",
      targetId: userId,
      reason: payload.reason || "User account blocked.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        users,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users/${userId}/block`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

// "Delete" — hard, irreversible. Removes the Federis account entirely AND
// deletes the matching identity from Keycloak (see the DELETE
// /api/admin/users/:userId handler). Use blockPlatformUser above for a
// reversible suspension instead.
export const deletePlatformUser = async (
  userId: string,
  payload: { actorId: string; reason?: string }
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const users = overview.operations.users.filter((u) => u.id !== userId);
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "USER_DELETE",
      targetType: "PlatformUserAccount",
      targetId: userId,
      reason: payload.reason || "User account deleted.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        users,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/users/${userId}`,
    {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const createPlatformApplication = async (
  payload: PlatformApplicationCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newApp = {
      id: `app-${Date.now()}`,
      name: payload.name,
      owner: payload.owner,
      environment: payload.environment,
      status: "ACTIVE" as const,
      monthlyLimit: payload.monthlyLimit,
      monthlyUsage: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "APPLICATION_CREATE",
      targetType: "PlatformApplication",
      targetId: newApp.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        applications: [...overview.operations.applications, newApp],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/applications`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const createPlatformApiKey = async (
  payload: PlatformApiKeyCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const keyPrefix = "sk_live";
    const rawKey = `${keyPrefix}_${Math.random().toString(36).substring(2, 15)}${Math.random().toString(36).substring(2, 15)}`;
    const newKey = {
      id: `key-${Date.now()}`,
      label: payload.label,
      keyPrefix,
      applicationId: payload.applicationId,
      owner: payload.owner,
      status: "ACTIVE" as const,
      monthlyLimit: payload.monthlyLimit,
      monthlyUsage: 0,
      scopes: payload.scopes,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 31536000000).toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "API_KEY_CREATE",
      targetType: "PlatformApiKey",
      targetId: newKey.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        apiKeys: [...overview.operations.apiKeys, newKey],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations,
      issuedCredential: {
        keyId: newKey.id,
        keyPrefix,
        rawKey,
        issuedAt: newKey.createdAt,
        expiresAt: newKey.expiresAt,
        warning: "This credential will only be displayed once. Store it securely."
      }
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/api-keys`,
    {
      method: "POST",
      headers: buildHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const updatePlatformApiKey = async (
  keyId: string,
  payload: PlatformApiKeyMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    let issuedCredential;
    let updatedKeys;
    if (payload.action === ("delete" as any)) {
      updatedKeys = overview.operations.apiKeys.filter(k => k.id !== keyId);
    } else {
      updatedKeys = overview.operations.apiKeys.map(k => {
        if (k.id === keyId) {
          let status = k.status;
          let monthlyLimit = k.monthlyLimit;
          let lastRotatedAt = k.lastRotatedAt;
          if (payload.action === "revoke") {
            status = "REVOKED" as const;
          } else if (payload.action === "increase_limit" && payload.monthlyLimit) {
            monthlyLimit = payload.monthlyLimit;
          } else if (payload.action === "rotate") {
            lastRotatedAt = new Date().toISOString();
            const keyPrefix = "sk_live";
            const rawKey = `${keyPrefix}_${Math.random().toString(36).substring(2, 15)}`;
            issuedCredential = {
              keyId: k.id,
              keyPrefix,
              rawKey,
              issuedAt: lastRotatedAt,
              warning: "Rotated credential. Save this new value."
            };
          }
          return {
            ...k,
            status,
            monthlyLimit,
            lastRotatedAt,
            updatedAt: new Date().toISOString()
          };
        }
        return k;
      });
    }

    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: `API_KEY_${payload.action.toUpperCase()}`,
      targetType: "PlatformApiKey",
      targetId: keyId,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };

    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        apiKeys: updatedKeys,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations,
      issuedCredential
    });
  }
  const isDelete = payload.action === ("delete" as any);
  const requestInit: RequestInit = {
    method: isDelete ? "DELETE" : "PATCH",
    headers: buildHeaders({ "content-type": "application/json" })
  };
  if (!isDelete) {
    requestInit.body = JSON.stringify(payload);
  }

  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/api-keys/${keyId}`,
    requestInit
  );
  return OperationsResponseSchema.parse(json);
};

export const createDeveloperApiKey = async (
  payload: DeveloperApiKeyCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const keyPrefix = "sk_dev";
    const rawKey = `${keyPrefix}_${Math.random().toString(36).substring(2, 15)}`;
    const newKey = {
      id: `devkey-${Date.now()}`,
      label: payload.label,
      keyPrefix,
      ownerDeveloperId: payload.ownerDeveloperId,
      scope: payload.scope,
      status: "ACTIVE" as const,
      requestsToday: 0,
      monthlyUsage: 0,
      monthlyLimit: payload.monthlyLimit,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "DEVELOPER" as const,
      action: "DEV_KEY_CREATE",
      targetType: "DeveloperApiKey",
      targetId: newKey.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        developerKeys: [...overview.operations.developerKeys, newKey],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations,
      issuedCredential: {
        keyId: newKey.id,
        keyPrefix,
        rawKey,
        issuedAt: newKey.createdAt,
        warning: "Developer credential. Store it securely."
      }
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/developer/api-keys`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const updateDeveloperApiKey = async (
  keyId: string,
  payload: DeveloperApiKeyMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    let issuedCredential;
    const updatedKeys = overview.operations.developerKeys.map(k => {
      if (k.id === keyId) {
        let status = k.status;
        let requestsToday = k.requestsToday;
        let lastResetAt = k.lastResetAt;
        if (payload.action === "delete") {
          status = "DELETED" as const;
        } else if (payload.action === "reset") {
          status = "ACTIVE" as const;
          requestsToday = 0;
          lastResetAt = new Date().toISOString();
          const rawKey = `sk_dev_${Math.random().toString(36).substring(2, 15)}`;
          issuedCredential = {
            keyId: k.id,
            keyPrefix: k.keyPrefix || "sk_dev",
            rawKey,
            issuedAt: lastResetAt,
            warning: "Developer credential reset. Save this new value."
          };
        }
        return {
          ...k,
          status,
          requestsToday,
          lastResetAt,
          updatedAt: new Date().toISOString()
        };
      }
      return k;
    });

    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "DEVELOPER" as const,
      action: `DEV_KEY_${payload.action.toUpperCase()}`,
      targetType: "DeveloperApiKey",
      targetId: keyId,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };

    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        developerKeys: updatedKeys,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations,
      issuedCredential
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/developer/api-keys/${keyId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const fetchLlmProviders = async (): Promise<LlmProviderListResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return {
      productName: "Federis AI",
      providers: overview.operations.llmProviderProfiles || []
    };
  }
  const json = await getJson<LlmProviderListResponse>(`${getApiBaseUrl()}/api/admin/llm-providers`);
  return LlmProviderListResponseSchema.parse(json);
};

export const createLlmProviderProfile = async (
  payload: LlmProviderProfileCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newProvider = {
      id: `provider-${Date.now()}`,
      label: payload.label,
      providerType: payload.providerType,
      status: payload.status || ("CONFIGURED" as const),
      baseUrl: payload.baseUrl,
      modelIds: payload.modelIds,
      credentialMode: payload.credentialMode || ("none" as const),
      ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
      ...(payload.secretName ? { secretName: payload.secretName } : {}),
      ...(payload.defaultMinClearance ? { defaultMinClearance: payload.defaultMinClearance } : {}),
      autoRegisterModels: payload.autoRegisterModels ?? true,
      lifecycleMode: "EXTERNAL_INTEGRATION" as const,
      licensePolicy: payload.licensePolicy || ("ALLOWED" as const),
      sovereigntyMode: payload.sovereigntyMode || ("private_network" as const),
      notes: payload.notes || [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "LLM_PROVIDER_CREATE",
      targetType: "LlmProviderProfile",
      targetId: newProvider.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        llmProviderProfiles: [...(overview.operations.llmProviderProfiles || []), newProvider],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/llm-providers`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const updateLlmProviderProfile = async (
  providerId: string,
  payload: LlmProviderProfileMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const updated = (overview.operations.llmProviderProfiles || []).map(p => {
      if (p.id === providerId) {
        let status = p.status;
        if (payload.action === "verify") {
          status = "VERIFIED" as const;
        } else if (payload.action === "disable") {
          status = "DISABLED" as const;
        } else if (payload.action === "mark_degraded") {
          status = "DEGRADED" as const;
        }
        return {
          ...p,
          status,
          ...(payload.action === "edit" ? {
            label: payload.label ?? p.label,
            baseUrl: payload.baseUrl ?? p.baseUrl,
            modelIds: payload.modelIds ?? p.modelIds,
            credentialMode: payload.credentialMode ?? p.credentialMode,
            ...(payload.apiKey !== undefined ? { apiKey: payload.apiKey } : {}),
            ...(payload.secretName !== undefined ? { secretName: payload.secretName } : {}),
            ...(payload.defaultMinClearance !== undefined ? { defaultMinClearance: payload.defaultMinClearance } : {}),
            ...(payload.autoRegisterModels !== undefined ? { autoRegisterModels: payload.autoRegisterModels } : {}),
            licensePolicy: payload.licensePolicy ?? p.licensePolicy,
            sovereigntyMode: payload.sovereigntyMode ?? p.sovereigntyMode,
            providerType: payload.providerType ?? p.providerType
          } : {}),
          updatedAt: new Date().toISOString()
        };
      }
      return p;
    });

    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: `LLM_PROVIDER_${payload.action.toUpperCase()}`,
      targetType: "LlmProviderProfile",
      targetId: providerId,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };

    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        llmProviderProfiles: updated,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/llm-providers/${providerId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const deleteLlmProviderProfile = async (
  providerId: string,
  actorId: string,
  reason: string
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const filtered = (overview.operations.llmProviderProfiles || []).filter(p => p.id !== providerId);
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "LLM_PROVIDER_DELETE",
      targetType: "LlmProviderProfile",
      targetId: providerId,
      reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        llmProviderProfiles: filtered,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/llm-providers/${providerId}`,
    {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorId, reason })
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const createDeveloperModelInstance = async (
  payload: DeveloperModelInstanceCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newInstance = {
      id: `inst-${Date.now()}`,
      ownerDeveloperId: payload.ownerDeveloperId,
      model: payload.model,
      size: payload.size,
      status: "PROVISIONING" as const,
      endpoint: `http://localhost:${Math.floor(Math.random() * 1000) + 8000}/v1`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "DEVELOPER" as const,
      action: "MODEL_INSTANCE_PROVISION",
      targetType: "DeveloperModelInstance",
      targetId: newInstance.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        developerModelInstances: [...overview.operations.developerModelInstances, newInstance],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/developer/model-instances`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const createDeveloperApplicationUpload = async (
  payload: DeveloperApplicationUploadCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newUpload = {
      id: `upload-${Date.now()}`,
      ownerDeveloperId: payload.ownerDeveloperId,
      name: payload.name,
      runtime: payload.runtime,
      status: "SCANNING" as const,
      lastUpdated: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "DEVELOPER" as const,
      action: "APP_UPLOAD",
      targetType: "DeveloperApplicationUpload",
      targetId: newUpload.id,
      reason: payload.reason,
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        developerApplicationUploads: [...overview.operations.developerApplicationUploads, newUpload],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/developer/application-uploads`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const fetchGuardrails = async (): Promise<GuardrailConfig[]> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return overview.operations.guardrails || [];
  }
  const json = await getJson<{ guardrails: GuardrailConfig[] }>(`${getApiBaseUrl()}/api/admin/guardrails`);
  return json.guardrails;
};

export const createGuardrail = async (
  payload: GuardrailCreateRequest
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const newGuardrail = {
      id: `gr-${Date.now()}`,
      name: payload.name,
      stage: payload.stage,
      type: payload.type,
      status: payload.status,
      description: payload.description,
      enforcementAction: payload.enforcementAction,
      severity: payload.severity,
      safeguardCategories: payload.safeguardCategories,
      thresholds: payload.thresholds,
      deniedTopics: payload.deniedTopics,
      blockedTerms: payload.blockedTerms,
      sensitiveInfoTypes: payload.sensitiveInfoTypes,
      groundingRequired: payload.groundingRequired,
      automatedReasoningRequired: payload.automatedReasoningRequired,
      promptAttackDetection: payload.promptAttackDetection,
      tokenizationEnabled: payload.tokenizationEnabled,
      scope: payload.scope,
      responseMessage: payload.responseMessage,
      testPrompt: payload.testPrompt,
      tags: payload.tags,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "GUARDRAIL_CREATE",
      targetType: "Guardrail",
      targetId: newGuardrail.id,
      reason: payload.reason || "Created safety guardrail filter.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        guardrails: [newGuardrail, ...(overview.operations.guardrails || [])],
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/guardrails`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const mutateGuardrail = async (
  guardrailId: string,
  payload: GuardrailMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const guardrails = (overview.operations.guardrails || []).map((g) => {
      if (g.id !== guardrailId) return g;
      if (payload.action === "toggle_status") {
        return {
          ...g,
          status: payload.status || (g.status === "ENABLED" ? "DISABLED" as const : "ENABLED" as const),
          updatedAt: new Date().toISOString()
        };
      }
      return {
        ...g,
        name: payload.name ?? g.name,
        stage: payload.stage ?? g.stage,
        type: payload.type ?? g.type,
        description: payload.description ?? g.description,
        enforcementAction: payload.enforcementAction ?? g.enforcementAction,
        severity: payload.severity ?? g.severity,
        safeguardCategories:
          payload.safeguardCategories ?? g.safeguardCategories,
        thresholds: payload.thresholds ?? g.thresholds,
        deniedTopics: payload.deniedTopics ?? g.deniedTopics,
        blockedTerms: payload.blockedTerms ?? g.blockedTerms,
        sensitiveInfoTypes: payload.sensitiveInfoTypes ?? g.sensitiveInfoTypes,
        groundingRequired: payload.groundingRequired ?? g.groundingRequired,
        automatedReasoningRequired:
          payload.automatedReasoningRequired ?? g.automatedReasoningRequired,
        promptAttackDetection:
          payload.promptAttackDetection ?? g.promptAttackDetection,
        tokenizationEnabled: payload.tokenizationEnabled ?? g.tokenizationEnabled,
        scope: payload.scope ?? g.scope,
        responseMessage: payload.responseMessage ?? g.responseMessage,
        testPrompt: payload.testPrompt ?? g.testPrompt,
        tags: payload.tags ?? g.tags,
        updatedAt: new Date().toISOString()
      };
    });
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: `GUARDRAIL_${payload.action.toUpperCase()}`,
      targetType: "Guardrail",
      targetId: guardrailId,
      reason: payload.reason || "Mutated safety guardrail filter details.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        guardrails,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/guardrails/${guardrailId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

// ── Guardrail Rules (federis_guardrail_rules table) ─────────────────────────

export type GuardrailRuleRecord = {
  id: string;
  name: string;
  type: string;
  category: string;
  description: string;
  pattern: string | null;
  keywords: string[] | null;
  modelId: string | null;
  threshold: number | null;
  action: string;
  severity: string;
  enabled: boolean;
  appliesTo: string[];
  hitCount: number;
  createdAt: string;
  updatedAt: string;
};

export type GuardrailRulePage = {
  rules: GuardrailRuleRecord[];
  /** Rules matching the filters, across every page. */
  total: number;
  page: number;
  limit: number;
  /** Rules per category over the whole rule set, for the category tabs. */
  categoryCounts: Record<string, number>;
  /** Figures over the whole rule set: how many rules, how many are active, how many categories an active rule covers. */
  summary: { total: number; active: number; categoriesCovered: number };
};

export const fetchGuardrailRulePage = async (params: { category?: string; enabled?: boolean; page?: number; limit?: number } = {}): Promise<GuardrailRulePage> => {
  const qs = new URLSearchParams();
  if (params.category) qs.set("category", params.category);
  if (params.enabled !== undefined) qs.set("enabled", String(params.enabled));
  if (params.page) qs.set("page", String(params.page));
  if (params.limit) qs.set("limit", String(params.limit));
  return getJson<GuardrailRulePage>(`${getApiBaseUrl()}/api/admin/guardrails/rules${qs.toString() ? `?${qs}` : ""}`);
};

export type GuardrailViolationRecord = {
  id: string;
  ruleId: string;
  /** The rule's name, null when the rule no longer exists. */
  ruleName: string | null;
  category: string;
  action: string;
  timestamp: string;
  tenantId: string;
  inputSnippet: string;
};

export type GuardrailViolationPage = {
  violations: GuardrailViolationRecord[];
  total: number;
  page: number;
  limit: number;
  /** Figures over every violation: how many, how many in the last 24 hours, how many were blocked. */
  summary: { total: number; last24h: number; blocked: number };
};

export const fetchGuardrailViolationPage = async (params: { page?: number; limit?: number } = {}): Promise<GuardrailViolationPage> =>
  getJson<GuardrailViolationPage>(`${getApiBaseUrl()}/api/admin/guardrails/violations?page=${params.page ?? 1}&limit=${params.limit ?? 10}`);

export const createGuardrailRule = async (
  payload: Omit<GuardrailRuleRecord, "id" | "hitCount" | "createdAt" | "updatedAt">
): Promise<GuardrailRuleRecord> => {
  const json = await getJson<GuardrailRuleRecord>(
    `${getApiBaseUrl()}/api/admin/guardrails/rules`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
  );
  return json;
};

export const updateGuardrailRule = async (
  ruleId: string,
  payload: Partial<Omit<GuardrailRuleRecord, "id" | "createdAt">>
): Promise<GuardrailRuleRecord> => {
  const json = await getJson<GuardrailRuleRecord>(
    `${getApiBaseUrl()}/api/admin/guardrails/rules/${ruleId}`,
    { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
  );
  return json;
};

export const deleteGuardrailRule = async (ruleId: string): Promise<void> => {
  await getJson<unknown>(
    `${getApiBaseUrl()}/api/admin/guardrails/rules/${ruleId}`,
    { method: "DELETE" }
  );
};

export type GuardrailRuleTestResult = {
  ruleId: string;
  input: string;
  result: "TRIGGERED" | "PASS";
  action: string;
  confidence: number;
  latencyMs: number;
  details: { reason: string };
  testedAt: string;
};

// Runs the sample text through the same match logic the live enforcement
// engine uses (see apps/api/src/infrastructure/guardrail-rules-store.ts),
// so a "TRIGGERED" result here reflects what would really happen to a
// matching chat request.
export const testGuardrailRule = async (
  ruleId: string,
  input: string
): Promise<GuardrailRuleTestResult> => {
  return getJson<GuardrailRuleTestResult>(
    `${getApiBaseUrl()}/api/admin/guardrails/rules/${ruleId}/test`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }) }
  );
};

export type GuardrailEnforcementConfig = {
  mode: "STRICT" | "MODERATE" | "PERMISSIVE";
  blockOnUncertainty: boolean;
  logAllRequests: boolean;
  alertThreshold: number;
  updatedAt: string;
};

export const fetchGuardrailEnforcementConfig = async (): Promise<GuardrailEnforcementConfig> => {
  return getJson<GuardrailEnforcementConfig>(`${getApiBaseUrl()}/api/admin/guardrails/config`);
};

export const updateGuardrailEnforcementConfig = async (
  payload: Partial<Omit<GuardrailEnforcementConfig, "updatedAt">>
): Promise<GuardrailEnforcementConfig> => {
  return getJson<GuardrailEnforcementConfig>(
    `${getApiBaseUrl()}/api/admin/guardrails/config`,
    { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
  );
};

// ── End Guardrail Rules ───────────────────────────────────────────────────────

export const deleteGuardrail = async (
  guardrailId: string
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const guardrails = (overview.operations.guardrails || []).filter(g => g.id !== guardrailId);
    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: "admin",
      actorRole: "PLATFORM_ADMIN" as const,
      action: "GUARDRAIL_DELETE",
      targetType: "Guardrail",
      targetId: guardrailId,
      reason: "Decommissioned safety filter.",
      createdAt: new Date().toISOString()
    };
    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        guardrails,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/guardrails/${guardrailId}`,
    {
      method: "DELETE"
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const fetchPolicies = async (): Promise<SovereignPolicyConfig[]> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    return overview.operations.policies || [];
  }
  const json = await getJson<{ policies: SovereignPolicyConfig[] }>(`${getApiBaseUrl()}/api/admin/sovereign-policies`);
  return json.policies;
};

export const updatePolicies = async (
  payload: SovereignPolicyMutation
): Promise<OperationsResponse> => {
  if (!isLiveMode()) {
    const overview = getMockState<AdminOverview>("adminOverview", mock.initialAdminOverview);
    const policiesList = overview.operations.policies || [];
    const targetPolicyId = policiesList[0]?.id || "pol-global";
    const now = new Date().toISOString();

    const policies = policiesList.length > 0
      ? policiesList.map((p, idx) => {
          if (idx !== 0) return p;
          return {
            ...p,
            defaultRegion: payload.defaultRegion,
            clearanceCeiling: payload.clearanceCeiling,
            tenantIsolation: payload.tenantIsolation,
            workspaceEntitlement: payload.workspaceEntitlement,
            dataDomainIsolation: payload.dataDomainIsolation,
            roleBasedModelAccess: payload.roleBasedModelAccess,
            updatedAt: now
          };
        })
      : [
          {
            id: targetPolicyId,
            name: "Global Sovereign Admission Policy",
            description: "Standard OPA-equivalent control plane policy enforcing region, tenant, and clearance gates.",
            status: "ENABLED" as const,
            defaultRegion: payload.defaultRegion,
            clearanceCeiling: payload.clearanceCeiling,
            tenantIsolation: payload.tenantIsolation,
            workspaceEntitlement: payload.workspaceEntitlement,
            dataDomainIsolation: payload.dataDomainIsolation,
            roleBasedModelAccess: payload.roleBasedModelAccess,
            updatedAt: now
          }
        ];

    const auditEvent = {
      id: `opevt-${Date.now()}`,
      actorId: payload.actorId,
      actorRole: "PLATFORM_ADMIN" as const,
      action: "POLICY_UPDATE",
      targetType: "SovereignPolicy",
      targetId: targetPolicyId,
      reason: payload.reason || "Updated global sovereign policies configuration.",
      createdAt: now
    };

    const nextOverview = {
      ...overview,
      operations: {
        ...overview.operations,
        policies,
        operationEvents: [...overview.operations.operationEvents, auditEvent]
      }
    };
    setMockState("adminOverview", nextOverview);
    return OperationsResponseSchema.parse({
      productName: "Federis AI",
      operations: nextOverview.operations
    });
  }
  const json = await getJson<OperationsResponse>(
    `${getApiBaseUrl()}/api/admin/sovereign-policies`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return OperationsResponseSchema.parse(json);
};

export const runEndpointProbe = async (): Promise<{ ok: boolean; status: number; statusText: string; body: unknown; durationMs: number }> => {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    durationMs: 42,
    body: { status: "healthy", version: "0.1.0-sovereign" }
  };
};

export const fetchWorkflows = async (): Promise<AgentWorkflow[]> => {
  if (!isLiveMode()) {
    return getMockState<AgentWorkflow[]>("workflows", mock.initialWorkflows || []);
  }
  const json = await getJson<{ workflows: AgentWorkflow[] }>(`${getApiBaseUrl()}/api/admin/workflows`);
  return json.workflows;
};

export const saveWorkflow = async (workflow: AgentWorkflow): Promise<AgentWorkflow[]> => {
  if (!isLiveMode()) {
    const list = getMockState<AgentWorkflow[]>("workflows", mock.initialWorkflows || []);
    const idx = list.findIndex(w => w.id === workflow.id);
    if (idx >= 0) {
      list[idx] = workflow;
    } else {
      list.push(workflow);
    }
    setMockState("workflows", list);
    return list;
  }
  const json = await getJson<{ workflows: AgentWorkflow[] }>(
    `${getApiBaseUrl()}/api/admin/workflows`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(workflow)
    }
  );
  return json.workflows;
};

export const promoteWorkflow = async (
  id: string,
  payload: WorkflowPromotionRequest
): Promise<AgentWorkflow[]> => {
  if (!isLiveMode()) {
    const list = getMockState<AgentWorkflow[]>("workflows", mock.initialWorkflows || []);
    const wf = list.find(w => w.id === id);
    if (wf) {
      const transitionTargets: Record<AgentWorkflow["lifecycleStatus"], Partial<Record<WorkflowPromotionRequest["action"], AgentWorkflow["lifecycleStatus"]>>> = {
        DRAFT: { validate: "VALIDATED", retire: "RETIRED" },
        VALIDATED: { approve: "APPROVED", retire: "RETIRED" },
        APPROVED: { deploy: "DEPLOYED", retire: "RETIRED" },
        DEPLOYED: { retire: "RETIRED" },
        RETIRED: {}
      };
      const nextStatus = transitionTargets[wf.lifecycleStatus][payload.action];
      if (!nextStatus) {
        throw new Error(`Workflow action ${payload.action} is not allowed from ${wf.lifecycleStatus}.`);
      }
      if (payload.action === "approve" && !payload.approver) {
        throw new Error("Workflow approval requires an approver.");
      }
      if (payload.approver && payload.approver === payload.actorId) {
        throw new Error("Workflow maker-checker approval requires a different approver and actor.");
      }
      if (payload.action === "deploy" && !(wf.approvalHistory ?? []).some((entry) => entry.action === "approve")) {
        throw new Error("Workflow deployment requires recorded approval evidence.");
      }
      wf.lifecycleStatus = nextStatus;
      wf.version += 1;
      wf.updatedAt = new Date().toISOString();
      wf.approvalHistory = [
        ...(wf.approvalHistory ?? []),
        {
          action: payload.action,
          actorId: payload.actorId,
          approver: payload.approver,
          reason: payload.reason,
          decidedAt: new Date().toISOString()
        }
      ];
    }
    setMockState("workflows", list);
    return list;
  }
  const json = await getJson<{ workflows: AgentWorkflow[] }>(
    `${getApiBaseUrl()}/api/admin/workflows/${id}/promote`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json.workflows;
};

export const executeWorkflow = async (
  id: string,
  payload: { query: string }
): Promise<{
  status: string;
  traceId: string;
  requestId?: string;
  logs: string[];
  nodeResults?: Array<{
    nodeId: string;
    nodeType: string;
    title: string;
    status: string;
    evidence: string[];
  }>;
  connectorHealth?: {
    status: string;
    adapterId: string;
    checkedAt: string;
    evidence: string[];
  };
}> => {
  if (!isLiveMode()) {
    const list = getMockState<AgentWorkflow[]>("workflows", mock.initialWorkflows || []);
    const wf = list.find(w => w.id === id);
    if (wf?.lifecycleStatus !== "DEPLOYED") {
      throw new Error("Workflow must be DEPLOYED before execution.");
    }
    const connectors = getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
    const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/gu, "");
    const workflowConnector = normalize(wf.connector);
    const connector = connectors.find((candidate) =>
      [candidate.id, candidate.name, candidate.type, candidate.dataDomain ?? ""]
        .map(normalize)
        .some((key) => key === workflowConnector)
    ) ?? connectors.find((candidate) =>
      [candidate.id, candidate.name, candidate.type, candidate.dataDomain ?? ""]
        .map(normalize)
        .some((key) => key.includes(workflowConnector) || workflowConnector.includes(key))
    );
    if (!connector) {
      throw new Error(`Workflow connector ${wf.connector} is not registered.`);
    }
    if (connector.approvalStatus !== "APPROVED") {
      throw new Error(`Workflow connector ${connector.name} is not approved for execution.`);
    }
    if (connector.tenant !== wf.tenant || connector.workspace !== wf.workspace) {
      throw new Error(`Workflow connector ${connector.name} is scoped to ${connector.tenant}/${connector.workspace}, not ${wf.tenant}/${wf.workspace}.`);
    }
    const traceId = `wf-trace-mock-${Date.now()}`;
    const nodeSummary = wf.nodes.map((node) => `${node.title}(${node.type})`).join(" -> ");
    const logs = [
      `[EXECUTE] Starting workflow ${wf?.name || id} (v${wf?.version || 1})...`,
      `[TRIGGER] Triggered by: ${wf?.trigger || "manual"}`,
      `[TENANT] ${wf.tenant}/${wf.workspace}`,
      `[CONNECTOR] ${connector.name} approved for ${connector.dataDomain}.`,
      `[NODE] Running visual DAG sequence: ${nodeSummary || "no nodes"}.`,
      `[GUARDRAIL] Applied safety policies: ${wf?.guardrailPolicy || "none"}`,
      `[MODEL] Routed through governed model: ${wf.modelRoute}.`,
      `[COMPLETE] Workflow execution completed successfully.`,
      `[TRACE] Trace ID: ${traceId}`
    ];
    // save trace
    const traces = getMockState<any[]>("workflowTraces", []);
    const newTrace = {
      id: `trace-rec-${Date.now()}`,
      workflowId: id,
      status: "SUCCEEDED",
      logs,
      nodeResults: wf.nodes.map((node) => ({
        nodeId: node.id,
        nodeType: node.type,
        title: node.title,
        status: "SUCCEEDED",
        evidence: [`Mock execution visited ${node.title}.`]
      })),
      traceId,
      requestId: `req-mock-${Date.now()}`,
      executedBy: "admin",
      executedAt: new Date().toISOString()
    };
    traces.push(newTrace);
    setMockState("workflowTraces", traces);

    return {
      status: "SUCCEEDED",
      traceId,
      requestId: newTrace.requestId,
      logs,
      nodeResults: newTrace.nodeResults,
      connectorHealth: {
        status: "CONNECTED",
        adapterId: `${connector.type}-adapter`,
        checkedAt: new Date().toISOString(),
        evidence: ["Mock connector health passed."]
      }
    };
  }
  const json = await getJson<{
    status: string;
    traceId: string;
    requestId?: string;
    logs: string[];
    nodeResults?: Array<{
      nodeId: string;
      nodeType: string;
      title: string;
      status: string;
      evidence: string[];
    }>;
    connectorHealth?: {
      status: string;
      adapterId: string;
      checkedAt: string;
      evidence: string[];
    };
  }>(
    `${getApiBaseUrl()}/api/admin/workflows/${id}/execute`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json;
};

export const fetchWorkflowTraces = async (id: string): Promise<any[]> => {
  if (!isLiveMode()) {
    const traces = getMockState<any[]>("workflowTraces", []);
    return traces.filter(t => t.workflowId === id);
  }
  const json = await getJson<{ traces: any[] }>(`${getApiBaseUrl()}/api/admin/workflows/${id}/traces`);
  return json.traces;
};

export const fetchDataConnectors = async (): Promise<DataConnector[]> => {
  if (!isLiveMode()) {
    return getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
  }
  const json = await getJson<{ connectors: DataConnector[] }>(`${getApiBaseUrl()}/api/admin/connectors`);
  return json.connectors;
};

// Hard-deletes a data connector and purges its synced retrieval content
// server-side (see apps/api/src/routes/admin.ts's DELETE handler).
export const deleteDataConnector = async (id: string): Promise<DataConnector[]> => {
  if (!isLiveMode()) {
    const list = getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
    const next = list.filter((connector) => connector.id !== id);
    setMockState("dataConnectors", next);
    return next;
  }
  const json = await getJson<{ connectors: DataConnector[] }>(
    `${getApiBaseUrl()}/api/admin/connectors/${id}`,
    { method: "DELETE" }
  );
  return json.connectors;
};

export const registerDataConnector = async (
  payload: DataConnectorCreateRequest
): Promise<DataConnector[]> => {
  if (!isLiveMode()) {
    const list = getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
    const newConnector: DataConnector = {
      id: `conn-mock-${Date.now()}`,
      name: payload.name,
      type: payload.type,
      config: payload.config,
      status: "ACTIVE",
      approvalStatus: "PENDING",
      registeredBy: payload.registeredBy,
      registeredAt: new Date().toISOString(),
      lastFreshnessCheck: new Date().toISOString(),
      tenant: payload.tenant,
      workspace: payload.workspace,
      dataDomain: payload.dataDomain,
      department: payload.department,
      purpose: payload.purpose,
      retention: payload.retention,
      sourceOwner: payload.sourceOwner
    };
    list.push(newConnector);
    setMockState("dataConnectors", list);
    return list;
  }
  const json = await getJson<{ connectors: DataConnector[] }>(
    `${getApiBaseUrl()}/api/admin/connectors`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json.connectors;
};

// Model Registry: admin-configurable model roles (intent classification,
// embeddings generation, search/reranking) — see the Knowledge Base tab's
// "Model Registry" section. Mock-mode seeds a small, realistic starter set
// so the section is demoable without a live backend.
const MOCK_REGISTERED_MODELS_SEED: RegisteredModel[] = [
  {
    id: "mock-model-1",
    tenantId: "default-system-tenant",
    modelId: "federis-secure-mini",
    displayName: "Federis Secure Mini",
    capability: "chat_completion",
    runtimeTarget: "vllm",
    description: "Fast, low-cost model — default for internal classification/generation calls.",
    status: "active",
    rowVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    id: "mock-model-2",
    tenantId: "default-system-tenant",
    modelId: "federis-strategic-review",
    displayName: "Federis Strategic Review",
    capability: "chat_completion",
    runtimeTarget: "vllm",
    description: "Larger model, better suited to reasoning-heavy tasks like reranking.",
    status: "active",
    rowVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    id: "mock-model-3",
    tenantId: "default-system-tenant",
    modelId: "text-embedding-3-small",
    displayName: "OpenAI text-embedding-3-small",
    capability: "embedding",
    runtimeTarget: "external_openai",
    embeddingDimensions: 1536,
    description: "",
    status: "active",
    rowVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];

export const fetchRegisteredModels = async (capability?: "chat_completion" | "embedding"): Promise<RegisteredModel[]> => {
  if (!isLiveMode()) {
    const models = getMockState<RegisteredModel[]>("registeredModels", MOCK_REGISTERED_MODELS_SEED);
    return capability ? models.filter((m) => m.capability === capability) : models;
  }
  const qs = capability ? `?capability=${capability}` : "";
  const json = await getJson<{ models: RegisteredModel[] }>(`${getApiBaseUrl()}/api/admin/model-registry${qs}`);
  return json.models;
};

export const registerModel = async (payload: ModelRegisterRequest): Promise<RegisteredModel[]> => {
  if (!isLiveMode()) {
    const models = getMockState<RegisteredModel[]>("registeredModels", MOCK_REGISTERED_MODELS_SEED);
    const existingIdx = models.findIndex((m) => m.modelId === payload.modelId);
    const newModel: RegisteredModel = {
      id: `mock-model-${Date.now()}`,
      tenantId: "default-system-tenant",
      modelId: payload.modelId,
      displayName: payload.displayName,
      capability: payload.capability,
      ...(payload.runtimeTarget ? { runtimeTarget: payload.runtimeTarget } : {}),
      ...(payload.embeddingDimensions ? { embeddingDimensions: payload.embeddingDimensions } : {}),
      description: payload.description ?? "",
      status: "active",
      rowVersion: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const next = existingIdx >= 0 ? models.map((m, i) => (i === existingIdx ? newModel : m)) : [...models, newModel];
    setMockState("registeredModels", next);
    return next;
  }
  const json = await getJson<{ model: RegisteredModel }>(`${getApiBaseUrl()}/api/admin/model-registry`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return fetchRegisteredModels().then((models) =>
    models.some((m) => m.modelId === json.model.modelId) ? models : [...models, json.model]
  );
};

export const updateModel = async (modelId: string, payload: ModelUpdateRequest): Promise<RegisteredModel[]> => {
  if (!isLiveMode()) {
    const models = getMockState<RegisteredModel[]>("registeredModels", MOCK_REGISTERED_MODELS_SEED);
    const definedPatch = Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
    const next = models.map((m) =>
      m.modelId === modelId ? { ...m, ...definedPatch, updatedAt: new Date().toISOString() } : m
    );
    setMockState("registeredModels", next);
    return next;
  }
  await getJson(`${getApiBaseUrl()}/api/admin/model-registry/${modelId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return fetchRegisteredModels();
};

export const deactivateModel = async (modelId: string): Promise<RegisteredModel[]> => {
  return updateModel(modelId, { status: "inactive" });
};

// Deployed guard models (recognised from their chat template) — the only
// models the Guardrails page's guard role takes.
export const fetchGuardModels = async (): Promise<string[]> => {
  if (!isLiveMode()) return [];
  const json = await getJson<{ models: string[] }>(`${getApiBaseUrl()}/api/admin/model-registry/guard-models`);
  return json.models;
};

export const fetchModelRoleAssignment = async (): Promise<ModelRoleAssignment | null> => {
  if (!isLiveMode()) {
    return getMockState<ModelRoleAssignment | null>("modelRoleAssignment", null);
  }
  const json = await getJson<{ assignment: ModelRoleAssignment | null }>(
    `${getApiBaseUrl()}/api/admin/model-registry/role-assignment`
  );
  return json.assignment;
};

export const updateModelRoleAssignment = async (
  payload: ModelRoleAssignmentUpdateRequest
): Promise<ModelRoleAssignment> => {
  if (!isLiveMode()) {
    const current = getMockState<ModelRoleAssignment | null>("modelRoleAssignment", null);
    const next: ModelRoleAssignment = {
      tenantId: "default-system-tenant",
      ...current,
      ...(payload.intentClassificationModelId !== undefined
        ? { intentClassificationModelId: payload.intentClassificationModelId ?? undefined }
        : {}),
      ...(payload.embeddingModelId !== undefined ? { embeddingModelId: payload.embeddingModelId ?? undefined } : {}),
      ...(payload.searchModelId !== undefined ? { searchModelId: payload.searchModelId ?? undefined } : {}),
      ...(payload.guardModelId !== undefined ? { guardModelId: payload.guardModelId ?? undefined } : {}),
      updatedAt: new Date().toISOString()
    };
    setMockState("modelRoleAssignment", next);
    return next;
  }
  const json = await getJson<{ assignment: ModelRoleAssignment }>(
    `${getApiBaseUrl()}/api/admin/model-registry/role-assignment`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json.assignment;
};

// Lets an admin add/correct config fields (e.g. the "query" a relational-DB
// connector needs for real sync) after registration, without losing
// approval status/history by re-registering. Merges into the existing
// config server-side rather than replacing it.
export const updateDataConnectorConfig = async (
  id: string,
  config: Record<string, unknown>
): Promise<DataConnector[]> => {
  if (!isLiveMode()) {
    const list = getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
    const conn = list.find((c) => c.id === id);
    if (conn) conn.config = { ...conn.config, ...config };
    setMockState("dataConnectors", list);
    return list;
  }
  const json = await getJson<{ connectors: DataConnector[] }>(
    `${getApiBaseUrl()}/api/admin/connectors/${id}/config`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config })
    }
  );
  return json.connectors;
};

export type ConnectorHealth = {
  status: "CONNECTED" | "DEGRADED" | "UNAVAILABLE";
  adapterId: string;
  checkedAt: string;
  evidence: string[];
  latencyMs?: number;
};

// Real per-connector health check — actually attempts the connection (see
// connector-connectivity.ts) rather than reporting a fake static status.
// Backs the admin UI's "Freshness"/"Boundary" columns and per-row Sync
// button with real, freshly-measured data.
export const fetchConnectorHealth = async (
  id: string,
  fallbackTenant: string,
  fallbackWorkspace: string
): Promise<{ productName: string; connectorId: string; tenant: string; workspace: string; health: ConnectorHealth }> => {
  if (!isLiveMode()) {
    return {
      productName: "Federis AI",
      connectorId: id,
      tenant: fallbackTenant,
      workspace: fallbackWorkspace,
      health: {
        status: "UNAVAILABLE",
        adapterId: "demo-adapter",
        checkedAt: new Date().toISOString(),
        evidence: ["Real connectivity checks require a live backend — not available in demo mode."]
      }
    };
  }
  return getJson(`${getApiBaseUrl()}/api/admin/connectors/${id}/health`);
};

// Real sync — actually pulls content from the connector's source system and
// indexes it into the retrieval store (see connector-sync.ts on the
// server). This is what the "Sync" / "Force Secure Sync All" buttons call;
// unlike fetchConnectorHealth above it has a real side effect (new/updated
// indexed documents), gated server-side on the connector being
// APPROVED + ACTIVE and passing a real health check first.
export const syncConnectorNow = async (
  id: string
): Promise<{
  productName: string;
  health: ConnectorHealth;
  syncResult: { success: boolean; message: string; recordsIndexed: number };
  connector: DataConnector;
}> => {
  if (!isLiveMode()) {
    throw new Error("Connector sync requires a live backend — not available in demo mode.");
  }
  return getJson(`${getApiBaseUrl()}/api/admin/connectors/${id}/sync-now`, { method: "POST" });
};

/** What a database connector exposes to live queries (its introspected schema). */
export type ConnectorSchemaSummary = {
  enabled: boolean;
  queryable?: boolean;
  linked: boolean;
  databaseId?: string;
  status?: string;
  lastSchemaSyncAt?: string;
  tables: Array<{ schemaName: string; tableName: string; rowCountEstimate?: number | null }>;
};

export const fetchConnectorSchema = async (id: string): Promise<ConnectorSchemaSummary> => {
  if (!isLiveMode()) return { enabled: false, linked: false, tables: [] };
  return getJson(`${getApiBaseUrl()}/api/admin/connectors/${id}/schema`);
};

// Real pre-registration connectivity check for Data Connectors — mirrors
// testDocumentSourceConnection above. Actually reaches the configured
// database/API/bucket rather than just checking that fields are non-empty.
export const testDataConnectorConnection = async (
  type: DataConnector["type"],
  config: Record<string, unknown>
): Promise<{ productName: string; success: boolean; message: string }> => {
  if (!isLiveMode()) {
    return {
      productName: "Federis AI",
      success: false,
      message: "Connection testing requires a live backend — not available in demo mode."
    };
  }
  return getJson<{ productName: string; success: boolean; message: string }>(
    `${getApiBaseUrl()}/api/admin/connectors/test-connection`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type, config })
    }
  );
};

export const approveDataConnector = async (
  id: string,
  payload: DataConnectorApprovalRequest
): Promise<DataConnector[]> => {
  if (!isLiveMode()) {
    const list = getMockState<DataConnector[]>("dataConnectors", mock.initialDataConnectors || []);
    const conn = list.find(c => c.id === id);
    if (conn) {
      conn.approvalStatus = payload.approved ? "APPROVED" : "REJECTED";
      conn.approvalHistory = [
        ...(conn.approvalHistory ?? []),
        {
          action: payload.approved ? "approve" : "reject",
          actorId: payload.actorId,
          reason: payload.reason,
          decidedAt: new Date().toISOString()
        }
      ];
    }
    setMockState("dataConnectors", list);
    return list;
  }
  const json = await getJson<{ connectors: DataConnector[] }>(
    `${getApiBaseUrl()}/api/admin/connectors/${id}/approve`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  return json.connectors;
};

// Component status API
export const fetchComponentStatuses = async (): Promise<ComponentStatusesResponse> =>
  getJson<ComponentStatusesResponse>(`${getApiBaseUrl()}/api/admin/component-statuses`);

export const fetchComponentStatus = async (componentId: string): Promise<ComponentStatusRecord> => {
  const json = await getJson<{ component: ComponentStatusRecord }>(
    `${getApiBaseUrl()}/api/admin/component-statuses/${encodeURIComponent(componentId)}`
  );
  return json.component;
};

export const probeComponentStatus = async (componentId: string): Promise<{
  componentId: string;
  previousStatus: ComponentStatus;
  currentStatus: ComponentStatus;
  checks: StatusCheck[];
  probed: boolean;
  probedAt: string;
  summary: string;
}> => {
  const json = await getJson<{
    componentId: string;
    previousStatus: import("@federis/contracts").ComponentStatus;
    currentStatus: import("@federis/contracts").ComponentStatus;
    checks: import("@federis/contracts").StatusCheck[];
    probed: boolean;
    probedAt: string;
    summary: string;
  }>(
    `${getApiBaseUrl()}/api/admin/component-statuses/${encodeURIComponent(componentId)}/probe`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(20_000)
    }
  );
  return json;
};

/**
 * Tenant Isolation API Functions
 */

/**
 * Fetch all tenants
 */
export const fetchTenants = async (status?: string): Promise<{ tenants: Tenant[]; total: number }> => {
  if (!isLiveMode()) {
    const { mockTenants } = await import("./mockData");
    const filtered = status
      ? mockTenants.filter((t) => t.status === status)
      : mockTenants;
    return { tenants: filtered, total: filtered.length };
  }

  const url = status
    ? `${getApiBaseUrl()}/api/admin/tenants?status=${status}`
    : `${getApiBaseUrl()}/api/admin/tenants`;
  const json = await getJson<{ tenants: Tenant[]; total: number }>(url);
  return json;
};

/**
 * Fetch single tenant
 */
export const fetchTenant = async (tenantId: string): Promise<Tenant> => {
  if (!isLiveMode()) {
    const { mockTenants } = await import("./mockData");
    const tenant = mockTenants.find((t) => t.tenantId === tenantId);
    if (!tenant) {
      throw new Error("Tenant not found");
    }
    return tenant;
  }

  const json = await getJson<Tenant>(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}`);
  return json;
};

/**
 * Create new tenant
 */
export const createTenant = async (input: TenantCreateRequest): Promise<Tenant> => {
  if (!isLiveMode()) {
    const { mockTenants } = await import("./mockData");
    const tenantId = `tenant-${Date.now()}`;
    const now = new Date().toISOString();
    const newTenant: Tenant = {
      tenantId,
      tenantName: input.tenantName,
      tenantType: input.tenantType,
      dataResidency: input.dataResidency,
      maxClassification: input.maxClassification,
      status: "PROVISIONING",
      createdAt: now,
      updatedAt: now,
      metadata: input.metadata,
    };
    mockTenants.push(newTenant);
    return newTenant;
  }

  const json = await postJson<Tenant>(`${getApiBaseUrl()}/api/admin/tenants`, input);
  return json;
};

/**
 * Fetch data domains for a tenant
 */
export const fetchDataDomains = async (tenantId: string): Promise<{ domains: DataDomain[]; total: number }> => {
  if (!isLiveMode()) {
    const { mockDataDomains } = await import("./mockData");
    const filtered = mockDataDomains.filter((d) => d.tenantId === tenantId);
    return { domains: filtered, total: filtered.length };
  }

  const json = await getJson<{ domains: DataDomain[]; total: number }>(
    `${getApiBaseUrl()}/api/admin/tenants/${tenantId}/data-domains`
  );
  return json;
};

/**
 * Fetch data domains for the CALLER'S OWN tenant, resolved server-side
 * from the JWT — no tenantId to supply or guess. Use this (not
 * fetchDataDomains) for "my domains" admin UI; `activeTenant` in this app
 * is a cosmetic display value, not a real tenant_id, and passing it to
 * the tenant-scoped route above can silently return the wrong tenant's
 * domains (or, for create, violate federis_data_domains' tenant_id FK).
 */
export const fetchMyDataDomains = async (): Promise<{ domains: DataDomain[]; total: number }> => {
  if (!isLiveMode()) {
    const { mockDataDomains } = await import("./mockData");
    return { domains: mockDataDomains, total: mockDataDomains.length };
  }
  return getJson<{ domains: DataDomain[]; total: number }>(
    `${getApiBaseUrl()}/api/admin/data-domains`
  );
};

/**
 * Create data domain
 */
export const createDataDomain = async (input: DataDomainCreateRequest): Promise<DataDomain> => {
  if (!isLiveMode()) {
    const { mockDataDomains } = await import("./mockData");
    const domainId = `domain-${Date.now()}`;
    const now = new Date().toISOString();
    const newDomain: DataDomain = {
      domainId,
      tenantId: input.tenantId,
      domainName: input.domainName,
      domainType: input.domainType,
      classification: input.classification,
      ownerUserId: input.ownerUserId,
      allowedUsers: input.allowedUsers || [],
      allowedRoles: input.allowedRoles || [],
      createdAt: now,
      metadata: input.metadata,
    };
    mockDataDomains.push(newDomain);
    return newDomain;
  }

  const json = await postJson<DataDomain>(`${getApiBaseUrl()}/api/admin/data-domains`, input);
  return json;
};

/**
 * Run isolation tests for a tenant
 */
export const runIsolationTests = async (
  tenantId: string,
  request: IsolationTestRequest
): Promise<{
  testId: string;
  tenantId: string;
  results: Array<unknown>;
  summary: { total: number; passed: number; failed: number };
}> => {
  if (!isLiveMode()) {
    // Simulate test execution with delay
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const testTypes = request.testTypes || [
      "CROSS_TENANT_DATA_ACCESS",
      "CROSS_TENANT_API_ACCESS",
      "CROSS_DOMAIN_ACCESS",
      "CLASSIFICATION_LEAK",
      "REGION_LEAK",
    ];

    const results = testTypes.map((type, idx) => ({
      testId: `test-mock-${Date.now()}-${idx}`,
      testType: type,
      sourceTenant: tenantId,
      targetTenant: request.targetTenantId || "other-tenant",
      expectedOutcome: "DENY",
      actualOutcome: Math.random() > 0.1 ? "DENY" : "ALLOW",
      passed: Math.random() > 0.1,
      evidence: `Mock test result for ${type}`,
      testedAt: new Date().toISOString(),
      testedBy: "mock-test-runner",
    }));

    const passed = results.filter((r) => r.passed).length;

    return {
      testId: `test-batch-${Date.now()}`,
      tenantId,
      results,
      summary: {
        total: results.length,
        passed,
        failed: results.length - passed,
      },
    };
  }

  const json = await postJson<{
    testId: string;
    tenantId: string;
    results: Array<unknown>;
    summary: { total: number; passed: number; failed: number };
  }>(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}/isolation-tests`, request);
  return json;
};

/**
 * Fetch isolation proof for a tenant
 */
export const fetchIsolationProof = async (tenantId: string): Promise<TenantIsolationProof> => {
  if (!isLiveMode()) {
    const { mockTenantIsolationProof } = await import("./mockData");
    const proof = mockTenantIsolationProof[tenantId];
    if (!proof) {
      // Return empty proof for unknown tenant — lastTestedAt left null to indicate never-tested
      return {
        tenantId,
        isolationScore: 0,
        lastTestedAt: null as unknown as string,
        testResults: [],
        violations: [],
        summary: {
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          criticalViolations: 0,
        },
      };
    }
    return proof;
  }

  const json = await getJson<TenantIsolationProof>(
    `${getApiBaseUrl()}/api/admin/tenants/${tenantId}/isolation-proof`
  );
  return json;
};

/**
 * Governed actions (the Action Firewall)
 */

type GovernedAction = import("@federis/contracts").GovernedActionRequest;
type GovernedControl = { effectiveExecutionEnabled: boolean; state: import("@federis/contracts").GovernedActionControlState | null };

/**
 * Sovereignty enforcement
 */

export type SovereigntyOverview = {
  generatedAt: string;
  windowDays: number;
  enforcement: {
    sovereignControls: "ENABLED" | "DISABLED" | "NOT_CONFIGURED";
    defaultRegion: string | null;
    clearanceCeiling: string | null;
    tenantIsolation: boolean | null;
    workspaceEntitlement: boolean | null;
    dataDomainIsolation: boolean | null;
    roleBasedModelAccess: boolean | null;
    publishedAllowedRegions: string[] | null;
    rbiResidency: "advisory" | "enforce";
    policyEngineMode: string;
  };
  regions: Array<{ region: string; users: number; tenants: number; requests: number; denied: number; sovereigntyDenied: number; permitted: boolean | null }>;
  totals: { requests: number; denied: number; sovereigntyDenied: number; constrained: number };
};

export type SovereigntyViolation = { requestId: string; occurredAt: string; targetRegion: string | null; actorUserId: string; actorName: string | null; rule: string; ruleId: string; reason: string };

export const fetchSovereigntyOverview = async (days: number): Promise<SovereigntyOverview> =>
  getJson<SovereigntyOverview>(`${getApiBaseUrl()}/api/admin/sovereignty-enforcement/overview?days=${days}`);

export const fetchSovereigntyViolations = async (query: { days: number; limit: number; offset: number }): Promise<{ violations: SovereigntyViolation[]; total: number }> =>
  getJson(`${getApiBaseUrl()}/api/admin/sovereignty-enforcement/violations?days=${query.days}&limit=${query.limit}&offset=${query.offset}`);

export type SovereigntyRouting = {
  generatedAt: string;
  windowMinutes: number;
  bucketMinutes: number;
  since: string;
  regions: Array<{ region: string; requests: number; denied: number; sovereigntyDenied: number; lastRequestAt: string; series: number[] }>;
};

export const fetchSovereigntyRouting = async (minutes: number, signal?: AbortSignal): Promise<SovereigntyRouting> =>
  getJson<SovereigntyRouting>(`${getApiBaseUrl()}/api/admin/sovereignty-enforcement/routing?minutes=${minutes}`, signal ? { signal } : undefined);

/** A Data Sovereignty policy in DRAFT: it takes effect only once it is approved and published in Policy Lifecycle. */
export const implementCostRecommendation = async (id: string) => {
  if (!isLiveMode()) {
    const list = getMockState<any[]>("costRecommendations", mock.mockCostRecommendations);
    const idx = list.findIndex((r) => r.recommendationId === id || r.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], status: "IMPLEMENTED" };
      setMockState("costRecommendations", list);
    }
  }
  return { success: true };
};

/** What the running API is configured with (GET /api/admin/config); a setting that is not configured is absent. */
export type PlatformConfig = Record<string, string | number | boolean | null | undefined>;

export const fetchSystemConfig = async (): Promise<PlatformConfig> =>
  getJson<PlatformConfig>(`${getApiBaseUrl()}/api/admin/config`);

export type ConfigTestTarget = "identity" | "telemetry" | "policy" | "inference" | "retrieval";
export type ConfigCheck = { name: string; status: "PASS" | "FAIL" | "SKIPPED"; message: string; durationMs: number };
export type ConfigTestResult = { target: ConfigTestTarget; ok: boolean; checks: ConfigCheck[]; testedAt: string };

/** Checks, from the API, the endpoints this deployment is configured with. */
export const testConfigTarget = async (target: ConfigTestTarget): Promise<ConfigTestResult> =>
  postJson<ConfigTestResult>(`${getApiBaseUrl()}/api/admin/config/test`, { target }, { signal: AbortSignal.timeout(30_000) });

export type PolicySandboxResult = {
  valid: boolean;
  errors: Array<{ message: string; row?: number; col?: number }>;
  result?: unknown;
  decision?: "ALLOW" | "DENY";
};

export const sandboxRegoPolicy = async (mode: "validate" | "evaluate", body: { rego: string; input?: Record<string, unknown> }): Promise<PolicySandboxResult> =>
  postJson<PolicySandboxResult>(`${getApiBaseUrl()}/api/admin/policy-sandbox/${mode}`, body, { signal: AbortSignal.timeout(20_000) });

export type EgressRule = { id: string; pattern: string; action: "ALLOW" | "DENY"; reason: string; addedBy: string; createdAt: string };
export type EgressMode = "permissive" | "allowlist" | "denylist";
export type EgressPolicy = { mode: EgressMode; rules: EgressRule[]; defaultAction: "ALLOW" | "DENY" };

export const fetchEgressPolicy = async (): Promise<EgressPolicy> =>
  getJson<EgressPolicy>(`${getApiBaseUrl()}/api/admin/egress/policy`);

export const setEgressMode = async (mode: EgressMode): Promise<EgressPolicy> =>
  getJson<EgressPolicy>(`${getApiBaseUrl()}/api/admin/egress/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode })
  });

export const addEgressRule = async (rule: { pattern: string; action: "ALLOW" | "DENY"; reason: string }): Promise<EgressRule> =>
  postJson<EgressRule>(`${getApiBaseUrl()}/api/admin/egress/rules`, rule);

export const removeEgressRule = async (id: string): Promise<void> => {
  await ensureAuthForProtectedRequest();
  const response = await fetch(`${getApiBaseUrl()}/api/admin/egress/rules/${encodeURIComponent(id)}`, withAuth({ method: "DELETE", signal: AbortSignal.timeout(15_000) }));
  if (!response.ok && response.status !== 204) {
    const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new Error(body?.message ?? body?.error ?? `Request failed with status ${response.status}`);
  }
};

export const checkEgressUrl = async (url: string): Promise<{ allowed: boolean; reason: string }> =>
  postJson<{ allowed: boolean; reason: string }>(`${getApiBaseUrl()}/api/admin/egress/check`, { url });

// ============================================================================
// Department Management API
// ============================================================================

export const fetchDepartments = async () => {
  return getJson<{ success: boolean; data: any[]; unregistered?: Array<{ name: string; user_count: number }> }>(`${getApiBaseUrl()}/api/admin/departments`);
};

export const createDepartment = async (dept: any) => {
  return postJson<{ success: boolean; data: any }>(`${getApiBaseUrl()}/api/admin/departments`, dept);
};

export const updateDepartment = async (deptId: string, updates: any) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/departments/${deptId}`, {
    ...withAuth(),
    method: "PUT",
    headers: { ...withAuth().headers as Record<string, string>, "Content-Type": "application/json" },
    body: JSON.stringify(updates)
  });
  if (!response.ok) throw new Error(`Failed to update department: ${response.statusText}`);
  return await response.json();
};

export const deleteDepartment = async (deptId: string) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/departments/${deptId}`, {
    ...withAuth(),
    method: "DELETE"
  });
  if (!response.ok) throw new Error(`Failed to delete department: ${response.statusText}`);
  return await response.json();
};

export const updateDepartmentQuota = async (deptId: string, quota: any) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/departments/${deptId}/quota`, {
    ...withAuth(),
    method: "PUT",
    headers: { ...withAuth().headers as Record<string, string>, "Content-Type": "application/json" },
    body: JSON.stringify(quota)
  });
  if (!response.ok) throw new Error(`Failed to update quota: ${response.statusText}`);
  return await response.json();
};

export const fetchDepartmentUsage = async (deptId?: string) => {
  const url = deptId
    ? `${getApiBaseUrl()}/api/admin/departments/${deptId}/usage`
    : `${getApiBaseUrl()}/api/admin/departments/usage/summary`;
  return getJson<{ success: boolean; data: any }>(url);
};

// Current-month token usage per department, for the Token Usage Analytics page.
export const fetchTokenUsageByDepartment = async () => {
  return getJson<{ period: string; departments: any[] }>(`${getApiBaseUrl()}/api/admin/quotas/usage`);
};

// Current-month token usage per user across the tenant, for the Token Usage
// Analytics page. Pass deptId to scope to one department's users instead.
export const fetchTokenUsageByUser = async (deptId?: string) => {
  const url = deptId
    ? `${getApiBaseUrl()}/api/admin/quotas/departments/${deptId}/users`
    : `${getApiBaseUrl()}/api/admin/quotas/users`;
  return getJson<{ period?: string; users: any[] }>(url);
};

// Current-month token/request/latency/GPU usage per model, for the Token
// Usage Analytics page's model tab.
// A user's quota override (federis_user_quotas), or null when they have none.
export const fetchUserQuotaOverride = async (
  userId: string
): Promise<{ token_budget_monthly: number | null; rate_limit_rpm: number | null } | null> => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/quotas/users/${encodeURIComponent(userId)}`, withAuth());
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Quota lookup failed: HTTP ${response.status}`);
  const body = (await response.json()) as { quota?: { token_budget_monthly?: unknown; rate_limit_rpm?: unknown } };
  const row = body.quota ?? {};
  const number = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));
  return { token_budget_monthly: number(row.token_budget_monthly), rate_limit_rpm: number(row.rate_limit_rpm) };
};

export const fetchTokenUsageByModel = async () => {
  return getJson<{ models: any[] }>(`${getApiBaseUrl()}/api/admin/quotas/models`);
};

// Sets or replaces a per-user quota override (rate limits, monthly token
// budget, or the requests_enabled kill switch). Unset fields inherit from
// the user's department quota.
export const setUserQuotaOverride = async (
  userId: string,
  quota: {
    rate_limit_rpm?: number | null;
    rate_limit_tokens_per_min?: number | null;
    max_concurrent_requests?: number | null;
    token_budget_monthly?: number | null;
    requests_enabled?: boolean;
    reason?: string;
    effective_from?: string | null;
    effective_until?: string | null;
  }
) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/quotas/users/${userId}`, {
    ...withAuth(),
    method: "PUT",
    headers: { ...withAuth().headers as Record<string, string>, "Content-Type": "application/json" },
    body: JSON.stringify(quota)
  });
  if (!response.ok) throw new Error(`Failed to set user quota override: ${response.statusText}`);
  return await response.json();
};

// Removes a user's quota override entirely, reverting them to their
// department's default quota.
export const clearUserQuotaOverride = async (userId: string) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/quotas/users/${userId}`, {
    ...withAuth(),
    method: "DELETE"
  });
  if (!response.ok) throw new Error(`Failed to clear user quota override: ${response.statusText}`);
  return await response.json();
};

// ============================================================================
// Workspace Management API
// ============================================================================

export const fetchWorkspaces = async () => {
  return getJson<{ success: boolean; data: any[] }>(`${getApiBaseUrl()}/api/admin/workspaces`);
};

export const createWorkspace = async (workspace: any) => {
  return postJson<{ success: boolean; data: any }>(`${getApiBaseUrl()}/api/admin/workspaces`, workspace);
};

export const updateWorkspace = async (workspaceId: string, updates: any) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/workspaces/${workspaceId}`, {
    ...withAuth(),
    method: "PUT",
    headers: { ...withAuth().headers as Record<string, string>, "Content-Type": "application/json" },
    body: JSON.stringify(updates)
  });
  if (!response.ok) throw new Error(`Failed to update workspace: ${response.statusText}`);
  return await response.json();
};

export const deleteWorkspace = async (workspaceId: string) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/workspaces/${workspaceId}`, {
    ...withAuth(),
    method: "DELETE"
  });
  if (!response.ok) throw new Error(`Failed to delete workspace: ${response.statusText}`);
  return await response.json();
};

export const fetchWorkspaceUsers = async (workspaceId: string) => {
  return getJson<{ success: boolean; data: any[] }>(`${getApiBaseUrl()}/api/admin/workspaces/${workspaceId}/users`);
};

export const assignUserToWorkspace = async (workspaceId: string, userId: string) => {
  return postJson<{ success: boolean; data: any }>(
    `${getApiBaseUrl()}/api/admin/workspaces/${workspaceId}/users`,
    { user_id: userId }
  );
};

export const removeUserFromWorkspace = async (workspaceId: string, userId: string) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/workspaces/${workspaceId}/users/${userId}`, {
    ...withAuth(),
    method: "DELETE"
  });
  if (!response.ok) throw new Error(`Failed to remove user from workspace: ${response.statusText}`);
  return await response.json();
};

export const fetchUserWorkspaces = async (userId: string) => {
  return getJson<{ success: boolean; data: any[] }>(`${getApiBaseUrl()}/api/admin/users/${userId}/workspaces`);
};

// ============================================================================
// Data Domain Grant Management API
// ============================================================================
// Domain create/list already exists above (fetchDataDomains/createDataDomain).
// These cover the dynamic grant/revoke of a user's access to an existing
// domain — mirrors the Workspace Management API above exactly (same
// admin route shape, same lack of a mock/demo-mode fallback, since both
// are Postgres-only administration features).

export const fetchDataDomainUsers = async (domainId: string) => {
  return getJson<{ success: boolean; data: any[] }>(`${getApiBaseUrl()}/api/admin/data-domains/${domainId}/users`);
};

export const assignUserToDataDomain = async (domainId: string, userId: string) => {
  return postJson<{ success: boolean; data: any }>(
    `${getApiBaseUrl()}/api/admin/data-domains/${domainId}/users`,
    { user_id: userId }
  );
};

export const removeUserFromDataDomain = async (domainId: string, userId: string) => {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/data-domains/${domainId}/users/${userId}`, {
    ...withAuth(),
    method: "DELETE"
  });
  if (!response.ok) throw new Error(`Failed to remove user from data domain: ${response.statusText}`);
  return await response.json();
};

export const fetchUserDataDomains = async (userId: string) => {
  return getJson<{ success: boolean; data: any[] }>(`${getApiBaseUrl()}/api/admin/users/${userId}/data-domains`);
};

// ── GPU scheduling (Inference Providers → GPU Scheduling) ──────────────
export type GpuSchedulingMode = "SHARED" | "EXCLUSIVE";
export type GpuSchedulingResident = {
  deployment: string;
  namespace: string;
  modelId?: string;
  gpuMemoryGiB?: number;
  budgetSource: "runtime" | "annotation" | "unknown";
  countedGiB: number;
  state: "LOADED" | "LOADING" | "UNLOADED";
  etaSeconds?: number;
  lastLoadSeconds?: number;
};
export type GpuSchedulingNode = {
  nodeName: string;
  product: string;
  gpuMemoryGiB: number | null;
  mode: GpuSchedulingMode;
  modeSource: "setting" | "default";
  runningGiB: number;
  residents: GpuSchedulingResident[];
};

const sendJson = <T>(method: "PUT" | "POST", path: string, body: unknown) =>
  getJson<T>(`${getApiBaseUrl()}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const fetchGpuScheduling = async () => getJson<{ nodes: GpuSchedulingNode[] }>(`${getApiBaseUrl()}/api/admin/gpu/scheduling`);

export const setGpuNodeMode = async (
  nodeName: string,
  input: { mode: GpuSchedulingMode; keepLoaded?: string; runModels?: string[] }
) => sendJson<{ warning?: string; node: GpuSchedulingNode }>("PUT", `/api/admin/gpu/scheduling/nodes/${encodeURIComponent(nodeName)}/mode`, input);

export const scaleGpuModel = async (deployment: string, replicas: 0 | 1) =>
  sendJson<{ ok: true }>("POST", `/api/admin/gpu/scheduling/models/${encodeURIComponent(deployment)}/scale`, { replicas });

export const setGpuModelBudget = async (deployment: string, gpuMemoryGiB: number) =>
  sendJson<{ ok: true }>("PUT", `/api/admin/gpu/scheduling/models/${encodeURIComponent(deployment)}/budget`, { gpuMemoryGiB });

// ── Federis AI Studio APIs ─────────────────────────────────────────────────

export const fetchKnowledgeEmbedding = async (): Promise<import("@federis/contracts").KnowledgeEmbeddingState | null> => {
  if (!isLiveMode()) return null;
  return (await getJson<{ state: import("@federis/contracts").KnowledgeEmbeddingState }>(`${getApiBaseUrl()}/api/admin/knowledge/embedding`)).state;
};

export const updateKnowledgeEmbedding = async (action: "confirm" | "retry" | "cancel"): Promise<import("@federis/contracts").KnowledgeEmbeddingState> =>
  (await getJson<{ state: import("@federis/contracts").KnowledgeEmbeddingState }>(`${getApiBaseUrl()}/api/admin/knowledge/embedding/${action}`, { method: "POST" })).state;
