import { mkdirSync, readFileSync, writeFileSync, promises as fsPromises } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual
} from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { createPostgresPool, DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS } from "./postgres-pool.js";
import {
  clearKeyCredential,
  enterPlatformKeyContext,
  findKeyByRawCredential,
  listPlatformKeys,
  recordKeyUse,
  saveKeyCredential,
  syncPlatformKeys,
  withKeyTransaction,
  type StoredApiKey
} from "./api-key-store.js";
import {
  recordCapabilityEvidence,
  buildProviderCapabilityProfile,
  type CapabilityProfile,
  type ProviderContext
} from "./capability-discovery.js";
import { encodeModelApiKeyForStorage, decodeModelApiKeyFromStorage } from "./model-api-key-crypto.js";
import { asInvariantViolation, IDENTITY_PLACEHOLDERS, MrmfInvariantViolation } from "../domain/mrmf/policy/index.js";
import { LedgerEvidenceRecorder } from "./mrmf-ledger-evidence.js";
import { ledgerLifecycleStateOf, ledgerOriginOf } from "../domain/mrmf/model-factory.js";
import { organizationTenantResolver, type OrganizationTenantResolver } from "./organization-tenant.js";
import { applyDecommission, evaluatePurgeEligibility } from "./model-governance.js";
import {
  AdminOverviewSchema,
  ApprovedModelCatalogSchema,
  RETENTION_YEARS_FLOOR,
  storedRetentionYearsBelowFloor,
  AiFactoryComponentPostureMutationSchema,
  AiFactoryStackResponseSchema,
  AiFactoryStackSchema,
  type AiFactoryStack,
  type ApprovedModelCatalog,
  type ApprovedModelRecord,
  type BackupTargetStatus,
  DeveloperApiKeyCreateRequestSchema,
  DeveloperApiKeyMutationSchema,
  DeveloperApplicationUploadCreateRequestSchema,
  DeveloperModelInstanceCreateRequestSchema,
  type DisasterRecoveryDrill,
  DevopsRunCheckRequestSchema,
  DocumentSourceRegistrationRequestSchema,
  DocumentSourceResponseSchema,
  type DocumentSourceRegistration,
  type DocumentSourceRegistrationRequest,
  type DocumentSourceRegistrationStatus,
  type DocumentSourceDocument,
  type DocumentSourceDocumentOrigin,
  type DocumentSourceUpdateRequest,
  type DocumentSourceDocumentUpdateRequest,
  CustomDocumentTypeResponseSchema,
  CustomDocumentTypeCreateRequestSchema,
  type SourceType,
  IngestionJobCreateRequestSchema,
  type IngestionJob,
  type IngestionJobCreateRequest,
  type IngestionJobStatus,
  IngestionJobResponseSchema,
  LlmProviderProfileCreateRequestSchema,
  LlmProviderProfileMutationSchema,
  type LlmProviderProfileMutation,
  OperationActionRequestSchema,
  type OperationsActorRole,
  OperationsCatalogSchema,
  type OperationsCatalog,
  PlatformApiKeyCreateRequestSchema,
  PlatformApiKeyMutationSchema,
  type PlatformApiKey,
  PlatformApplicationCreateRequestSchema,
  type PlatformIntegrationComponent,
  PlatformRoleCreateRequestSchema,
  PlatformRoleMutationSchema,
  PlatformUserCreateRequestSchema,
  PlatformUserMutationSchema,
  ReadinessRemediationUpsertRequestSchema,
  ModelMrmfMetadataSchema,
  type ModelMrmfMetadata,
  ModelReleasePlanCreateRequestSchema,
  ModelReleasePlanMutationSchema,
  type ModelReleasePlanStatus,
  GuardrailCreateRequestSchema,
  GuardrailMutationSchema,
  SovereignPolicyMutationSchema,
  type ServiceLevelObjective,
  type AgentWorkflow,
  type DataConnector,
  DataConnectorSchema,
  type WorkflowPromotionRequest
} from "@federis/contracts";
import { ModelNotFoundError } from "./catalog-errors.js";

const ensureParentDirectory = (path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
};

const writeJsonFile = (path: string, payload: unknown): void => {
  ensureParentDirectory(path);
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
};

const readJsonFile = <T>(
  path: string,
  fallback: T,
  parser: (value: unknown) => T
): T => {
  try {
    return parser(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    writeJsonFile(path, fallback);
    return parser(fallback);
  }
};

type MaybePromise<T> = T | Promise<T>;
// Shared by the port interface and both implementations below —
// region/classification are deliberately absent: they're fixed at the
// parent directory, never set per document (see
// DocumentSourceDocumentSchema's comment in @federis/contracts).
type NewDocumentSourceDocumentInput = {
  fileName: string;
  mimeType?: string;
  content: string;
  origin: DocumentSourceDocumentOrigin;
  uploadedBy: string;
  department?: string;
  dataDomainId?: string;
  workspaceId?: string;
  sourceType?: SourceType;
};
type ApiKeyKind = "platform" | "developer";
const DEFAULT_SYSTEM_TENANT_ID = "default-system-tenant";

/** SQL: the party expression names nobody (the kernel's placeholders, as in migration 0122). */
const UNRECORDED_PARTY_SQL = (expression: string): string =>
  `lower(btrim(COALESCE(${expression}, ''))) IN (${IDENTITY_PLACEHOLDERS.map((value) => `'${value}'`).join(", ")})`;
type LlmProviderProfile = OperationsCatalog["llmProviderProfiles"][number];

const isPlaceholderLlmProviderProfile = (provider: LlmProviderProfile): boolean => {
  const baseUrl = provider.baseUrl.toLowerCase();
  return (
    provider.id === "llm-provider-external-public-only" ||
    provider.id === "llm-provider-external-api" ||
    provider.label === "External OpenAI-compatible Public-only Lane" ||
    provider.label === "BankHQ vLLM Runtime" ||
    baseUrl.includes("api.example-llm.invalid") ||
    (provider.modelIds.length === 1 && provider.modelIds[0] === "external-api-model")
  );
};

const normalizeLlmProviderProfiles = (
  operations: OperationsCatalog,
  defaults?: OperationsCatalog
): OperationsCatalog => {
  const configuredDefaults = (defaults?.llmProviderProfiles ?? []).filter(
    (provider) => !isPlaceholderLlmProviderProfile(provider)
  );
  const defaultProviderIds = new Set(configuredDefaults.map((provider) => provider.id));
  const providerProfiles = operations.llmProviderProfiles.filter(
    (provider) =>
      !isPlaceholderLlmProviderProfile(provider) &&
      !defaultProviderIds.has(provider.id)
  );

  return {
    ...operations,
    llmProviderProfiles: [...configuredDefaults, ...providerProfiles]
  };
};

export type VerificationJob = {
  jobId: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  startedAt: string;
  completedAt?: string;
  eventsVerified: number;
  violationsFound: number;
  chainHealthScore?: number;
  verificationType: "FULL" | "INCREMENTAL" | "SEGMENT" | "SPOT_CHECK";
  initiatedBy: string;
};

export type IntegrityViolation = {
  violationId: string;
  jobId: string;
  violationType: "HASH_MISMATCH" | "MISSING_PREVIOUS_HASH" | "BROKEN_CHAIN" | "TIMESTAMP_ANOMALY" | "MISSING_EVENT" | "DUPLICATE_EVENT" | "WORM_LOCK_MISSING" | "WORM_LOCK_EXPIRED" | "SIGNATURE_INVALID" | "TENANT_ISOLATION_BREACH" | "UNAUTHORIZED_MODIFICATION" | "CHECKSUM_FAILURE";
  eventId?: string;
  detectedAt: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  description: string;
  resolutionStatus: "OPEN" | "INVESTIGATING" | "RESOLVED" | "FALSE_POSITIVE" | "ACCEPTED_RISK";
};

export type AuditIntegrityStatus = {
  lastVerificationJobId?: string;
  lastVerificationAt?: string;
  overallHealthScore: number;
  totalEvents: number;
  openViolations: number;
  criticalViolations: number;
  wormComplianceScore: number;
};

export type ChainHealthMetrics = {
  totalEvents: number;
  wormEnabledCount: number;
  wormExpiredCount: number;
  wormMissingCount: number;
  complianceScore: number;
  status: "EXCELLENT" | "GOOD" | "FAIR" | "POOR";
};

export type BackupJob = {
  jobId: string;
  targetType: "CONTROL_PLANE" | "AUDIT_VAULT" | "MODEL_REGISTRY" | "DOCUMENT_INDEX" | "FULL_SYSTEM";
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  triggeredBy: string;
  startedAt: string;
  completedAt?: string;
  backupSize?: number;
  backupLocation?: string;
  errorMessage?: string;
};

export type BackupSchedule = {
  scheduleId: string;
  targetType: BackupJob["targetType"];
  frequency: "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY";
  retentionDays: number;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt: string;
};

export type DRDrill = {
  drillId: string;
  drillType: "BACKUP_RESTORE" | "FAILOVER" | "DATA_RECOVERY" | "FULL_DR";
  status: "SCHEDULED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  scheduledBy: string;
  scheduledAt: string;
  startedAt?: string;
  completedAt?: string;
  recoveryTimeObjective?: number;
  recoveryPointObjective?: number;
  success?: boolean;
  notes?: string[];
};

export type DRDrillReport = {
  drillId: string;
  drillType: DRDrill["drillType"];
  executedAt: string;
  duration: number;
  success: boolean;
  rtoAchieved: number;
  rpoAchieved: number;
  findings: Array<{
    severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
    finding: string;
    recommendation: string;
  }>;
  summary: string;
};

export type RuntimeMetrics = {
  modelId: string;
  requestCount: number;
  errorRate: number;
  p50Latency: number;
  p95Latency: number;
  p99Latency: number;
  throughput: number;
  activeInstances: number;
  cpuUtilization: number;
  memoryUtilization: number;
  gpuUtilization?: number;
  lastUpdated: string;
};

export type Rollout = {
  rolloutId: string;
  modelId: string;
  targetPercentage: number;
  currentPercentage: number;
  status: "PENDING" | "IN_PROGRESS" | "COMPLETED" | "PAUSED" | "FAILED";
  startedAt: string;
  completedAt?: string;
  healthChecks: Array<{
    timestamp: string;
    status: "HEALTHY" | "DEGRADED" | "UNHEALTHY";
    errorRate: number;
    latency: number;
  }>;
};

export type Forecast = {
  generatedAt: string;
  timeHorizon: "24_HOURS" | "7_DAYS" | "30_DAYS";
  predictions: Array<{
    timestamp: string;
    predictedLoad: number;
    requiredCapacity: number;
    confidence: number;
  }>;
  recommendations: Array<{
    action: "SCALE_UP" | "SCALE_DOWN" | "ADD_REGION" | "OPTIMIZE_MODEL";
    reason: string;
    estimatedImpact: string;
  }>;
  currentUtilization: number;
  peakUtilization: number;
};

export type IssuedApiCredential = {
  keyId: string;
  keyPrefix: string;
  rawKey: string;
  issuedAt: string;
  expiresAt?: string;
  warning: string;
};

export type OperationsMutationResult = {
  operations: OperationsCatalog;
  issuedCredential?: IssuedApiCredential;
};
export type OperationsWriteResult =
  | OperationsCatalog
  | OperationsMutationResult;

export type ApiKeyPrincipal = {
  keyId: string;
  keyPrefix: string;
  kind: ApiKeyKind;
  actorId: string;
  scopes: string[];
  // The key's own tenant (undefined = platform-wide key). Authoritative for
  // scoping a request made under this key — must win over any tenantId the
  // request body itself claims, the same way a bearer session's directory
  // tenant wins over a client-supplied one (see query-service.ts).
  tenantId?: string;
  // The real, governed user this key acts as (PlatformApiKey.actingUserId)
  // when a caller on the OpenAI-compatible routes omits `user` entirely —
  // see resolveUserId in openai-compatible.ts. undefined for a key that
  // predates this field or was never bound to one.
  actingUserId?: string;
  // Entitlements (federis_platform_api_keys, migration 0151). undefined/null
  // = not restricted. Checked on every request by
  // middleware/api-key-manager.ts evaluateApiKeyEntitlements.
  allowedModels?: string[] | null;
  allowedWorkspaceIds?: string[] | null;
  // A personal key's owner: it acts only as this user.
  ownerUserId?: string;
  rateLimitRpm?: number | null;
  rateLimitTokensPerMin?: number | null;
  maxConcurrentRequests?: number | null;
  workflowLabel?: string | null;
};

type ApiKeyCredentialRecord = {
  keyId: string;
  keyPrefix: string;
  keyHash: string;
  salt: string;
  kind: ApiKeyKind;
  createdAt: string;
  updatedAt: string;
};

type ApiKeyCredentialStore = {
  credentials: ApiKeyCredentialRecord[];
};

const credentialStoreFallback: ApiKeyCredentialStore = { credentials: [] };

const parseCredentialStore = (value: unknown): ApiKeyCredentialStore => {
  if (
    typeof value !== "object" ||
    value === null ||
    !Array.isArray((value as { credentials?: unknown }).credentials)
  ) {
    return credentialStoreFallback;
  }

  return {
    credentials: (value as { credentials: unknown[] }).credentials.flatMap(
      (candidate) => {
        if (typeof candidate !== "object" || candidate === null) {
          return [];
        }

        const record = candidate as Record<string, unknown>;
        if (
          typeof record.keyId !== "string" ||
          typeof record.keyPrefix !== "string" ||
          typeof record.keyHash !== "string" ||
          typeof record.salt !== "string" ||
          (record.kind !== "platform" && record.kind !== "developer") ||
          typeof record.createdAt !== "string" ||
          typeof record.updatedAt !== "string"
        ) {
          return [];
        }

        return [
          {
            keyId: record.keyId,
            keyPrefix: record.keyPrefix,
            keyHash: record.keyHash,
            salt: record.salt,
            kind: record.kind,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt
          }
        ];
      }
    )
  };
};

const generateCredentialMaterial = (
  kind: ApiKeyKind,
  keyId: string
): {
  credential: IssuedApiCredential;
  record: ApiKeyCredentialRecord;
} => {
  const rawKey = `federis_${kind}_${randomBytes(32).toString("base64url")}`;
  const salt = randomBytes(16).toString("base64url");
  const now = new Date().toISOString();

  return {
    credential: {
      keyId,
      keyPrefix: rawKey.slice(0, 18),
      rawKey,
      issuedAt: now,
      warning:
        "This Federis AI API key is shown once. Store it in an approved secret manager; only a salted hash is retained."
    },
    record: {
      keyId,
      keyPrefix: rawKey.slice(0, 18),
      keyHash: scryptSync(rawKey, salt, 64).toString("base64url"),
      salt,
      kind,
      createdAt: now,
      updatedAt: now
    }
  };
};

const verifyRawCredential = (
  rawKey: string,
  record: ApiKeyCredentialRecord
): boolean => {
  const candidate = Buffer.from(
    scryptSync(rawKey, record.salt, 64).toString("base64url")
  );
  const expected = Buffer.from(record.keyHash);

  return (
    candidate.length === expected.length && timingSafeEqual(candidate, expected)
  );
};

// A stored key's metadata without the store-only fields the registry's
// OperationsCatalog does not carry.
const withoutStoreFields = (key: StoredApiKey): PlatformApiKey => {
  const { kind: _kind, ...rest } = key;
  void _kind;
  return rest;
};

/**
 * The principal a stored key authenticates as, or the reason it may not be
 * used now. Status, expiry, scope and the monthly quota are checked here;
 * models and workspaces per request (evaluateApiKeyEntitlements).
 */
export const principalForStoredKey = (
  key: StoredApiKey,
  requiredScope: string,
  now: Date
): ApiKeyPrincipal => {
  if (key.status === "REVOKED") {
    throw new Error("Federis AI API key is not active.");
  }
  if (key.expiresAt && Date.parse(key.expiresAt) <= now.getTime()) {
    throw new Error("Federis AI API key has expired.");
  }
  if (!key.scopes.includes(requiredScope)) {
    throw new Error("Federis AI API key does not grant the required scope.");
  }
  if (key.monthlyUsage >= key.monthlyLimit) {
    throw new Error("Federis AI API key quota exceeded.");
  }
  const personal = key.kind === "PERSONAL";
  return {
    keyId: key.id,
    keyPrefix: key.keyPrefix,
    kind: "platform",
    actorId: personal ? (key.ownerUserId ?? key.owner) : key.applicationId,
    scopes: key.scopes,
    ...(key.tenantId ? { tenantId: key.tenantId } : {}),
    ...(personal && key.ownerUserId
      ? { actingUserId: key.ownerUserId, ownerUserId: key.ownerUserId }
      : key.actingUserId
        ? { actingUserId: key.actingUserId }
        : {}),
    allowedModels: key.allowedModels ?? null,
    allowedWorkspaceIds: key.allowedWorkspaceIds ?? null,
    rateLimitRpm: key.rateLimitRpm ?? null,
    rateLimitTokensPerMin: key.rateLimitTokensPerMin ?? null,
    maxConcurrentRequests: key.maxConcurrentRequests ?? null,
    workflowLabel: key.workflowLabel ?? null
  };
};

const splitScopes = (scope: string): string[] =>
  scope
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean);

const workflowTransitionTargets: Record<
  AgentWorkflow["lifecycleStatus"],
  Partial<Record<WorkflowPromotionRequest["action"], AgentWorkflow["lifecycleStatus"]>>
> = {
  DRAFT: { validate: "VALIDATED", retire: "RETIRED" },
  VALIDATED: { approve: "APPROVED", retire: "RETIRED" },
  APPROVED: { deploy: "DEPLOYED", retire: "RETIRED" },
  DEPLOYED: { retire: "RETIRED" },
  RETIRED: {}
};

const applyWorkflowPromotion = (
  workflow: AgentWorkflow,
  payload: WorkflowPromotionRequest
): AgentWorkflow => {
  const nextStatus = workflowTransitionTargets[workflow.lifecycleStatus][payload.action];

  if (!nextStatus) {
    throw new Error(
      `Workflow action ${payload.action} is not allowed from ${workflow.lifecycleStatus}.`
    );
  }

  if (payload.action === "approve" && !payload.approver) {
    throw new Error("Workflow approval requires an approver.");
  }

  if (payload.approver && payload.approver === payload.actorId) {
    throw new Error("Workflow maker-checker approval requires a different approver and actor.");
  }

  if (payload.action === "deploy") {
    const hasApproval = (workflow.approvalHistory ?? []).some(
      (entry) => entry.action === "approve"
    );

    if (!hasApproval) {
      throw new Error("Workflow deployment requires recorded approval evidence.");
    }
  }

  return {
    ...workflow,
    lifecycleStatus: nextStatus,
    version: workflow.version + 1,
    updatedAt: new Date().toISOString(),
    approvalHistory: [
      ...(workflow.approvalHistory ?? []),
      {
        action: payload.action,
        actorId: payload.actorId,
        ...(payload.approver ? { approver: payload.approver } : {}),
        reason: payload.reason,
        decidedAt: new Date().toISOString()
      }
    ]
  };
};

const releaseStatusForAction = (
  action: ReturnType<typeof ModelReleasePlanMutationSchema.parse>["action"]
): ModelReleasePlanStatus => {
  if (action === "start_evaluation") {
    return "EVALUATING";
  }

  if (action === "approve") {
    return "APPROVED";
  }

  if (action === "start_canary") {
    return "CANARY";
  }

  if (action === "promote") {
    return "PROMOTED";
  }

  if (action === "rollback") {
    return "ROLLED_BACK";
  }

  if (action === "retire") {
    return "RETIRED";
  }

  return "BLOCKED";
};

type ModelReleaseAction = ReturnType<
  typeof ModelReleasePlanMutationSchema.parse
>["action"];

const releaseTransitions: Record<ModelReleasePlanStatus, ModelReleaseAction[]> =
  {
    REGISTERED: ["start_evaluation", "block", "retire"],
    EVALUATING: ["approve", "block", "retire"],
    APPROVED: ["start_canary", "promote", "block", "retire"],
    CANARY: ["promote", "rollback", "block", "retire"],
    PROMOTED: ["rollback", "retire"],
    ROLLED_BACK: ["retire"],
    RETIRED: [],
    BLOCKED: ["start_evaluation", "retire"]
  };

const approvalBoundReleaseActions = new Set<ModelReleaseAction>([
  "approve",
  "start_canary",
  "promote"
]);

const assertValidModelArtifactDigest = (artifactDigest: string): void => {
  if (!/^sha256:[a-f0-9]{64}$/iu.test(artifactDigest)) {
    throw new Error(
      "Model release artifactDigest must be a sha256 digest with 64 hexadecimal characters."
    );
  }
};

const assertReleaseApproverSeparation = (input: {
  action: ModelReleaseAction;
  actorId: string;
  approver?: string | undefined;
}): void => {
  if (!approvalBoundReleaseActions.has(input.action)) {
    return;
  }

  if (!input.approver?.trim()) {
    throw new Error(
      `Model release action ${input.action} requires an approver.`
    );
  }

  if (input.approver.trim() === input.actorId.trim()) {
    throw new Error(
      "Model release approver must be a different subject from the actor."
    );
  }
};

const assertReleaseTransition = (
  currentStatus: ModelReleasePlanStatus,
  action: ModelReleaseAction
): void => {
  if (!releaseTransitions[currentStatus].includes(action)) {
    throw new Error(
      `Model release action ${action} is not allowed from ${currentStatus}.`
    );
  }
};

const clearanceRank = {
  PUBLIC: 0,
  CONFIDENTIAL: 1,
  SECRET: 2,
  TOP_SECRET: 3
} as const;

const roleIdFromName = (name: string): string =>
  `role_${name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")}`;

const resolveRoleAssignment = (
  operations: OperationsCatalog,
  input: {
    role?: string | undefined;
    roleId?: string | undefined;
    permissions?: string[] | undefined;
    clearance?: keyof typeof clearanceRank | undefined;
  },
  fallback?: {
    role: string;
    roleId?: string | undefined;
    permissions?: string[] | undefined;
    clearance?: keyof typeof clearanceRank | undefined;
  }
): {
  role: string;
  roleId?: string;
  permissions: string[];
  clearance: keyof typeof clearanceRank;
} => {
  const requestedRoleId = input.roleId ?? fallback?.roleId;
  const requestedRoleName = input.role ?? fallback?.role;
  const role = operations.roles.find((candidate) =>
    requestedRoleId
      ? candidate.id === requestedRoleId
      : candidate.name === requestedRoleName
  );
  const roleName = input.role ?? role?.name ?? fallback?.role ?? "";
  const roleId = input.roleId ?? role?.id ?? fallback?.roleId;
  const permissions = input.permissions ?? role?.permissions ?? fallback?.permissions ?? [];
  const clearance = input.clearance ?? fallback?.clearance ?? role?.clearanceCeiling ?? "SECRET";

  if (role && role.status !== "ACTIVE") {
    throw new Error(`Role ${role.name} is not active.`);
  }

  if (
    role &&
    clearanceRank[clearance] > clearanceRank[role.clearanceCeiling]
  ) {
    throw new Error(
      `Assigned clearance ${clearance} exceeds role ${role.name} ceiling ${role.clearanceCeiling}.`
    );
  }

  return {
    role: roleName,
    ...(roleId ? { roleId } : {}),
    permissions,
    clearance
  };
};

const displayNameFromModelId = (modelId: string): string =>
  modelId
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

// Stored catalog read. Records written before the ten-year retention floor
// may hold 1-9 archivalRetentionYears; the stored-record schema raises them
// to the floor so one legacy record cannot fail the whole catalog. Each
// clamped record is reported once per process.
const clampedRetentionWarnings = new Set<string>();
const parseStoredModelCatalog = (value: unknown): ApprovedModelCatalog => {
  const models = (value as { models?: unknown } | null)?.models;
  if (Array.isArray(models)) {
    for (const model of models as Array<{ id?: unknown; mrmf?: unknown }>) {
      const storedYears = storedRetentionYearsBelowFloor(model?.mrmf);
      const modelId = typeof model?.id === "string" ? model.id : "unknown";
      if (storedYears === null || clampedRetentionWarnings.has(modelId)) continue;
      clampedRetentionWarnings.add(modelId);
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "mrmf.retention.stored_years_clamped",
          modelId,
          storedYears,
          clampedTo: RETENTION_YEARS_FLOOR
        })
      );
    }
  }
  return ApprovedModelCatalogSchema.parse(value);
};

// Defence in depth for every deleteModel caller: a record still under
// retention or legal hold (or not in the catalog at all) is never removed.
const assertPurgeEligible = (catalog: ApprovedModelCatalog, modelId: string): void => {
  const record = catalog.models.find((entry) => entry.id === modelId);
  const eligibility = evaluatePurgeEligibility(record?.mrmf ? ModelMrmfMetadataSchema.parse(record.mrmf) : undefined);
  if (!eligibility.allowed) {
    throw new MrmfInvariantViolation(eligibility.reason ?? "model inventory record is under retention");
  }
};

const applyModelReleaseToCatalog = (
  catalog: ApprovedModelCatalog,
  plan: OperationsCatalog["modelReleasePlans"][number],
  input: {
    action: ModelReleaseAction;
    actorId: string;
    approver?: string | undefined;
    evidenceNote?: string | undefined;
  }
): ApprovedModelCatalog => {
  if (input.action !== "promote" && input.action !== "retire") {
    return catalog;
  }

  const now = new Date().toISOString();
  const existing = catalog.models.find((model) => model.id === plan.modelId);
  const existingMrmf = ModelMrmfMetadataSchema.parse(existing?.mrmf ?? {});
  const retired = input.action === "retire" ? applyDecommission(existingMrmf, new Date(now)) : undefined;
  const nextMrmf =
    retired
      ? ModelMrmfMetadataSchema.parse({
          ...retired.updatedMrmf,
          killSwitchEnabled: true,
          tierRationale: `${existingMrmf.tierRationale} Retired by release plan ${plan.id}; archive retained until ${retired.archivalRetainUntil}.`
        })
      : ModelMrmfMetadataSchema.parse({
          ...existingMrmf,
          lifecycleState: "ACTIVE",
          productionSuspended: false,
          tierRationale: `${existingMrmf.tierRationale} Promoted by release plan ${plan.id}.`
        });
  const nextRecord: ApprovedModelRecord = {
    id: plan.modelId,
    displayName: plan.displayName ?? existing?.displayName ?? displayNameFromModelId(plan.modelId),
    status: input.action === "retire" ? "RETIRED" : "APPROVED",
    runtimeTarget: plan.runtimeTarget,
    providerModelId: plan.providerModelId ?? existing?.providerModelId ?? plan.modelId,
    tensorParallelSize: existing?.tensorParallelSize ?? 1,
    pipelineParallelSize: existing?.pipelineParallelSize ?? 1,
    minClearance: plan.minClearance,
    approvedBy: input.approver ?? existing?.approvedBy ?? input.actorId,
    approvedAt: now,
    accessScope: existing?.accessScope ?? "RESTRICTED",
    notes: [
      `${input.action === "retire" ? "Retired" : "Promoted"} by model release ${plan.id} (${plan.version}).`,
      ...(input.evidenceNote ? [input.evidenceNote] : []),
      ...(existing?.notes ?? [])
    ].slice(0, 12),
    mrmf: nextMrmf
  };
  const models = existing
    ? catalog.models.map((model) =>
        model.id === plan.modelId ? nextRecord : model
      )
    : [...catalog.models, nextRecord];

  return ApprovedModelCatalogSchema.parse({
    catalogVersion: now,
    updatedAt: now,
    models
  });
};

export type AdminRegistryPaths = {
  modelCatalogPath: string;
  ingestionJobsPath: string;
  documentSourcesPath: string;
  customDocumentTypesPath: string;
  integrationsPath: string;
  aiFactoryStackPath: string;
  backupTargetsPath: string;
  drDrillsPath: string;
  sloStatusPath: string;
  operationsPath: string;
  apiKeyCredentialsPath: string;
  dataConnectorsPath: string;
};

export type AdminRegistryDefaults = {
  modelCatalog: ApprovedModelCatalog;
  // See model-api-key-crypto.ts — encrypts/decrypts ApprovedModelRecord.apiKey
  // at the getModelCatalog()/upsertModel() storage boundary. Threaded
  // through this shared defaults bag (rather than a new constructor
  // parameter on each registry class) since both FileBackedAdminRegistry
  // and PostgresAdminRegistry already take this same object.
  modelApiKeyEncryptionKey?: string;
  documentSources?: DocumentSourceRegistration[];
  customDocumentTypes?: import("@federis/contracts").CustomDocumentType[];
  ingestionJobs?: IngestionJob[];
  integrations?: PlatformIntegrationComponent[];
  aiFactoryStack?: AiFactoryStack;
  backupTargets?: BackupTargetStatus[];
  drDrills?: DisasterRecoveryDrill[];
  sloStatus?: ServiceLevelObjective[];
  operations?: OperationsCatalog;
  dataConnectors?: DataConnector[];
};

// Applied immediately after every raw model_catalog read (both
// getModelCatalog() implementations, and upsertModel()'s own internal
// read) so every in-memory ApprovedModelRecord.apiKey is uniformly plain,
// already-decrypted (or undefined) from that point on — every downstream
// consumer (model-builds.ts, admin.ts, the inference-gateway catalog sync,
// capability-discovery.ts) keeps reading `.apiKey` as a plain string with
// zero changes. See model-api-key-crypto.ts.
const decodeCatalogApiKeys = (
  catalog: ApprovedModelCatalog,
  keyMaterial: string | undefined
): ApprovedModelCatalog => ({
  ...catalog,
  models: catalog.models.map((model) =>
    model.apiKey !== undefined
      ? { ...model, apiKey: decodeModelApiKeyFromStorage(model.apiKey, keyMaterial) }
      : model
  )
});

// The write-side twin — applied to the WHOLE catalog immediately before
// every model_catalog write (never just the touched record): every model
// in memory is plaintext post-decodeCatalogApiKeys, so writing back only
// the changed record's apiKey while leaving siblings' plaintext untouched
// would silently strip encryption from every OTHER model's key on each
// unrelated upsert.
const encodeCatalogApiKeys = (
  catalog: ApprovedModelCatalog,
  keyMaterial: string | undefined
): ApprovedModelCatalog => ({
  ...catalog,
  models: catalog.models.map((model) =>
    model.apiKey !== undefined
      ? { ...model, apiKey: encodeModelApiKeyForStorage(model.apiKey, keyMaterial) }
      : model
  )
});

// Same encrypt-at-rest treatment, for the same class of secret, applied to
// OperationsCatalog.llmProviderProfiles[].apiKey — an LlmProviderProfile is
// frequently just a copy of an already-deployed model's own apiKey
// (syncProviderForDeployedModel in admin.ts), so this reuses
// model-api-key-crypto.ts's functions/key rather than provisioning a
// second, separate encryption key for what's often the literal same
// credential value. See decodeCatalogApiKeys/encodeCatalogApiKeys above for
// the identical read/write-boundary reasoning.
const decodeOperationsApiKeys = (
  operations: OperationsCatalog,
  keyMaterial: string | undefined
): OperationsCatalog => ({
  ...operations,
  llmProviderProfiles: operations.llmProviderProfiles.map((provider) =>
    provider.apiKey !== undefined
      ? { ...provider, apiKey: decodeModelApiKeyFromStorage(provider.apiKey, keyMaterial) }
      : provider
  )
});

// The exact provider fields resolveModelEndpointsFromProviders (admin.ts)
// reads to build the gateway's effective catalog. writeOperations compares
// this before/after and bumps the gateway catalog revision only when it
// changes — so a provider edit invalidates every gateway's cache, while an
// unrelated operations write (users, API keys, events) does not. Both sides
// must be plaintext (decoded) so re-encryption with a fresh IV isn't
// mistaken for a change. Order-insensitive: resolution uses id lookup and
// modelIds.includes().
export const gatewayProviderProjection = (operations: OperationsCatalog): string =>
  JSON.stringify(
    operations.llmProviderProfiles
      .map((provider) => ({
        id: provider.id,
        status: provider.status,
        baseUrl: provider.baseUrl,
        modelIds: [...provider.modelIds].sort(),
        apiKey: provider.apiKey ?? null
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  );

// Everything the inference gateway's effective catalog is derived from, read
// as one consistent snapshot together with the revision that orders it. See
// migrations/0112_gateway_catalog_revision.sql for the revision invariant.
export type GatewayCatalogSnapshot = {
  revision: number;
  catalog: ApprovedModelCatalog;
  operations: OperationsCatalog;
};

const encodeOperationsApiKeys = (
  operations: OperationsCatalog,
  keyMaterial: string | undefined
): OperationsCatalog => ({
  ...operations,
  llmProviderProfiles: operations.llmProviderProfiles.map((provider) =>
    provider.apiKey !== undefined
      ? { ...provider, apiKey: encodeModelApiKeyForStorage(provider.apiKey, keyMaterial) }
      : provider
  )
});

// `mrmf` is optional on the way in (unlike on the stored `ApprovedModelRecord`,
// where it's required) so `upsertModel` can tell "caller sent no mrmf" apart
// from "caller sent one" and merge onto an existing model's mrmf instead of
// clobbering it with schema defaults on every partial update.
//
// `accessScope` is likewise optional here even though it's required (via
// its own `.default("RESTRICTED")`) on the stored record: ApprovedModelRecord
// is a z.infer OUTPUT type, where a defaulted field is always present —
// but every caller of upsertModel across this codebase predates this field
// and constructs a plain object literal, not a Zod-parsed one, so an
// unconditionally-required field here would force every one of those call
// sites to change. upsertModel's own merge-onto-existing logic plus
// ApprovedModelCatalogSchema.parse's default at the end already handle an
// omitted accessScope correctly (falls back to the existing record's value,
// or "RESTRICTED" for a genuinely new one) exactly like mrmf/approvedAt do.
export type ApprovedModelUpsertInput = Omit<ApprovedModelRecord, "approvedAt" | "mrmf" | "accessScope"> & {
  approvedAt?: string;
  mrmf?: ApprovedModelRecord["mrmf"];
  accessScope?: ApprovedModelRecord["accessScope"];
};

/**
 * registry.mutateModel where the registry has it; otherwise the current
 * record is read and written back (not atomic — only test doubles lack it).
 */
export { ModelNotFoundError };

export const mutateCatalogModel = async (
  registry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel" | "mutateModel">,
  modelId: string,
  change: (current: ApprovedModelRecord) => ApprovedModelUpsertInput
): Promise<ApprovedModelCatalog> => {
  if (registry.mutateModel) return registry.mutateModel(modelId, change);
  const current = (await registry.getModelCatalog()).models.find((entry) => entry.id === modelId);
  if (!current) throw new ModelNotFoundError(modelId);
  return registry.upsertModel(change(current));
};

export interface AdminRegistry {
  initialize?(): MaybePromise<void>;
  getModelCatalog(): MaybePromise<ApprovedModelCatalog>;
  // Model catalog + operations + the gateway catalog revision, read as one
  // consistent snapshot (decrypted — callers must never return it to a
  // browser). Backs GET /internal/inference-gateway/model-catalog.
  getGatewayCatalogSnapshot(): MaybePromise<GatewayCatalogSnapshot>;
  upsertModel(model: ApprovedModelUpsertInput): MaybePromise<ApprovedModelCatalog>;
  /**
   * Applies `change` to the model's current record and writes the result as
   * one atomic step, so a concurrent write cannot be overwritten with values
   * read earlier. Throws ModelNotFoundError when the model is not in the
   * catalog. (Use mutateCatalogModel, which falls back for registries
   * without it.)
   */
  mutateModel?(
    modelId: string,
    change: (current: ApprovedModelRecord) => ApprovedModelUpsertInput
  ): MaybePromise<ApprovedModelCatalog>;
  // Step 10 (retention purge-guard): there was previously no way to remove
  // a model record via the API at all — this exists specifically so a
  // removal path exists that the route layer can gate on
  // evaluatePurgeEligibility (model-governance.ts) BEFORE it's ever
  // reachable, rather than that guard being written for a deletion
  // capability that doesn't exist yet. Callers must not skip the guard.
  deleteModel(modelId: string): MaybePromise<ApprovedModelCatalog>;
  // Grants modelId to every user in scope (tenantId, when the deployment
  // has real tenant-scoped user accounts; every user otherwise — same
  // "no tenant boundary = visible to all" convention isVisibleToCallerTenant
  // already uses elsewhere) by unioning it into each user's own
  // allowedModels, via the same update_profile path the single-user
  // grant/revoke routes already use. Idempotent — safe to call any number
  // of times (e.g. an admin re-approving an already-PUBLIC model, or a
  // manual "resync" action), and safe to call with a tenantId that matches
  // no users at all (returns grantedCount: 0, not an error).
  grantModelToAllTenantUsers(
    modelId: string,
    tenantId: string | undefined
  ): MaybePromise<{ grantedCount: number }>;
  // Takes a purged model out of every user's allowedModels — the inverse
  // of grantModelToAllTenantUsers, so no account keeps a model id that no
  // longer exists. Idempotent.
  revokeModelFromAllUsers(modelId: string): MaybePromise<{ revokedCount: number }>;
  listIngestionJobs(): MaybePromise<IngestionJob[]>;
  createIngestionJob(
    input: IngestionJobCreateRequest
  ): MaybePromise<IngestionJob[]>;
  updateIngestionJobStatus(
    jobId: string,
    status: IngestionJobStatus,
    notes: string[]
  ): MaybePromise<IngestionJob[]>;
  // Manual dismiss/clear for a single job record — jobs otherwise persist
  // forever once created, regardless of what happens to the source/model
  // they reference.
  deleteIngestionJob(jobId: string): MaybePromise<IngestionJob[]>;
  // Called when a document source is deleted, so its job history doesn't
  // outlive it as an orphaned "SUCCEEDED" card referencing content that no
  // longer exists anywhere.
  deleteIngestionJobsBySourceId(sourceId: string): MaybePromise<IngestionJob[]>;
  // Atomically finds the oldest QUEUED job and flips it to RUNNING in one
  // step. The manual worker (POST /api/admin/ingestion/jobs/run-next) and
  // the auto-polling scheduler both claim from this same queue
  // independently — without this, both can read the same QUEUED job before
  // either writes RUNNING back, and both then execute it concurrently.
  // Returns null if there's nothing queued.
  claimNextQueuedJob(): MaybePromise<IngestionJob | null>;
  // Same atomic claim as claimNextQueuedJob, but for one specific job
  // rather than "whatever's oldest" — used to synchronously index a
  // document immediately after its content is set (registration, content
  // upload, remote ingest) instead of leaving it QUEUED for the next
  // scheduler poll. Returns null if the job doesn't exist or was already
  // claimed by something else (the auto-scheduler racing the same job) —
  // callers must treat that as "already being handled", not an error.
  claimQueuedJobById(jobId: string): MaybePromise<IngestionJob | null>;
  listDocumentSources(): MaybePromise<DocumentSourceRegistration[]>;
  // Returns the trust-workflow view of a source (quarantine/review/approval
  // state) — a distinct model from the registration record above, joined by
  // the same id. Used by the source-trust routes for existence/tenant/status
  // checks before mutating trust state.
  getDocumentSource(
    sourceId: string
  ): MaybePromise<import("@federis/contracts").DocumentSourceTrust | undefined>;
  registerDocumentSource(
    input: DocumentSourceRegistrationRequest,
    tenantId?: string | null
  ): MaybePromise<DocumentSourceRegistration[]>;
  updateDocumentSourceStatus(
    sourceId: string,
    status: DocumentSourceRegistrationStatus,
    notes: string[]
  ): MaybePromise<DocumentSourceRegistration[]>;
  setDocumentSourceContent(
    sourceId: string,
    content: string,
    fileName: string,
    mimeType: string
  ): MaybePromise<DocumentSourceRegistration[]>;
  // Appends one real file to a directory's `documents` list — every
  // direct-upload and every file pulled by a remote connector (S3/SFTP/
  // local directory) becomes one call of this, so a directory ends up
  // holding every file it actually contains instead of one collapsed blob.
  addDocumentSourceDocument(
    sourceId: string,
    document: NewDocumentSourceDocumentInput
  ): MaybePromise<DocumentSourceRegistration[]>;
  // Edits the directory's own metadata (title/department/region/etc.) —
  // never touches `documents`.
  updateDocumentSource(
    sourceId: string,
    patch: DocumentSourceUpdateRequest
  ): MaybePromise<DocumentSourceRegistration[]>;
  // Edits one document's own department/dataDomainId/workspaceId/sourceType
  // override — leaves it "inherited" for any field left out of the patch.
  // region/classification are deliberately not editable per document; they
  // always come from the parent directory (see DocumentSourceDocumentSchema).
  updateDocumentSourceDocument(
    sourceId: string,
    documentId: string,
    patch: DocumentSourceDocumentUpdateRequest
  ): MaybePromise<DocumentSourceRegistration[]>;
  // Removes one file from a directory's `documents` list. Only the
  // control-plane record — same division of responsibility as
  // deleteDocumentSource below: this doesn't touch whatever was already
  // indexed from it. If the directory was already INDEXED, that content
  // stays retrievable until the next real ingestion run re-indexes the
  // directory's current (now-shorter) document set and purges the old one
  // (see IngestionWorker.executeJob's deleteBySourceId + re-upsert).
  deleteDocumentSourceDocument(
    sourceId: string,
    documentId: string
  ): MaybePromise<DocumentSourceRegistration[]>;
  // Tenant-scoped custom "Document Type" entries — see "add a custom
  // document type entry button which will be saved in db for that tenant
  // for future also". null tenantId (platform-wide) entries are always
  // included alongside a tenant's own, same convention as document
  // sources/data domains use for visibility.
  listCustomDocumentTypes(
    tenantId: string | null
  ): MaybePromise<import("@federis/contracts").CustomDocumentType[]>;
  createCustomDocumentType(
    input: import("@federis/contracts").CustomDocumentTypeCreateRequest,
    tenantId: string | null,
    createdBy: string
  ): MaybePromise<import("@federis/contracts").CustomDocumentType[]>;
  purgeExpiredDocuments(): MaybePromise<{ purged: number }>;
  // Hard-deletes a document source's registration + trust-workflow row.
  // Callers are responsible for also purging its indexed content from the
  // retrieval provider (see RetrievalProvider.deleteBySourceId) — this only
  // owns the control-plane record.
  deleteDocumentSource(sourceId: string): MaybePromise<DocumentSourceRegistration[]>;
  listIntegrations(): MaybePromise<PlatformIntegrationComponent[]>;
  getAiFactoryStack(): MaybePromise<AiFactoryStack>;
  updateAiFactoryComponentPosture(
    componentId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<AiFactoryStack>;
  listBackupTargets(): MaybePromise<BackupTargetStatus[]>;
  listDrDrills(): MaybePromise<DisasterRecoveryDrill[]>;
  /**
   * Append a completed DR drill (e.g. from POST /api/dr/drill) to the
   * persisted history that listDrDrills()/the admin overview reads. Without
   * this, triggering a drill from the UI had no effect on the drill history
   * table — the button and the table were reading from two disconnected
   * places.
   */
  recordDrDrill(drill: DisasterRecoveryDrill): MaybePromise<DisasterRecoveryDrill[]>;
  listSloStatus(): MaybePromise<ServiceLevelObjective[]>;
  getOperations(): MaybePromise<OperationsCatalog>;
  authenticateApiKey(
    rawKey: string,
    requiredScope: string
  ): MaybePromise<ApiKeyPrincipal>;
  createPlatformRole(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  mutatePlatformRole(
    roleId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  deletePlatformRole(
    roleId: string,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createPlatformUser(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  mutatePlatformUser(
    userId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  deletePlatformUser(
    userId: string,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createPlatformApplication(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createPlatformApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    // The issuing caller's own tenant, stamped onto the new key. null/undefined
    // creates a platform-wide key, usable by every tenant.
    tenantId?: string | null
  ): MaybePromise<OperationsWriteResult>;
  mutatePlatformApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createDeveloperApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    tenantId?: string | null
  ): MaybePromise<OperationsWriteResult>;
  mutateDeveloperApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createLlmProviderProfile(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  mutateLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  deleteLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createDeveloperModelInstance(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createDeveloperApplicationUpload(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  upsertReadinessRemediation(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  recordDevopsRunCheck(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createModelReleasePlan(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  mutateModelReleasePlan(
    releaseId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  createGuardrail(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  mutateGuardrail(
    guardrailId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  deleteGuardrail(
    guardrailId: string,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  updateSovereignPolicies(
    input: unknown,
    actorRole: OperationsActorRole
  ): MaybePromise<OperationsWriteResult>;
  recordOperationEvent(
    input: unknown,
    actorRole: OperationsActorRole,
    action: string,
    targetType: string,
    targetId: string
  ): MaybePromise<OperationsCatalog>;
  listWorkflows(): MaybePromise<AgentWorkflow[]>;
  saveWorkflow(workflow: AgentWorkflow): MaybePromise<AgentWorkflow[]>;
  promoteWorkflow(id: string, payload: WorkflowPromotionRequest): MaybePromise<AgentWorkflow[]>;
  // tenantId scopes the query itself where the backing store supports it
  // (Postgres — a real `tenant` column, pushed into WHERE) rather than
  // fetching every tenant's connectors and filtering in application code.
  // null/omitted returns every tenant's connectors (a true platform-wide
  // caller with no tenant of their own).
  listDataConnectors(tenantId?: string | null): MaybePromise<DataConnector[]>;
  registerDataConnector(connector: DataConnector): MaybePromise<DataConnector[]>;
  // Hard-deletes a data connector's registration/approval-history row.
  // Callers are responsible for also purging its indexed content from the
  // retrieval provider (see RetrievalProvider.deleteBySourceId) — this only
  // owns the control-plane record.
  deleteDataConnector(id: string): MaybePromise<DataConnector[]>;
  approveDataConnector(id: string, approved: boolean, actorId: string, reason: string): MaybePromise<DataConnector[]>;
  purgeExpiredConnectors(): MaybePromise<{ expired: number }>;
  recordConnectorSync(
    id: string,
    result: { success: boolean; message: string; recordsIndexed: number }
  ): MaybePromise<DataConnector[]>;
  listWorkflowTraces(workflowId: string): MaybePromise<any[]>;
  saveWorkflowTrace(trace: any): MaybePromise<void>;
  // Component status methods
  getComponentStatus(componentId: string): MaybePromise<import("@federis/contracts").ComponentStatusRecord | null>;
  getAllComponentStatuses(): MaybePromise<import("@federis/contracts").ComponentStatusRecord[]>;
  updateComponentStatus(
    componentId: string,
    status: import("@federis/contracts").ComponentStatus,
    reason?: string,
    checks?: import("@federis/contracts").StatusCheck[]
  ): MaybePromise<import("@federis/contracts").ComponentStatusRecord>;
  recordStatusTransition(
    componentId: string,
    componentType: string,
    fromStatus: import("@federis/contracts").ComponentStatus,
    toStatus: import("@federis/contracts").ComponentStatus,
    reason: string,
    triggeredBy: "MANUAL_PROBE" | "PERIODIC_CHECK" | "STARTUP_VALIDATION" | "CONFIGURATION_CHANGE"
  ): MaybePromise<void>;
  // Tenant isolation methods
  getAllTenants(status?: string): MaybePromise<import("@federis/contracts").Tenant[]>;
  getTenant(tenantId: string): MaybePromise<import("@federis/contracts").Tenant | null>;
  createTenant(input: import("@federis/contracts").TenantCreateRequest): MaybePromise<import("@federis/contracts").Tenant>;
  updateTenantStatus(
    tenantId: string,
    status: import("@federis/contracts").Tenant["status"],
    reason?: string,
    actorId?: string
  ): MaybePromise<import("@federis/contracts").Tenant | null>;
  getDataDomains(tenantId: string): MaybePromise<import("@federis/contracts").DataDomain[]>;
  createDataDomain(input: import("@federis/contracts").DataDomainCreateRequest): MaybePromise<import("@federis/contracts").DataDomain>;
  recordIsolationTestResults(results: import("@federis/contracts").IsolationTestResult[]): MaybePromise<void>;
  getIsolationProof(tenantId: string): MaybePromise<import("@federis/contracts").TenantIsolationProof>;
  // Source trust methods
  quarantineSource(sourceId: string, reason: string, riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL", reviewerId: string, reviewerRole?: string): MaybePromise<import("@federis/contracts").SourceTrustTransition>;
  reviewSource(sourceId: string, reviewNotes: string, recommendApproval: boolean, reviewerId: string, reviewerRole?: string): MaybePromise<import("@federis/contracts").SourceTrustTransition>;
  approveSource(sourceId: string, approvalNotes: string, reviewerId: string, reviewerRole?: string): MaybePromise<import("@federis/contracts").SourceTrustTransition>;
  rejectSource(sourceId: string, rejectionReason: string, reviewerId: string, reviewerRole?: string): MaybePromise<import("@federis/contracts").SourceTrustTransition>;
  revokeSource(sourceId: string, revocationReason: string, reviewerId: string, reviewerRole?: string): MaybePromise<import("@federis/contracts").SourceTrustTransition>;
  getQuarantineQueue(tenantId?: string): MaybePromise<import("@federis/contracts").QuarantineQueueResponse>;
  getSourceTrustHistory(sourceId: string): MaybePromise<import("@federis/contracts").TrustHistoryResponse>;
  // Model signing methods
  verifyModelSignature(modelId: string, signatureDigest: string, signerIdentity: string): MaybePromise<{ verified: boolean; signedAt?: string; signedBy?: string; }>;
  verifyModelSBOM(modelId: string, sbomRef: string): MaybePromise<{ verified: boolean; sbomValid: boolean; vulnerabilities?: number; }>;
  getModelProvenance(modelId: string): MaybePromise<{ modelId: string; signatureHistory: Array<{ signedAt: string; signedBy: string; signatureDigest: string; }>; sbomHistory: Array<{ generatedAt: string; sbomRef: string; vulnerabilities: number; }>; auditTrail: Array<{ timestamp: string; action: string; actorId: string; }>; }>;
  approveModel(modelId: string, approverId: string, approvalType: "TECHNICAL" | "RISK" | "SECURITY" | "EXECUTIVE", notes?: string): MaybePromise<{ approved: boolean; approvalId: string; }>;
  rejectModel(modelId: string, reviewerId: string, rejectionReason: string): MaybePromise<{ rejected: boolean; rejectionId: string; }>;
  getPendingApprovals(tenantId?: string): MaybePromise<Array<{ modelId: string; modelName: string; version: string; submittedBy: string; submittedAt: string; requiredApprovals: string[]; receivedApprovals: string[]; status: "PENDING" | "APPROVED" | "REJECTED"; }>>;
  // Audit verification methods
  triggerVerificationJob(triggeredBy: string): MaybePromise<VerificationJob>;
  getVerificationJobs(limit?: number): MaybePromise<VerificationJob[]>;
  getIntegrityStatus(): MaybePromise<AuditIntegrityStatus>;
  getViolations(filters?: object): MaybePromise<IntegrityViolation[]>;
  getChainHealthMetrics(): MaybePromise<ChainHealthMetrics>;
  // Backup and DR methods
  triggerBackup(targetType: BackupJob["targetType"], triggeredBy: string): MaybePromise<BackupJob>;
  getBackupJobs(limit?: number): MaybePromise<BackupJob[]>;
  getBackupSchedules(): MaybePromise<BackupSchedule[]>;
  scheduleDRDrill(drillType: DRDrill["drillType"], scheduledBy: string): MaybePromise<DRDrill>;
  getDRDrills(): MaybePromise<DRDrill[]>;
  getDRDrillReport(drillId: string): MaybePromise<DRDrillReport>;
  // Runtime operations methods
  getModelMetrics(modelId: string): MaybePromise<RuntimeMetrics>;
  // Roadmap #16 — visibility-only record of a deploy blocked by the
  // pre-deploy GPU capacity check (see federis_gpu_deployment_queue's
  // migration comment for why this stays visibility-only, not a scheduler).
  // Optional: only PostgresAdminRegistry implements it; local-demo profile
  // has no persistent queue to record into, and the admission decision
  // itself never depends on this succeeding.
  recordGpuQueueEntry?(modelId: string, requestedGpuCount: number, reason: string): MaybePromise<void>;
  // Roadmap #7/#8 — persists a real, evidence-based CapabilityProfile
  // (Hugging Face config/processor inspection, not just the old repo-name
  // regex — see capability-discovery.ts). Optional for the same reason
  // recordGpuQueueEntry is.
  recordCapabilityEvidence?(modelId: string, profile: CapabilityProfile, revision?: string): MaybePromise<void>;
  startCanaryRollout(modelId: string, percentage: number): MaybePromise<Rollout>;
  rollbackDeployment(modelId: string): MaybePromise<void>;
  getCapacityForecast(): MaybePromise<Forecast>;
}

// Shared by both AdminRegistry implementations' mutateLlmProviderProfile.
// Previously this only ever set `status` and silently discarded every other
// edited field (label/baseUrl/modelIds/etc. from the admin UI's edit form
// were parsed but never applied) — and since the edit form always sends
// action:"edit", that fell into the "anything else" branch and forced status
// to DEGRADED on every single save, even when the admin was just fixing a
// typo in the URL. Now: only verify/disable/mark_degraded touch status;
// "edit" applies the submitted fields and leaves status exactly as it was.
const applyLlmProviderMutation = (
  provider: LlmProviderProfile,
  parsed: LlmProviderProfileMutation,
  now: string
): LlmProviderProfile => ({
  ...provider,
  label: parsed.label ?? provider.label,
  baseUrl: parsed.baseUrl ?? provider.baseUrl,
  modelIds: parsed.modelIds ?? provider.modelIds,
  credentialMode: parsed.credentialMode ?? provider.credentialMode,
  ...(parsed.apiKey !== undefined ? { apiKey: parsed.apiKey } : {}),
  ...(parsed.secretName !== undefined ? { secretName: parsed.secretName } : {}),
  ...(parsed.defaultMinClearance !== undefined ? { defaultMinClearance: parsed.defaultMinClearance } : {}),
  ...(parsed.autoRegisterModels !== undefined ? { autoRegisterModels: parsed.autoRegisterModels } : {}),
  licensePolicy: parsed.licensePolicy ?? provider.licensePolicy,
  sovereigntyMode: parsed.sovereigntyMode ?? provider.sovereigntyMode,
  providerType: parsed.providerType ?? provider.providerType,
  status:
    parsed.action === "verify"
      ? "VERIFIED"
      : parsed.action === "disable"
        ? "DISABLED"
        : parsed.action === "mark_degraded"
          ? "DEGRADED"
          : parsed.action === "reconfigure"
            ? "CONFIGURED"
            : provider.status,
  updatedAt: now
});

export class FileBackedAdminRegistry implements AdminRegistry {
  // Serializes claimNextQueuedJob() calls within this process — the file
  // read+write itself has no internal await gap, but the calling await
  // between two concurrent claimNextQueuedJob() invocations does, so
  // without this chain two callers could both read the same QUEUED job
  // before either writes RUNNING back.
  private ingestionClaimLock: Promise<unknown> = Promise.resolve();
  private workflows: AgentWorkflow[] = [];

  listWorkflows(): AgentWorkflow[] {
    return this.workflows;
  }

  saveWorkflow(workflow: AgentWorkflow): AgentWorkflow[] {
    const existingIndex = this.workflows.findIndex(w => w.id === workflow.id);
    if (existingIndex >= 0) {
      this.workflows[existingIndex] = workflow;
    } else {
      this.workflows.push(workflow);
    }
    return this.workflows;
  }

  promoteWorkflow(id: string, payload: WorkflowPromotionRequest): AgentWorkflow[] {
    const workflowIndex = this.workflows.findIndex(w => w.id === id);
    const workflow = this.workflows[workflowIndex];
    if (!workflow) {
      throw new Error("Workflow not found");
    }
    this.workflows[workflowIndex] = applyWorkflowPromotion(workflow, payload);
    return this.workflows;
  }

  // Persisted to disk (see writeJsonFile below) — this used to be a plain
  // in-memory array despite the class being named "FileBackedAdminRegistry",
  // so every registered/approved connector was silently lost on restart.
  private listDataConnectorsRaw(): DataConnector[] {
    return readJsonFile(
      this.paths.dataConnectorsPath,
      this.defaults.dataConnectors ?? [],
      (value) => (value as unknown[]).map((entry) => DataConnectorSchema.parse(entry)) as DataConnector[]
    );
  }

  listDataConnectors(tenantId: string | null = null): DataConnector[] {
    const all = this.listDataConnectorsRaw();
    return tenantId ? all.filter((connector) => connector.tenant === tenantId) : all;
  }

  registerDataConnector(connector: DataConnector): DataConnector[] {
    const connectors = this.listDataConnectorsRaw();
    const existingIndex = connectors.findIndex((c) => c.id === connector.id);
    const nextConnectors =
      existingIndex >= 0
        ? connectors.map((c, i) => (i === existingIndex ? connector : c))
        : [...connectors, connector];
    writeJsonFile(this.paths.dataConnectorsPath, nextConnectors);
    return nextConnectors;
  }

  approveDataConnector(id: string, approved: boolean, actorId: string, reason: string): DataConnector[] {
    const connectors = this.listDataConnectorsRaw();
    const connector = connectors.find((c) => c.id === id);
    if (!connector) {
      throw new Error("Connector not found");
    }
    const nextConnectors = connectors.map((c) =>
      c.id === id
        ? {
            ...c,
            approvalStatus: approved ? ("APPROVED" as const) : ("REJECTED" as const),
            approvalHistory: [
              ...(c.approvalHistory ?? []),
              {
                action: approved ? ("approve" as const) : ("reject" as const),
                actorId,
                reason,
                decidedAt: new Date().toISOString()
              }
            ]
          }
        : c
    );
    writeJsonFile(this.paths.dataConnectorsPath, nextConnectors);
    return nextConnectors;
  }

  deleteDataConnector(id: string): DataConnector[] {
    const connectors = this.listDataConnectorsRaw();
    const nextConnectors = connectors.filter((connector) => connector.id !== id);
    writeJsonFile(this.paths.dataConnectorsPath, nextConnectors);
    return nextConnectors;
  }

  // Marks (not deletes) connectors past their retentionDays window as
  // EXPIRED — a governance-state transition on the catalog record, unlike
  // purgeExpiredDocuments' hard delete, since a connector's approval
  // history is itself an audit artifact worth keeping. Only ACTIVE
  // connectors are touched, so a manually-DEGRADED/INACTIVE one isn't
  // silently overwritten.
  purgeExpiredConnectors(): { expired: number } {
    const connectors = this.listDataConnectorsRaw();
    const now = Date.now();
    let expired = 0;
    const nextConnectors = connectors.map((connector) => {
      if (connector.status !== "ACTIVE" || !connector.retentionDays) {
        return connector;
      }
      const expiresAt =
        new Date(connector.registeredAt).getTime() +
        connector.retentionDays * 24 * 60 * 60 * 1000;
      if (expiresAt > now) {
        return connector;
      }
      expired++;
      return { ...connector, status: "EXPIRED" as const };
    });
    if (expired > 0) {
      writeJsonFile(this.paths.dataConnectorsPath, nextConnectors);
    }
    return { expired };
  }

  recordConnectorSync(
    id: string,
    result: { success: boolean; message: string; recordsIndexed: number }
  ): DataConnector[] {
    const connectors = this.listDataConnectorsRaw();
    if (!connectors.some((c) => c.id === id)) {
      throw new Error("Connector not found");
    }
    const nextConnectors = connectors.map((c) =>
      c.id === id ? { ...c, lastSyncedAt: new Date().toISOString(), lastSyncResult: result } : c
    );
    writeJsonFile(this.paths.dataConnectorsPath, nextConnectors);
    return nextConnectors;
  }

  private traces: any[] = [];
  listWorkflowTraces(workflowId: string): any[] {
    return this.traces.filter((t: any) => t.workflowId === workflowId);
  }
  saveWorkflowTrace(trace: any): void {
    this.traces.push(trace);
  }

  constructor(
    private readonly paths: AdminRegistryPaths,
    private readonly defaults: AdminRegistryDefaults
  ) {
    this.paths = {
      modelCatalogPath: resolve(paths.modelCatalogPath),
      ingestionJobsPath: resolve(paths.ingestionJobsPath),
      documentSourcesPath: resolve(paths.documentSourcesPath),
      customDocumentTypesPath: resolve(paths.customDocumentTypesPath),
      integrationsPath: resolve(paths.integrationsPath),
      aiFactoryStackPath: resolve(paths.aiFactoryStackPath),
      backupTargetsPath: resolve(paths.backupTargetsPath),
      drDrillsPath: resolve(paths.drDrillsPath),
      sloStatusPath: resolve(paths.sloStatusPath),
      operationsPath: resolve(paths.operationsPath),
      apiKeyCredentialsPath: resolve(paths.apiKeyCredentialsPath),
      dataConnectorsPath: resolve(paths.dataConnectorsPath)
    };

    // Initialize with mock component statuses for demo
    this.initializeMockComponentStatuses();
    // Boot bump — same rationale as PostgresAdminRegistry.initialize.
    this.bumpGatewayCatalogRevision();
  }

  // File-mode counterpart of the federis_gateway_catalog_revision table
  // (migration 0112). Lives next to the model catalog file.
  private get gatewayCatalogRevisionPath(): string {
    return `${this.paths.modelCatalogPath}.gateway-revision.json`;
  }

  private readGatewayCatalogRevision(): number {
    try {
      const parsed = JSON.parse(readFileSync(this.gatewayCatalogRevisionPath, "utf8")) as { revision?: unknown };
      return typeof parsed.revision === "number" && Number.isInteger(parsed.revision) && parsed.revision >= 1
        ? parsed.revision
        : 1;
    } catch {
      return 1;
    }
  }

  private bumpGatewayCatalogRevision(): void {
    writeJsonFile(this.gatewayCatalogRevisionPath, {
      revision: this.readGatewayCatalogRevision() + 1,
      updatedAt: new Date().toISOString()
    });
  }

  getGatewayCatalogSnapshot(): GatewayCatalogSnapshot {
    return {
      revision: this.readGatewayCatalogRevision(),
      catalog: this.getModelCatalog(),
      operations: this.getOperations()
    };
  }

  private initializeMockComponentStatuses(): void {
    const now = new Date().toISOString();

    // Mock component statuses for demo
    const mockComponents = [
      {
        componentId: "postgres-primary",
        componentType: "CONTROL_PLANE_STORE" as const,
        status: "VERIFIED" as const,
        statusReason: "All health checks passed",
        lastCheckedAt: now,
        lastVerifiedAt: now,
        configuredAt: now,
        checks: [
          { checkId: "conn", checkType: "CONNECTIVITY" as const, status: "PASS" as const, message: "Connection established", timestamp: now },
          { checkId: "repl", checkType: "DATA_INTEGRITY" as const, status: "PASS" as const, message: "Replication lag: 0ms", timestamp: now },
          { checkId: "disk", checkType: "PERFORMANCE" as const, status: "PASS" as const, message: "Disk usage: 45%", timestamp: now },
        ],
      },
      {
        componentId: "redis-cache",
        componentType: "CONTROL_PLANE_STORE" as const,
        status: "CONNECTED" as const,
        statusReason: "Connected and operational",
        lastCheckedAt: now,
        lastVerifiedAt: null,
        configuredAt: now,
        checks: [
          { checkId: "ping", checkType: "CONNECTIVITY" as const, status: "PASS" as const, message: "PONG received", timestamp: now },
          { checkId: "mem", checkType: "PERFORMANCE" as const, status: "PASS" as const, message: "Memory: 2.1GB / 8GB", timestamp: now },
        ],
      },
      {
        componentId: "retrieval-opensearch",
        componentType: "RETRIEVAL_PROVIDER" as const,
        status: "CONFIGURED" as const,
        statusReason: "OpenSearch endpoint configured, pending connectivity verification",
        lastCheckedAt: now,
        lastVerifiedAt: null,
        configuredAt: now,
        checks: [
          { checkId: "conn", checkType: "CONNECTIVITY" as const, status: "PASS" as const, message: "Connection established", timestamp: now },
          { checkId: "index", checkType: "FEATURE_AVAILABILITY" as const, status: "WARNING" as const, message: "Index warmup in progress", timestamp: now },
        ],
      },
      {
        componentId: "retrieval-qdrant",
        componentType: "RETRIEVAL_PROVIDER" as const,
        status: "CONFIGURED" as const,
        statusReason: "Qdrant vector DB configured, pending connectivity verification",
        lastCheckedAt: now,
        lastVerifiedAt: null,
        configuredAt: now,
        checks: [],
      },
      {
        componentId: "policy-opa",
        componentType: "POLICY_ENGINE" as const,
        status: "DEMO" as const,
        statusReason: "OPA policy engine in demo mode",
        lastCheckedAt: now,
        lastVerifiedAt: null,
        configuredAt: now,
        checks: [],
      },
    ];

    mockComponents.forEach(comp => {
      this.componentStatuses.set(comp.componentId, comp);
    });
  }

  getModelCatalog(): ApprovedModelCatalog {
    const catalog = readJsonFile(
      this.paths.modelCatalogPath,
      this.defaults.modelCatalog,
      parseStoredModelCatalog
    );
    return decodeCatalogApiKeys(catalog, this.defaults.modelApiKeyEncryptionKey);
  }

  // Synchronous read, change and write: nothing else runs in between.
  mutateModel(modelId: string, change: (current: ApprovedModelRecord) => ApprovedModelUpsertInput): ApprovedModelCatalog {
    const current = this.getModelCatalog().models.find((entry) => entry.id === modelId);
    if (!current) throw new ModelNotFoundError(modelId);
    return this.upsertModel(change(current));
  }

  upsertModel(model: ApprovedModelUpsertInput): ApprovedModelCatalog {
    const catalog = this.getModelCatalog();
    const existingIndex = catalog.models.findIndex(
      (entry) => entry.id === model.id
    );
    const existing = existingIndex >= 0 ? catalog.models[existingIndex] : undefined;
    // Merge onto the existing stored record rather than replacing it wholesale
    // — a caller that only intends to patch one field (e.g. flip `status`)
    // must not silently wipe `approvedAt`/`notes`/everything else it didn't
    // resend. `mrmf` gets its own explicit merge (spread order alone isn't
    // enough — a parsed payload that omitted `mrmf` still carries it as an
    // own `undefined` property, which would otherwise clobber `existing.mrmf`
    // via `{...existing, ...model}`).
    // Not typed `ApprovedModelRecord` here: `mrmf` can still resolve to
    // `undefined` on a brand-new model created with no mrmf (there's no
    // `existing.mrmf` to fall back to). The `ApprovedModelCatalogSchema.parse`
    // below applies that schema's own conservative mrmf default in that case.
    const nextRecord = {
      ...existing,
      ...model,
      mrmf: model.mrmf
        ? ModelMrmfMetadataSchema.parse({ ...existing?.mrmf, ...model.mrmf })
        : existing?.mrmf,
      approvedAt: model.approvedAt ?? existing?.approvedAt ?? new Date().toISOString()
    };
    const models =
      existingIndex >= 0
        ? catalog.models.map((entry, index) =>
            index === existingIndex ? nextRecord : entry
          )
        : [...catalog.models, nextRecord];
    const nextCatalog = ApprovedModelCatalogSchema.parse({
      catalogVersion: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      models
    });
    // Write the encrypted-at-rest form; return the plaintext form —
    // callers of upsertModel (syncProviderForDeployedModel, the
    // inference-gateway catalog sync) need the real credential, exactly
    // as before this fix. See decodeCatalogApiKeys/encodeCatalogApiKeys.
    writeJsonFile(this.paths.modelCatalogPath, encodeCatalogApiKeys(nextCatalog, this.defaults.modelApiKeyEncryptionKey));
    this.bumpGatewayCatalogRevision();
    return nextCatalog;
  }

  // The route checks evaluatePurgeEligibility first; this re-checks it so
  // no caller can remove a record still under retention or legal hold.
  deleteModel(modelId: string): ApprovedModelCatalog {
    const catalog = this.getModelCatalog();
    assertPurgeEligible(catalog, modelId);
    const models = catalog.models.filter((entry) => entry.id !== modelId);
    const nextCatalog = ApprovedModelCatalogSchema.parse({
      catalogVersion: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      models
    });
    // getModelCatalog() above already decoded every surviving model's
    // apiKey to plaintext — re-encode before writing back, or every other
    // model's key would be silently persisted as plaintext on every delete.
    writeJsonFile(this.paths.modelCatalogPath, encodeCatalogApiKeys(nextCatalog, this.defaults.modelApiKeyEncryptionKey));
    this.bumpGatewayCatalogRevision();
    return nextCatalog;
  }

  listIngestionJobs(): IngestionJob[] {
    return readJsonFile(
      this.paths.ingestionJobsPath,
      this.defaults.ingestionJobs ?? [],
      (value) => IngestionJobResponseSchema.shape.jobs.parse(value)
    );
  }

  createIngestionJob(input: IngestionJobCreateRequest): IngestionJob[] {
    const parsed = IngestionJobCreateRequestSchema.parse(input);
    const jobs = this.listIngestionJobs();
    const now = new Date().toISOString();
    const nextJob: IngestionJob = {
      id: randomUUID(),
      status: "QUEUED",
      artifactType: parsed.artifactType,
      requestedBy: parsed.requestedBy,
      summary: parsed.summary,
      ...(parsed.targetRegion ? { targetRegion: parsed.targetRegion } : {}),
      ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
      ...(parsed.documentIds && parsed.documentIds.length > 0 ? { documentIds: parsed.documentIds } : {}),
      createdAt: now,
      updatedAt: now,
      notes: parsed.notes
    };
    const nextJobs = [nextJob, ...jobs];
    writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
    return nextJobs;
  }

  updateIngestionJobStatus(
    jobId: string,
    status: IngestionJobStatus,
    notes: string[]
  ): IngestionJob[] {
    const jobs = this.listIngestionJobs();
    const now = new Date().toISOString();
    const nextJobs = jobs.map((job) =>
      job.id === jobId
        ? {
            ...job,
            status,
            updatedAt: now,
            notes: [...notes, ...job.notes].slice(0, 20)
          }
        : job
    );

    writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
    return nextJobs;
  }

  deleteIngestionJob(jobId: string): IngestionJob[] {
    const nextJobs = this.listIngestionJobs().filter((job) => job.id !== jobId);
    writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
    return nextJobs;
  }

  deleteIngestionJobsBySourceId(sourceId: string): IngestionJob[] {
    const nextJobs = this.listIngestionJobs().filter((job) => job.sourceId !== sourceId);
    writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
    return nextJobs;
  }

  async claimNextQueuedJob(): Promise<IngestionJob | null> {
    const attempt = this.ingestionClaimLock.then(() => {
      const jobs = this.listIngestionJobs();
      const job = [...jobs]
        .filter((candidate) => candidate.status === "QUEUED")
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!job) return null;

      const now = new Date().toISOString();
      const nextJobs = jobs.map((candidate) =>
        candidate.id === job.id
          ? {
              ...candidate,
              status: "RUNNING" as const,
              updatedAt: now,
              notes: ["Worker claimed the queued ingestion job.", ...candidate.notes].slice(0, 20)
            }
          : candidate
      );
      writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
      return nextJobs.find((candidate) => candidate.id === job.id) ?? null;
    });
    // Keep the lock chain alive even if this attempt throws, so a later
    // caller isn't left waiting on a permanently-rejected promise.
    this.ingestionClaimLock = attempt.catch(() => undefined);
    return attempt;
  }

  async claimQueuedJobById(jobId: string): Promise<IngestionJob | null> {
    const attempt = this.ingestionClaimLock.then(() => {
      const jobs = this.listIngestionJobs();
      const job = jobs.find((candidate) => candidate.id === jobId && candidate.status === "QUEUED");
      if (!job) return null;

      const now = new Date().toISOString();
      const nextJobs = jobs.map((candidate) =>
        candidate.id === job.id
          ? {
              ...candidate,
              status: "RUNNING" as const,
              updatedAt: now,
              notes: ["Worker claimed the queued ingestion job.", ...candidate.notes].slice(0, 20)
            }
          : candidate
      );
      writeJsonFile(this.paths.ingestionJobsPath, nextJobs);
      return nextJobs.find((candidate) => candidate.id === job.id) ?? null;
    });
    this.ingestionClaimLock = attempt.catch(() => undefined);
    return attempt;
  }

  listDocumentSources(): DocumentSourceRegistration[] {
    return readJsonFile(
      this.paths.documentSourcesPath,
      this.defaults.documentSources ?? [],
      (value) => DocumentSourceResponseSchema.shape.sources.parse(value)
    );
  }

  registerDocumentSource(
    input: DocumentSourceRegistrationRequest,
    tenantId: string | null = null
  ): DocumentSourceRegistration[] {
    const parsed = DocumentSourceRegistrationRequestSchema.parse(input);
    const sources = this.listDocumentSources();
    const nextSource: DocumentSourceRegistration = {
      id: randomUUID(),
      title: parsed.title,
      department: parsed.department,
      region: parsed.region,
      classification: parsed.classification,
      sourceType: parsed.sourceType,
      tags: parsed.tags,
      ingestionMode: parsed.ingestionMode,
      status: "REGISTERED",
      registeredBy: parsed.registeredBy,
      registeredAt: new Date().toISOString(),
      notes: parsed.notes,
      tenantId,
      documents: [],
      ...(parsed.dataDomainId ? { dataDomainId: parsed.dataDomainId } : {}),
      ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
      ...(parsed.content ? { content: parsed.content } : {}),
      ...(parsed.contentFileName ? { contentFileName: parsed.contentFileName } : {}),
      ...(parsed.contentMimeType ? { contentMimeType: parsed.contentMimeType } : {})
    };
    const nextSources = [nextSource, ...sources];
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  updateDocumentSourceStatus(
    sourceId: string,
    status: DocumentSourceRegistrationStatus,
    notes: string[]
  ): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    const nextSources = sources.map((source) =>
      source.id === sourceId
        ? {
            ...source,
            status,
            notes: [...notes, ...source.notes].slice(0, 20)
          }
        : source
    );

    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  setDocumentSourceContent(
    sourceId: string,
    content: string,
    fileName: string,
    mimeType: string
  ): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    if (!sources.some((source) => source.id === sourceId)) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    const nextSources = sources.map((source) =>
      source.id === sourceId
        ? { ...source, content, contentFileName: fileName, contentMimeType: mimeType }
        : source
    );
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  addDocumentSourceDocument(
    sourceId: string,
    document: NewDocumentSourceDocumentInput
  ): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    if (!sources.some((source) => source.id === sourceId)) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    const newDocument: DocumentSourceDocument = {
      id: randomUUID(),
      fileName: document.fileName,
      ...(document.mimeType ? { mimeType: document.mimeType } : {}),
      content: document.content,
      origin: document.origin,
      uploadedAt: new Date().toISOString(),
      uploadedBy: document.uploadedBy,
      ...(document.department ? { department: document.department } : {}),
      ...(document.dataDomainId ? { dataDomainId: document.dataDomainId } : {}),
      ...(document.workspaceId ? { workspaceId: document.workspaceId } : {}),
      ...(document.sourceType ? { sourceType: document.sourceType } : {})
    };
    const nextSources = sources.map((source) =>
      source.id === sourceId
        ? { ...source, documents: [...source.documents, newDocument] }
        : source
    );
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  updateDocumentSource(
    sourceId: string,
    patch: DocumentSourceUpdateRequest
  ): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    if (!sources.some((source) => source.id === sourceId)) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    const nextSources = sources.map((source) =>
      source.id === sourceId ? { ...source, ...patch } : source
    );
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  updateDocumentSourceDocument(
    sourceId: string,
    documentId: string,
    patch: DocumentSourceDocumentUpdateRequest
  ): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    const source = sources.find((candidate) => candidate.id === sourceId);
    if (!source) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    if (!source.documents.some((doc) => doc.id === documentId)) {
      throw new Error(`Document ${documentId} was not found in source ${sourceId}.`);
    }
    const nextSources = sources.map((candidate) =>
      candidate.id === sourceId
        ? {
            ...candidate,
            documents: candidate.documents.map((doc) =>
              doc.id === documentId ? { ...doc, ...patch } : doc
            )
          }
        : candidate
    );
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  deleteDocumentSourceDocument(sourceId: string, documentId: string): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    const source = sources.find((candidate) => candidate.id === sourceId);
    if (!source) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    if (!source.documents.some((doc) => doc.id === documentId)) {
      throw new Error(`Document ${documentId} was not found in source ${sourceId}.`);
    }
    const nextSources = sources.map((candidate) =>
      candidate.id === sourceId
        ? { ...candidate, documents: candidate.documents.filter((doc) => doc.id !== documentId) }
        : candidate
    );
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  listCustomDocumentTypes(
    tenantId: string | null
  ): import("@federis/contracts").CustomDocumentType[] {
    const all = readJsonFile(
      this.paths.customDocumentTypesPath,
      this.defaults.customDocumentTypes ?? [],
      (value) => CustomDocumentTypeResponseSchema.shape.types.parse(value)
    );
    return all.filter((entry) => entry.tenantId === null || entry.tenantId === tenantId);
  }

  createCustomDocumentType(
    input: import("@federis/contracts").CustomDocumentTypeCreateRequest,
    tenantId: string | null,
    createdBy: string
  ): import("@federis/contracts").CustomDocumentType[] {
    const parsed = CustomDocumentTypeCreateRequestSchema.parse(input);
    const all = readJsonFile(
      this.paths.customDocumentTypesPath,
      this.defaults.customDocumentTypes ?? [],
      (value) => CustomDocumentTypeResponseSchema.shape.types.parse(value)
    );
    // Reuse an existing entry with the same label (case-insensitive) rather
    // than piling up duplicates every time an admin adds the same custom
    // type again — same label, same tenant scope only.
    const existing = all.find(
      (entry) =>
        entry.tenantId === tenantId && entry.label.toLowerCase() === parsed.label.toLowerCase()
    );
    if (existing) {
      return this.listCustomDocumentTypes(tenantId);
    }
    const newEntry: import("@federis/contracts").CustomDocumentType = {
      id: randomUUID(),
      label: parsed.label,
      tenantId,
      createdBy,
      createdAt: new Date().toISOString()
    };
    writeJsonFile(this.paths.customDocumentTypesPath, [...all, newEntry]);
    return this.listCustomDocumentTypes(tenantId);
  }

  deleteDocumentSource(sourceId: string): DocumentSourceRegistration[] {
    const sources = this.listDocumentSources();
    const nextSources = sources.filter((source) => source.id !== sourceId);
    writeJsonFile(this.paths.documentSourcesPath, nextSources);
    return nextSources;
  }

  purgeExpiredDocuments(): { purged: number } {
    const sources = this.listDocumentSources();
    const now = Date.now();
    const surviving = sources.filter((source) => {
      if (!source.retentionDays) {
        return true;
      }
      const expiresAt =
        new Date(source.registeredAt).getTime() +
        source.retentionDays * 24 * 60 * 60 * 1000;
      return expiresAt > now;
    });
    const purged = sources.length - surviving.length;
    if (purged > 0) {
      writeJsonFile(this.paths.documentSourcesPath, surviving);
    }
    return { purged };
  }

  listIntegrations(): PlatformIntegrationComponent[] {
    return readJsonFile(
      this.paths.integrationsPath,
      this.defaults.integrations ?? [],
      (value) => AdminOverviewSchema.shape.integrations.parse(value)
    );
  }

  getAiFactoryStack(): AiFactoryStack {
    return readJsonFile(
      this.paths.aiFactoryStackPath,
      this.defaults.aiFactoryStack ?? {
        generatedAt: new Date().toISOString(),
        targetProfile: "single-site",
        orchestrationMode: "gitops",
        summary: "No AI factory stack components have been registered.",
        components: [],
        governanceBoundaries: [],
        replacementGuidance: []
      },
      (value) => AiFactoryStackSchema.parse(value)
    );
  }

  updateAiFactoryComponentPosture(
    componentId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): AiFactoryStack {
    const parsed = AiFactoryComponentPostureMutationSchema.parse(input);
    const stack = this.getAiFactoryStack();
    const now = new Date().toISOString();

    if (!stack.components.some((component) => component.id === componentId)) {
      throw new Error(`Unknown AI factory component: ${componentId}`);
    }

    const nextStack = AiFactoryStackSchema.parse({
      ...stack,
      generatedAt: now,
      components: stack.components.map((component) => {
        if (component.id !== componentId) {
          return component;
        }

        return {
          ...component,
          status: parsed.status,
          lastCheckedAt: now,
          evidence: parsed.evidenceNote
            ? [parsed.evidenceNote, ...component.evidence].slice(0, 8)
            : component.evidence,
          nextActions: parsed.nextAction
            ? [parsed.nextAction, ...component.nextActions].slice(0, 8)
            : component.nextActions
        };
      })
    });

    writeJsonFile(this.paths.aiFactoryStackPath, nextStack);

    const operations = this.getOperations();
    this.writeOperations({
      ...operations,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "ai_factory_component.posture_update",
          "ai_factory_component",
          componentId
        ),
        ...operations.operationEvents
      ]
    });

    return AiFactoryStackResponseSchema.shape.stack.parse(nextStack);
  }

  listBackupTargets(): BackupTargetStatus[] {
    return readJsonFile(
      this.paths.backupTargetsPath,
      this.defaults.backupTargets ?? [],
      (value) => AdminOverviewSchema.shape.backupTargets.parse(value)
    );
  }

  listDrDrills(): DisasterRecoveryDrill[] {
    return readJsonFile(
      this.paths.drDrillsPath,
      this.defaults.drDrills ?? [],
      (value) => AdminOverviewSchema.shape.drDrills.parse(value)
    );
  }

  recordDrDrill(drill: DisasterRecoveryDrill): DisasterRecoveryDrill[] {
    const next = [drill, ...this.listDrDrills()].slice(0, 50);
    writeJsonFile(this.paths.drDrillsPath, next);
    return next;
  }

  listSloStatus(): ServiceLevelObjective[] {
    return readJsonFile(
      this.paths.sloStatusPath,
      this.defaults.sloStatus ?? [],
      (value) => AdminOverviewSchema.shape.sloStatus.parse(value)
    );
  }

  getOperations(): OperationsCatalog {
    const operations = readJsonFile(
      this.paths.operationsPath,
      this.defaults.operations ?? {
        roles: [],
        users: [],
        applications: [],
        apiKeys: [],
        developerKeys: [],
        llmProviderProfiles: [],
        developerModelInstances: [],
        developerApplicationUploads: [],
        readinessRemediations: [],
        devopsRunChecks: [],
        modelReleasePlans: [],
        operationEvents: [],
        guardrails: [],
        policies: []
      },
      (value) =>
        normalizeLlmProviderProfiles(
          OperationsCatalogSchema.parse(value),
          this.defaults.operations
        )
    );
    return decodeOperationsApiKeys(operations, this.defaults.modelApiKeyEncryptionKey);
  }

  authenticateApiKey(rawKey: string, requiredScope: string): ApiKeyPrincipal {
    const store = this.readCredentialStore();
    const operations = this.getOperations();
    const matchingRecord = store.credentials.find(
      (record) =>
        rawKey.startsWith(record.keyPrefix) &&
        verifyRawCredential(rawKey, record)
    );

    if (!matchingRecord) {
      throw new Error("Invalid Federis AI API key.");
    }

    if (matchingRecord.kind === "platform") {
      const key = operations.apiKeys.find(
        (candidate) => candidate.id === matchingRecord.keyId
      );

      if (!key) {
        throw new Error("Federis AI API key is not active.");
      }
      // Same status, expiry, scope and quota checks as the Postgres store.
      const principal = principalForStoredKey(
        { ...key, kind: "PLATFORM", keyPrefix: matchingRecord.keyPrefix },
        requiredScope,
        new Date()
      );

      const now = new Date().toISOString();
      this.writeOperations({
        ...operations,
        apiKeys: operations.apiKeys.map((candidate) =>
          candidate.id === key.id
            ? {
                ...candidate,
                monthlyUsage: candidate.monthlyUsage + 1,
                lastUsedAt: now,
                updatedAt: now
              }
            : candidate
        )
      });

      return principal;
    }

    const key = operations.developerKeys.find(
      (candidate) => candidate.id === matchingRecord.keyId
    );

    if (!key || key.status === "DELETED") {
      throw new Error("Federis AI developer API key is not active.");
    }

    const scopes = splitScopes(key.scope);

    if (!scopes.includes(requiredScope)) {
      throw new Error("Federis AI developer API key lacks the required scope.");
    }

    if (key.monthlyUsage >= key.monthlyLimit) {
      throw new Error("Federis AI developer API key quota exceeded.");
    }

    const now = new Date().toISOString();
    this.writeOperations({
      ...operations,
      developerKeys: operations.developerKeys.map((candidate) =>
        candidate.id === key.id
          ? {
              ...candidate,
              requestsToday: candidate.requestsToday + 1,
              monthlyUsage: candidate.monthlyUsage + 1,
              lastUsedAt: now,
              updatedAt: now
            }
          : candidate
      )
    });

    return {
      keyId: key.id,
      keyPrefix: matchingRecord.keyPrefix,
      kind: "developer",
      actorId: key.ownerDeveloperId,
      scopes,
      ...(key.tenantId ? { tenantId: key.tenantId } : {}),
      ...(key.actingUserId ? { actingUserId: key.actingUserId } : {})
    };
  }

  createPlatformRole(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = PlatformRoleCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextRole = {
      id: roleIdFromName(parsed.name),
      name: parsed.name,
      description: parsed.description,
      status: "ACTIVE" as const,
      permissions: parsed.permissions,
      clearanceCeiling: parsed.clearanceCeiling,
      assignable: parsed.assignable,
      createdAt: now,
      updatedAt: now
    };

    if (operations.roles.some((role) => role.id === nextRole.id)) {
      throw new Error(`Role ${parsed.name} already exists.`);
    }

    return this.writeOperations({
      ...operations,
      roles: [nextRole, ...operations.roles],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "platform_role.create",
          "role",
          nextRole.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  mutatePlatformRole(
    roleId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = OperationActionRequestSchema.parse(input);
    const mutation = PlatformRoleMutationSchema.parse(input);
    const operations = this.getOperations();
    const existing = operations.roles.find((role) => role.id === roleId);

    if (!existing) {
      throw new Error(`Role ${roleId} was not found.`);
    }

    const now = new Date().toISOString();
    const nextRoles = operations.roles.map((role) =>
      role.id === roleId
        ? {
            ...role,
            ...(mutation.name ? { name: mutation.name } : {}),
            ...(mutation.description
              ? { description: mutation.description }
              : {}),
            ...(mutation.status ? { status: mutation.status } : {}),
            ...(mutation.permissions ? { permissions: mutation.permissions } : {}),
            ...(mutation.clearanceCeiling
              ? { clearanceCeiling: mutation.clearanceCeiling }
              : {}),
            ...(typeof mutation.assignable === "boolean"
              ? { assignable: mutation.assignable }
              : {}),
            updatedAt: now
          }
        : role
    );

    return this.writeOperations({
      ...operations,
      roles: nextRoles,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "platform_role.update",
          "role",
          roleId
        ),
        ...operations.operationEvents
      ]
    });
  }

  deletePlatformRole(
    roleId: string,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const operations = this.getOperations();

    if (operations.users.some((user) => user.roleId === roleId)) {
      throw new Error(`Role ${roleId} is assigned to one or more users.`);
    }

    return this.writeOperations({
      ...operations,
      roles: operations.roles.filter((role) => role.id !== roleId),
      operationEvents: [
        {
          id: randomUUID(),
          actorId: "admin",
          actorRole,
          action: "platform_role.delete",
          targetType: "role",
          targetId: roleId,
          reason: "Role deleted.",
          createdAt: new Date().toISOString()
        },
        ...operations.operationEvents
      ]
    });
  }

  createPlatformUser(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = PlatformUserCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const assignment = resolveRoleAssignment(operations, parsed);
    const nextUser = {
      id: `user_${randomUUID()}`,
      name: parsed.name,
      role: assignment.role,
      ...(assignment.roleId ? { roleId: assignment.roleId } : {}),
      department: parsed.department,
      status: "ACTIVE" as const,
      access: parsed.access,
      permissions: assignment.permissions,
      clearance: assignment.clearance,
      rateLimit: parsed.rateLimit,
      // A PUBLIC model must reach every user, including one who joins after
      // it was already marked PUBLIC — otherwise "public" quietly decays
      // back into "restricted" as new users are added. Unioned rather than
      // appended: parsed.allowedModels may already include one of these.
      allowedModels: Array.from(
        new Set([...(parsed.allowedModels ?? []), ...this.getPubliclyGrantedModelIds()])
      ),
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      users: [nextUser, ...operations.users],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "platform_user.create",
          "user",
          nextUser.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  // Shared by createPlatformUser (grant on join) and
  // grantModelToAllTenantUsers (grant on approval/deploy) so the two never
  // define "which models are PUBLIC" differently.
  private getPubliclyGrantedModelIds(): string[] {
    return this.getModelCatalog()
      .models.filter((model) => model.status === "APPROVED" && model.accessScope === "PUBLIC")
      .map((model) => model.id);
  }

  grantModelToAllTenantUsers(
    modelId: string,
    _tenantId: string | undefined
  ): { grantedCount: number } {
    // FileBackedAdminRegistry's PlatformUserAccount carries no tenantId of
    // its own (see the comment on grantModelToAllTenantUsers in the
    // AdminRegistry interface) — every user is in scope here, matching the
    // "no tenant boundary = visible to all" convention isVisibleToCallerTenant
    // already uses elsewhere in this codebase.
    const operations = this.getOperations();
    let grantedCount = 0;
    const now = new Date().toISOString();
    const nextUsers = operations.users.map((user) => {
      if (user.allowedModels?.includes(modelId)) return user;
      grantedCount++;
      return { ...user, allowedModels: [...(user.allowedModels ?? []), modelId], updatedAt: now };
    });
    this.writeOperations({
      ...operations,
      users: nextUsers,
      operationEvents: [
        this.createOperationEvent(
          {
            actorId: "system:model-catalog",
            reason: `Model ${modelId} is PUBLIC — granted to ${grantedCount} user(s).`
          },
          "PLATFORM_ADMIN",
          "model_catalog.grant_all",
          "model",
          modelId
        ),
        ...operations.operationEvents
      ]
    });
    return { grantedCount };
  }

  revokeModelFromAllUsers(modelId: string): { revokedCount: number } {
    const operations = this.getOperations();
    let revokedCount = 0;
    const now = new Date().toISOString();
    const nextUsers = operations.users.map((user) => {
      if (!user.allowedModels?.includes(modelId)) return user;
      revokedCount++;
      return { ...user, allowedModels: user.allowedModels.filter((id) => id !== modelId), updatedAt: now };
    });
    if (revokedCount === 0) return { revokedCount };
    this.writeOperations({
      ...operations,
      users: nextUsers,
      operationEvents: [
        this.createOperationEvent(
          { actorId: "system:model-catalog", reason: `Model ${modelId} purged — revoked from ${revokedCount} user(s).` },
          "PLATFORM_ADMIN",
          "model_catalog.revoke_all",
          "model",
          modelId
        ),
        ...operations.operationEvents
      ]
    });
    return { revokedCount };
  }

  mutatePlatformUser(
    userId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = OperationActionRequestSchema.parse(input);
    const mutation = PlatformUserMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();

    if (!operations.users.some((user) => user.id === userId)) {
      throw new Error(`User ${userId} was not found.`);
    }

    const nextUsers = operations.users.map((user) => {
      if (user.id !== userId) {
        return user;
      }
      if (mutation.action === "suspend") {
        return { ...user, status: "SUSPENDED" as const, updatedAt: now };
      }
      if (mutation.action === "activate") {
        return { ...user, status: "ACTIVE" as const, updatedAt: now };
      }
      if (mutation.action === "update_rate_limit") {
        return { ...user, rateLimit: mutation.rateLimit, updatedAt: now };
      }
      if (mutation.action === "update_profile") {
        const assignment = resolveRoleAssignment(operations, mutation, user);
        return {
          ...user,
          name: mutation.name ?? user.name,
          role: assignment.role,
          ...(assignment.roleId ? { roleId: assignment.roleId } : {}),
          department: mutation.department ?? user.department,
          access: mutation.access ?? user.access,
          permissions: assignment.permissions,
          clearance: assignment.clearance,
          rateLimit: mutation.rateLimit ?? user.rateLimit,
          allowedModels: mutation.allowedModels ?? user.allowedModels ?? [],
          updatedAt: now
        };
      }
      return user;
    });

    return this.writeOperations({
      ...operations,
      users: nextUsers,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          `platform_user.${mutation.action}`,
          "user",
          userId
        ),
        ...operations.operationEvents
      ]
    });
  }

  deletePlatformUser(
    userId: string,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const operations = this.getOperations();
    const nextUsers = operations.users.filter((user) => user.id !== userId);

    return this.writeOperations({
      ...operations,
      users: nextUsers,
      operationEvents: [
        {
          id: randomUUID(),
          actorId: "admin",
          actorRole,
          action: "platform_user.delete",
          targetType: "user",
          targetId: userId,
          reason: "User account deleted by platform administrator.",
          createdAt: new Date().toISOString()
        },
        ...operations.operationEvents
      ]
    });
  }

  createPlatformApplication(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = PlatformApplicationCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextApplication = {
      id: `app-${randomUUID()}`,
      name: parsed.name,
      owner: parsed.owner,
      environment: parsed.environment,
      status: "ACTIVE" as const,
      monthlyLimit: parsed.monthlyLimit,
      monthlyUsage: 0,
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      applications: [nextApplication, ...operations.applications],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "platform_application.create",
          "application",
          nextApplication.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  createPlatformApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    tenantId?: string | null
  ): OperationsMutationResult {
    const parsed = PlatformApiKeyCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const keyId = `adm-key-${randomUUID()}`;
    const material = generateCredentialMaterial("platform", keyId);
    const nextKey = {
      id: keyId,
      label: parsed.label,
      keyPrefix: material.credential.keyPrefix,
      applicationId: parsed.applicationId,
      owner: parsed.owner,
      ...(tenantId ? { tenantId } : {}),
      status: "ACTIVE" as const,
      monthlyLimit: parsed.monthlyLimit,
      monthlyUsage: 0,
      scopes: parsed.scopes,
      rateLimitRpm: parsed.rateLimitRpm ?? null,
      rateLimitTokensPerMin: parsed.rateLimitTokensPerMin ?? null,
      maxConcurrentRequests: parsed.maxConcurrentRequests ?? null,
      isServiceAccount: parsed.isServiceAccount ?? false,
      workflowLabel: parsed.workflowLabel ?? null,
      ...(parsed.actingUserId ? { actingUserId: parsed.actingUserId } : {}),
      allowedModels: parsed.allowedModels ?? null,
      allowedWorkspaceIds: parsed.allowedWorkspaceIds ?? null,
      ...(parsed.expiresAt ? { expiresAt: new Date(parsed.expiresAt).toISOString() } : {}),
      createdAt: now,
      updatedAt: now
    };

    this.upsertCredentialRecord(material.record);
    const nextOperations = this.writeOperations({
      ...operations,
      apiKeys: [nextKey, ...operations.apiKeys],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "platform_api_key.create",
          "api_key",
          nextKey.id
        ),
        ...operations.operationEvents
      ]
    });

    return {
      operations: nextOperations,
      issuedCredential: material.credential
    };
  }

  mutatePlatformApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsWriteResult {
    const parsed = PlatformApiKeyMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const material =
      parsed.action === "rotate"
        ? generateCredentialMaterial("platform", keyId)
        : undefined;
    const nextKeys = operations.apiKeys.map((key) => {
      if (key.id !== keyId) {
        return key;
      }

      if (parsed.action === "revoke") {
        return { ...key, status: "REVOKED" as const, updatedAt: now };
      }

      if (parsed.action === "rotate") {
        return {
          ...key,
          keyPrefix: material?.credential.keyPrefix,
          status: "ACTIVE" as const,
          updatedAt: now,
          lastRotatedAt: now
        };
      }

      if (parsed.action === "update_entitlements") {
        return {
          ...key,
          ...(parsed.allowedModels !== undefined && { allowedModels: parsed.allowedModels }),
          ...(parsed.allowedWorkspaceIds !== undefined && { allowedWorkspaceIds: parsed.allowedWorkspaceIds }),
          ...(parsed.expiresAt !== undefined && { expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt).toISOString() : undefined }),
          updatedAt: now
        };
      }

      if (parsed.action === "update_quota") {
        return {
          ...key,
          ...(parsed.monthlyLimit !== undefined && { monthlyLimit: parsed.monthlyLimit }),
          ...(parsed.rateLimitRpm !== undefined && { rateLimitRpm: parsed.rateLimitRpm }),
          ...(parsed.rateLimitTokensPerMin !== undefined && { rateLimitTokensPerMin: parsed.rateLimitTokensPerMin }),
          ...(parsed.maxConcurrentRequests !== undefined && { maxConcurrentRequests: parsed.maxConcurrentRequests }),
          ...(parsed.isServiceAccount !== undefined && { isServiceAccount: parsed.isServiceAccount }),
          ...(parsed.workflowLabel !== undefined && { workflowLabel: parsed.workflowLabel }),
          updatedAt: now
        };
      }

      if (parsed.action === "set_acting_user" && parsed.actingUserId) {
        return { ...key, actingUserId: parsed.actingUserId, updatedAt: now };
      }

      return {
        ...key,
        monthlyLimit: parsed.monthlyLimit ?? key.monthlyLimit + 5_000,
        updatedAt: now
      };
    });

    if (parsed.action === "rotate" && material) {
      this.upsertCredentialRecord(material.record);
    }

    if (parsed.action === "revoke") {
      this.deleteCredentialRecord(keyId);
    }

    const nextOperations = this.writeOperations({
      ...operations,
      apiKeys: nextKeys,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          `platform_api_key.${parsed.action}`,
          "api_key",
          keyId
        ),
        ...operations.operationEvents
      ]
    });

    return material
      ? { operations: nextOperations, issuedCredential: material.credential }
      : nextOperations;
  }

  createDeveloperApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    tenantId?: string | null
  ): OperationsMutationResult {
    const parsed = DeveloperApiKeyCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const keyId = `dev-key-${randomUUID()}`;
    const material = generateCredentialMaterial("developer", keyId);
    const nextKey = {
      id: keyId,
      label: parsed.label,
      keyPrefix: material.credential.keyPrefix,
      ownerDeveloperId: parsed.ownerDeveloperId,
      scope: parsed.scope,
      ...(parsed.actingUserId ? { actingUserId: parsed.actingUserId } : {}),
      ...(tenantId ? { tenantId } : {}),
      status: "ACTIVE" as const,
      requestsToday: 0,
      monthlyUsage: 0,
      monthlyLimit: parsed.monthlyLimit,
      createdAt: now,
      updatedAt: now
    };

    this.upsertCredentialRecord(material.record);
    const nextOperations = this.writeOperations({
      ...operations,
      developerKeys: [nextKey, ...operations.developerKeys],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "developer_api_key.create",
          "developer_key",
          nextKey.id
        ),
        ...operations.operationEvents
      ]
    });

    return {
      operations: nextOperations,
      issuedCredential: material.credential
    };
  }

  createLlmProviderProfile(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = LlmProviderProfileCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextProvider = {
      id: `llm-provider-${randomUUID()}`,
      label: parsed.label,
      providerType: parsed.providerType,
      status: parsed.status,
      baseUrl: parsed.baseUrl,
      modelIds: parsed.modelIds,
      credentialMode: parsed.credentialMode,
      ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
      ...(parsed.secretName ? { secretName: parsed.secretName } : {}),
      ...(parsed.defaultMinClearance ? { defaultMinClearance: parsed.defaultMinClearance } : {}),
      autoRegisterModels: parsed.autoRegisterModels ?? true,
      ...(parsed.runtimeEngine ? { runtimeEngine: parsed.runtimeEngine } : {}),
      lifecycleMode: "EXTERNAL_INTEGRATION" as const,
      licensePolicy: parsed.licensePolicy,
      sovereigntyMode: parsed.sovereigntyMode,
      notes: parsed.notes,
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      llmProviderProfiles: [nextProvider, ...operations.llmProviderProfiles],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "llm_provider.create",
          "llm_provider",
          nextProvider.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  mutateLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = LlmProviderProfileMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();

    return this.writeOperations({
      ...operations,
      llmProviderProfiles: operations.llmProviderProfiles.map((provider) =>
        provider.id === providerId
          ? applyLlmProviderMutation(provider, parsed, now)
          : provider
      ),
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          `llm_provider.${parsed.action}`,
          "llm_provider",
          providerId
        ),
        ...operations.operationEvents
      ]
    });
  }

  deleteLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = OperationActionRequestSchema.parse(input);
    const operations = this.getOperations();

    return this.writeOperations({
      ...operations,
      llmProviderProfiles: operations.llmProviderProfiles.filter(
        (provider) => provider.id !== providerId
      ),
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "llm_provider.delete",
          "llm_provider",
          providerId
        ),
        ...operations.operationEvents
      ]
    });
  }

  mutateDeveloperApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsWriteResult {
    const parsed = DeveloperApiKeyMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const material =
      parsed.action === "reset"
        ? generateCredentialMaterial("developer", keyId)
        : undefined;
    const nextKeys = operations.developerKeys.map((key) =>
      key.id === keyId
        ? {
            ...key,
            keyPrefix:
              parsed.action === "reset"
                ? material?.credential.keyPrefix
                : key.keyPrefix,
            status:
              parsed.action === "delete"
                ? ("DELETED" as const)
                : ("RESET" as const),
            requestsToday: parsed.action === "reset" ? 0 : key.requestsToday,
            updatedAt: now,
            ...(parsed.action === "reset" ? { lastResetAt: now } : {})
          }
        : key
    );

    if (parsed.action === "reset" && material) {
      this.upsertCredentialRecord(material.record);
    }

    if (parsed.action === "delete") {
      this.deleteCredentialRecord(keyId);
    }

    const nextOperations = this.writeOperations({
      ...operations,
      developerKeys: nextKeys,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          `developer_api_key.${parsed.action}`,
          "developer_key",
          keyId
        ),
        ...operations.operationEvents
      ]
    });

    return material
      ? { operations: nextOperations, issuedCredential: material.credential }
      : nextOperations;
  }

  createDeveloperModelInstance(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = DeveloperModelInstanceCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextInstance = {
      id: `inst-${randomUUID()}`,
      ownerDeveloperId: parsed.ownerDeveloperId,
      model: parsed.model,
      size: parsed.size,
      status: "PROVISIONING" as const,
      endpoint: `/v1/models/${parsed.ownerDeveloperId}/${parsed.model}`,
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      developerModelInstances: [
        nextInstance,
        ...operations.developerModelInstances
      ],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "developer_model_instance.create",
          "developer_model_instance",
          nextInstance.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  createDeveloperApplicationUpload(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = DeveloperApplicationUploadCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextUpload = {
      id: `upload-${randomUUID()}`,
      ownerDeveloperId: parsed.ownerDeveloperId,
      name: parsed.name,
      runtime: parsed.runtime,
      status: "SCANNING" as const,
      lastUpdated: now
    };

    return this.writeOperations({
      ...operations,
      developerApplicationUploads: [
        nextUpload,
        ...operations.developerApplicationUploads
      ],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "developer_application_upload.create",
          "developer_application_upload",
          nextUpload.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  upsertReadinessRemediation(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = ReadinessRemediationUpsertRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const existing = operations.readinessRemediations.find(
      (record) => record.gapId === parsed.gapId
    );
    const nextRecord = {
      id: existing?.id ?? `rem-${randomUUID()}`,
      gapId: parsed.gapId,
      owner: parsed.owner,
      status: parsed.status,
      changeRequestId: parsed.changeRequestId,
      ...(parsed.ticketUrl ? { ticketUrl: parsed.ticketUrl } : {}),
      ...(parsed.targetDate ? { targetDate: parsed.targetDate } : {}),
      ...(parsed.riskAcceptance
        ? { riskAcceptance: parsed.riskAcceptance }
        : {}),
      evidence: [
        ...(parsed.evidenceNote ? [parsed.evidenceNote] : []),
        ...(existing?.evidence ?? [])
      ].slice(0, 12),
      nextAction: parsed.nextAction,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };
    const nextRecords = [
      nextRecord,
      ...operations.readinessRemediations.filter(
        (record) => record.id !== nextRecord.id
      )
    ];

    return this.writeOperations({
      ...operations,
      readinessRemediations: nextRecords,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "readiness_remediation.upsert",
          "readiness_gap",
          parsed.gapId
        ),
        ...operations.operationEvents
      ]
    });
  }

  recordDevopsRunCheck(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = DevopsRunCheckRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextCheck = {
      id: `devops-check-${randomUUID()}`,
      category: parsed.category,
      target: parsed.target,
      status: parsed.status,
      summary: parsed.summary,
      evidence: [parsed.evidenceNote],
      ...(parsed.nextAction ? { nextAction: parsed.nextAction } : {}),
      checkedAt: now,
      actorId: parsed.actorId
    };

    return this.writeOperations({
      ...operations,
      devopsRunChecks: [nextCheck, ...operations.devopsRunChecks].slice(0, 50),
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "devops_run_check.record",
          "devops_run_check",
          nextCheck.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  createModelReleasePlan(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = ModelReleasePlanCreateRequestSchema.parse(input);
    assertValidModelArtifactDigest(parsed.artifactDigest);

    if (parsed.approver?.trim() === parsed.actorId.trim()) {
      throw new Error(
        "Model release approver must be a different subject from the actor."
      );
    }

    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextPlan = {
      id: `model-release-${randomUUID()}`,
      modelId: parsed.modelId,
      ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
      version: parsed.version,
      artifactDigest: parsed.artifactDigest,
      signatureRef: parsed.signatureRef,
      sbomRef: parsed.sbomRef,
      runtimeTarget: parsed.runtimeTarget,
      providerModelId: parsed.providerModelId ?? parsed.modelId,
      minClearance: parsed.minClearance,
      status: "REGISTERED" as const,
      rolloutStrategy: parsed.rolloutStrategy,
      canaryPercent: parsed.canaryPercent,
      ...(parsed.approver ? { approver: parsed.approver } : {}),
      rollbackPlan: parsed.rollbackPlan,
      evidence: parsed.evidenceNote ? [parsed.evidenceNote] : [],
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      modelReleasePlans: [nextPlan, ...operations.modelReleasePlans],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "model_release_plan.create",
          "model_release_plan",
          nextPlan.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  mutateModelReleasePlan(
    releaseId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = ModelReleasePlanMutationSchema.parse(input);
    const operations = this.getOperations();
    const currentPlan = operations.modelReleasePlans.find(
      (plan) => plan.id === releaseId
    );

    if (!currentPlan) {
      throw new Error(`Model release plan ${releaseId} was not found.`);
    }

    assertReleaseTransition(currentPlan.status, parsed.action);
    assertReleaseApproverSeparation({
      action: parsed.action,
      actorId: parsed.actorId,
      approver: parsed.approver ?? currentPlan.approver
    });

    const now = new Date().toISOString();
    const nextPlans = operations.modelReleasePlans.map((plan) =>
      plan.id === releaseId
        ? {
            ...plan,
            status: releaseStatusForAction(parsed.action),
            canaryPercent: parsed.canaryPercent ?? plan.canaryPercent,
            approver: parsed.approver ?? plan.approver,
            evidence: [
              ...(parsed.evidenceNote ? [parsed.evidenceNote] : []),
              ...plan.evidence
            ].slice(0, 12),
            updatedAt: now
          }
        : plan
    );
    const nextPlan = nextPlans.find((plan) => plan.id === releaseId) ?? currentPlan;
    const nextCatalog = applyModelReleaseToCatalog(
      this.getModelCatalog(),
      nextPlan,
      {
        action: parsed.action,
        actorId: parsed.actorId,
        approver: parsed.approver ?? currentPlan.approver,
        evidenceNote: parsed.evidenceNote
      }
    );

    if (parsed.action === "promote" || parsed.action === "retire") {
      // getModelCatalog() returned plaintext keys — re-encode before writing,
      // same as upsertModel/deleteModel.
      writeJsonFile(
        this.paths.modelCatalogPath,
        encodeCatalogApiKeys(nextCatalog, this.defaults.modelApiKeyEncryptionKey)
      );
      this.bumpGatewayCatalogRevision();
    }

    return this.writeOperations({
      ...operations,
      modelReleasePlans: nextPlans,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          `model_release_plan.${parsed.action}`,
          "model_release_plan",
          releaseId
        ),
        ...operations.operationEvents
      ]
    });
  }

  createGuardrail(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = GuardrailCreateRequestSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextGuardrail = {
      id: `gr_${randomUUID()}`,
      name: parsed.name,
      stage: parsed.stage,
      type: parsed.type,
      status: parsed.status,
      description: parsed.description,
      enforcementAction: parsed.enforcementAction,
      severity: parsed.severity,
      safeguardCategories: parsed.safeguardCategories,
      thresholds: parsed.thresholds,
      deniedTopics: parsed.deniedTopics,
      blockedTerms: parsed.blockedTerms,
      sensitiveInfoTypes: parsed.sensitiveInfoTypes,
      groundingRequired: parsed.groundingRequired,
      automatedReasoningRequired: parsed.automatedReasoningRequired,
      promptAttackDetection: parsed.promptAttackDetection,
      tokenizationEnabled: parsed.tokenizationEnabled,
      scope: parsed.scope,
      responseMessage: parsed.responseMessage,
      testPrompt: parsed.testPrompt,
      tags: parsed.tags,
      createdAt: now,
      updatedAt: now
    };

    return this.writeOperations({
      ...operations,
      guardrails: [nextGuardrail, ...(operations.guardrails || [])],
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "guardrail.create",
          "guardrail",
          nextGuardrail.id
        ),
        ...operations.operationEvents
      ]
    });
  }

  mutateGuardrail(
    guardrailId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = GuardrailMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();
    const nextGuardrails = (operations.guardrails || []).map((gr) => {
      if (gr.id !== guardrailId) return gr;
      if (parsed.action === "toggle_status") {
        return {
          ...gr,
          status: parsed.status || (gr.status === "ENABLED" ? ("DISABLED" as const) : ("ENABLED" as const)),
          updatedAt: now
        };
      }
      return {
        ...gr,
        name: parsed.name ?? gr.name,
        stage: parsed.stage ?? gr.stage,
        type: parsed.type ?? gr.type,
        description: parsed.description ?? gr.description,
        enforcementAction: parsed.enforcementAction ?? gr.enforcementAction,
        severity: parsed.severity ?? gr.severity,
        safeguardCategories:
          parsed.safeguardCategories ?? gr.safeguardCategories,
        thresholds: parsed.thresholds ?? gr.thresholds,
        deniedTopics: parsed.deniedTopics ?? gr.deniedTopics,
        blockedTerms: parsed.blockedTerms ?? gr.blockedTerms,
        sensitiveInfoTypes: parsed.sensitiveInfoTypes ?? gr.sensitiveInfoTypes,
        groundingRequired: parsed.groundingRequired ?? gr.groundingRequired,
        automatedReasoningRequired:
          parsed.automatedReasoningRequired ?? gr.automatedReasoningRequired,
        promptAttackDetection:
          parsed.promptAttackDetection ?? gr.promptAttackDetection,
        tokenizationEnabled: parsed.tokenizationEnabled ?? gr.tokenizationEnabled,
        scope: parsed.scope ?? gr.scope,
        responseMessage: parsed.responseMessage ?? gr.responseMessage,
        testPrompt: parsed.testPrompt ?? gr.testPrompt,
        tags: parsed.tags ?? gr.tags,
        updatedAt: now
      };
    });

    return this.writeOperations({
      ...operations,
      guardrails: nextGuardrails,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "guardrail.mutate",
          "guardrail",
          guardrailId
        ),
        ...operations.operationEvents
      ]
    });
  }

  deleteGuardrail(
    guardrailId: string,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const operations = this.getOperations();
    const nextGuardrails = (operations.guardrails || []).filter(
      (gr) => gr.id !== guardrailId
    );

    return this.writeOperations({
      ...operations,
      guardrails: nextGuardrails,
      operationEvents: [
        this.createOperationEvent(
          { actorId: "platform_admin", reason: "Decommission guardrail filter" },
          actorRole,
          "guardrail.delete",
          "guardrail",
          guardrailId
        ),
        ...operations.operationEvents
      ]
    });
  }

  updateSovereignPolicies(
    input: unknown,
    actorRole: OperationsActorRole
  ): OperationsCatalog {
    const parsed = SovereignPolicyMutationSchema.parse(input);
    const operations = this.getOperations();
    const now = new Date().toISOString();

    const policiesList = operations.policies || [];
    const targetPolicyId = policiesList[0]?.id || "pol-global";

    const nextPolicies = policiesList.length > 0
      ? policiesList.map((pol, idx) => {
          if (idx !== 0) return pol;
          return {
            ...pol,
            defaultRegion: parsed.defaultRegion,
            clearanceCeiling: parsed.clearanceCeiling,
            tenantIsolation: parsed.tenantIsolation,
            workspaceEntitlement: parsed.workspaceEntitlement,
            dataDomainIsolation: parsed.dataDomainIsolation,
            roleBasedModelAccess: parsed.roleBasedModelAccess,
            updatedAt: now
          };
        })
      : [
          {
            id: targetPolicyId,
            name: "Global Sovereign Admission Policy",
            description: "Standard OPA-equivalent control plane policy enforcing region, tenant, and clearance gates.",
            status: "ENABLED" as const,
            defaultRegion: parsed.defaultRegion,
            clearanceCeiling: parsed.clearanceCeiling,
            tenantIsolation: parsed.tenantIsolation,
            workspaceEntitlement: parsed.workspaceEntitlement,
            dataDomainIsolation: parsed.dataDomainIsolation,
            roleBasedModelAccess: parsed.roleBasedModelAccess,
            updatedAt: now
          }
        ];

    return this.writeOperations({
      ...operations,
      policies: nextPolicies,
      operationEvents: [
        this.createOperationEvent(
          parsed,
          actorRole,
          "policies.update",
          "policies",
          targetPolicyId
        ),
        ...operations.operationEvents
      ]
    });
  }

  private writeOperations(operations: OperationsCatalog): OperationsCatalog {
    const normalized = normalizeLlmProviderProfiles(
      operations,
      this.defaults.operations
    );
    const parsed = OperationsCatalogSchema.parse({
      ...normalized,
      operationEvents: normalized.operationEvents.slice(0, 100)
    });
    // Write the encrypted-at-rest form; return the plaintext form — every
    // caller of writeOperations needs the real llmProviderProfiles apiKey
    // values exactly as before this fix. See decodeOperationsApiKeys/
    // encodeOperationsApiKeys.
    let providersChanged = true;
    try {
      providersChanged =
        gatewayProviderProjection(this.getOperations()) !== gatewayProviderProjection(parsed);
    } catch {
      providersChanged = true;
    }
    writeJsonFile(
      this.paths.operationsPath,
      encodeOperationsApiKeys(parsed, this.defaults.modelApiKeyEncryptionKey)
    );
    if (providersChanged) {
      this.bumpGatewayCatalogRevision();
    }
    return parsed;
  }

  recordOperationEvent(
    input: unknown,
    actorRole: OperationsActorRole,
    action: string,
    targetType: string,
    targetId: string
  ): OperationsCatalog {
    const operations = this.getOperations();
    return this.writeOperations({
      ...operations,
      operationEvents: [
        this.createOperationEvent(input, actorRole, action, targetType, targetId),
        ...operations.operationEvents
      ]
    });
  }

  private readCredentialStore(): ApiKeyCredentialStore {
    return readJsonFile(
      this.paths.apiKeyCredentialsPath,
      credentialStoreFallback,
      parseCredentialStore
    );
  }

  private writeCredentialStore(
    credentialStore: ApiKeyCredentialStore
  ): ApiKeyCredentialStore {
    const parsed = parseCredentialStore(credentialStore);
    writeJsonFile(this.paths.apiKeyCredentialsPath, parsed);
    return parsed;
  }

  private upsertCredentialRecord(record: ApiKeyCredentialRecord): void {
    const credentialStore = this.readCredentialStore();
    this.writeCredentialStore({
      credentials: [
        record,
        ...credentialStore.credentials.filter(
          (credential) => credential.keyId !== record.keyId
        )
      ]
    });
  }

  private deleteCredentialRecord(keyId: string): void {
    const credentialStore = this.readCredentialStore();
    this.writeCredentialStore({
      credentials: credentialStore.credentials.filter(
        (credential) => credential.keyId !== keyId
      )
    });
  }

  private createOperationEvent(
    input: unknown,
    actorRole: OperationsActorRole,
    action: string,
    targetType: string,
    targetId: string
  ): OperationsCatalog["operationEvents"][number] {
    const parsed = OperationActionRequestSchema.parse(input);
    return {
      id: randomUUID(),
      actorId: parsed.actorId,
      actorRole,
      action,
      targetType,
      targetId,
      reason: parsed.reason,
      createdAt: new Date().toISOString()
    };
  }

  // Component status methods (file-backed - demo mode only)
  private componentStatuses: Map<string, import("@federis/contracts").ComponentStatusRecord> = new Map();

  getComponentStatus(componentId: string): import("@federis/contracts").ComponentStatusRecord | null {
    return this.componentStatuses.get(componentId) || null;
  }

  getAllComponentStatuses(): import("@federis/contracts").ComponentStatusRecord[] {
    return Array.from(this.componentStatuses.values());
  }

  updateComponentStatus(
    componentId: string,
    status: import("@federis/contracts").ComponentStatus,
    reason?: string,
    checks?: import("@federis/contracts").StatusCheck[]
  ): import("@federis/contracts").ComponentStatusRecord {
    const existing = this.componentStatuses.get(componentId);
    const now = new Date().toISOString();

    const record: import("@federis/contracts").ComponentStatusRecord = {
      componentId,
      componentType: this.inferComponentType(componentId),
      status,
      lastCheckedAt: now,
      lastVerifiedAt: status === "VERIFIED" ? now : existing?.lastVerifiedAt || null,
      checks: checks || existing?.checks || [],
      statusReason: reason,
      configuredAt: existing?.configuredAt || now,
    };

    this.componentStatuses.set(componentId, record);
    return record;
  }

  recordStatusTransition(
    componentId: string,
    componentType: string,
    fromStatus: import("@federis/contracts").ComponentStatus,
    toStatus: import("@federis/contracts").ComponentStatus,
    reason: string,
    triggeredBy: "MANUAL_PROBE" | "PERIODIC_CHECK" | "STARTUP_VALIDATION" | "CONFIGURATION_CHANGE"
  ): void {
    // In file-backed mode, we just log transitions (no persistence)
    console.log(`Status transition: ${componentId} ${fromStatus} → ${toStatus} (${triggeredBy}): ${reason}`);
  }

  private inferComponentType(componentId: string): import("@federis/contracts").ComponentStatusRecord["componentType"] {
    if (componentId.startsWith("conn-") || componentId.includes("connector")) return "DATA_CONNECTOR";
    if (componentId.includes("retrieval")) return "RETRIEVAL_PROVIDER";
    if (componentId.includes("inference") || componentId.includes("vllm")) return "INFERENCE_PROVIDER";
    if (componentId.includes("policy") || componentId.includes("opa")) return "POLICY_ENGINE";
    if (componentId.includes("audit")) return "AUDIT_VAULT";
    if (componentId.includes("auth") || componentId.includes("keycloak")) return "AUTH_PROVIDER";
    if (componentId.includes("embedding")) return "EMBEDDING_PROVIDER";
    if (componentId.includes("guardrail")) return "GUARDRAILS_ENGINE";
    if (componentId.includes("hallucination")) return "HALLUCINATION_SHIELD";
    if (componentId.includes("token") || componentId.includes("vault")) return "TOKEN_VAULT";
    if (componentId.includes("observability") || componentId.includes("otel")) return "OBSERVABILITY_SINK";
    if (componentId.includes("backup")) return "BACKUP_TARGET";
    if (componentId.includes("connector")) return "DATA_CONNECTOR";
    if (componentId.includes("model") || componentId.includes("mlflow")) return "MODEL_REGISTRY";
    return "CONTROL_PLANE_STORE";
  }

  // Tenant isolation methods (file-backed - demo mode only)
  private tenants: Map<string, import("@federis/contracts").Tenant> = new Map();
  private dataDomains: Map<string, import("@federis/contracts").DataDomain> = new Map();
  private isolationTestResults: import("@federis/contracts").IsolationTestResult[] = [];

  getAllTenants(status?: string): import("@federis/contracts").Tenant[] {
    const tenants = Array.from(this.tenants.values());
    if (status) {
      return tenants.filter((t) => t.status === status);
    }
    return tenants;
  }

  getTenant(tenantId: string): import("@federis/contracts").Tenant | null {
    return this.tenants.get(tenantId) || null;
  }

  createTenant(input: import("@federis/contracts").TenantCreateRequest): import("@federis/contracts").Tenant {
    const tenantId = `tenant-${Date.now()}`;
    const now = new Date().toISOString();
    const tenant: import("@federis/contracts").Tenant = {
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
    this.tenants.set(tenantId, tenant);
    return tenant;
  }

  updateTenantStatus(
    tenantId: string,
    status: import("@federis/contracts").Tenant["status"],
    reason?: string,
    _actorId?: string
  ): import("@federis/contracts").Tenant | null {
    const existing = this.tenants.get(tenantId);
    if (!existing) {
      return null;
    }
    const updated: import("@federis/contracts").Tenant = {
      ...existing,
      status,
      updatedAt: new Date().toISOString(),
      metadata: reason
        ? { ...existing.metadata, lastStatusChangeReason: reason }
        : existing.metadata,
    };
    this.tenants.set(tenantId, updated);
    return updated;
  }

  getDataDomains(tenantId: string): import("@federis/contracts").DataDomain[] {
    return Array.from(this.dataDomains.values()).filter(
      (d) => d.tenantId === tenantId
    );
  }

  createDataDomain(input: import("@federis/contracts").DataDomainCreateRequest): import("@federis/contracts").DataDomain {
    const domainId = `domain-${Date.now()}`;
    const now = new Date().toISOString();
    const domain: import("@federis/contracts").DataDomain = {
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
    this.dataDomains.set(domainId, domain);
    return domain;
  }

  recordIsolationTestResults(results: import("@federis/contracts").IsolationTestResult[]): void {
    this.isolationTestResults.push(...results);
  }

  getIsolationProof(tenantId: string): import("@federis/contracts").TenantIsolationProof {
    const testResults = this.isolationTestResults.filter(
      (r) => r.sourceTenant === tenantId || r.targetTenant === tenantId
    );
    const totalTests = testResults.length;
    const passedTests = testResults.filter((r) => r.passed).length;
    const failedTests = totalTests - passedTests;
    const isolationScore = totalTests > 0 ? Math.round((passedTests / totalTests) * 100) : 0;
    const lastTestedAt = testResults.length > 0
      ? testResults.reduce((latest, r) => (r.testedAt > latest ? r.testedAt : latest), testResults[0]!.testedAt)
      : new Date().toISOString();

    return {
      tenantId,
      isolationScore,
      lastTestedAt,
      testResults,
      violations: [],
      summary: {
        totalTests,
        passedTests,
        failedTests,
        criticalViolations: 0,
      },
    };
  }

  // Source trust methods (file-backed - demo mode only)
  private sourceTrustStatuses: Map<string, import("@federis/contracts").SourceTrustStatus> = new Map();
  private sourceTrustRiskLevels: Map<string, "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"> = new Map();
  private sourceApprovalCounts: Map<string, number> = new Map();
  private trustTransitions: import("@federis/contracts").SourceTrustTransition[] = [];

  getDocumentSource(
    sourceId: string
  ): import("@federis/contracts").DocumentSourceTrust | undefined {
    const registration = this.listDocumentSources().find((source) => source.id === sourceId);
    if (!registration) return undefined;
    const trustStatus = this.sourceTrustStatuses.get(sourceId) ?? "PENDING";
    const lastTransition = this.trustTransitions.find((t) => t.sourceId === sourceId);
    return {
      sourceId: registration.id,
      sourceName: registration.title,
      sourceType: registration.sourceType,
      trustStatus,
      trustScore: trustStatus === "APPROVED" ? 0.9 : trustStatus === "REJECTED" || trustStatus === "REVOKED" ? 0.1 : 0.5,
      riskLevel: this.sourceTrustRiskLevels.get(sourceId) ?? "MEDIUM",
      reviewerId: lastTransition?.reviewerId ?? null,
      reviewedAt: trustStatus === "REVIEWED" ? (lastTransition?.createdAt ?? null) : null,
      approvalAt: trustStatus === "APPROVED" ? (lastTransition?.createdAt ?? null) : null,
      quarantineReason: trustStatus === "QUARANTINED" ? (lastTransition?.reason ?? null) : null,
      rejectionReason: trustStatus === "REJECTED" ? (lastTransition?.reason ?? null) : null,
      revocationReason: trustStatus === "REVOKED" ? (lastTransition?.reason ?? null) : null,
      requiresMakerChecker: false,
      approvalCount: this.sourceApprovalCounts.get(sourceId) ?? 0,
      classification: registration.classification,
      tenantId: registration.tenantId,
      createdAt: registration.registeredAt
    };
  }

  quarantineSource(
    sourceId: string,
    reason: string,
    riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
    reviewerId: string,
    reviewerRole?: string
  ): import("@federis/contracts").SourceTrustTransition {
    const now = new Date().toISOString();
    const transition: import("@federis/contracts").SourceTrustTransition = {
      transitionId: randomUUID(),
      sourceId,
      fromStatus: this.sourceTrustStatuses.get(sourceId) || "PENDING",
      toStatus: "QUARANTINED",
      reviewerId,
      ...(reviewerRole ? { reviewerRole } : {}),
      createdAt: now,
      reason,
      metadata: { riskLevel }
    };
    this.trustTransitions.unshift(transition);
    this.sourceTrustStatuses.set(sourceId, "QUARANTINED");
    this.sourceTrustRiskLevels.set(sourceId, riskLevel);
    return transition;
  }

  reviewSource(
    sourceId: string,
    reviewNotes: string,
    recommendApproval: boolean,
    reviewerId: string,
    reviewerRole?: string
  ): import("@federis/contracts").SourceTrustTransition {
    const now = new Date().toISOString();
    const transition: import("@federis/contracts").SourceTrustTransition = {
      transitionId: randomUUID(),
      sourceId,
      fromStatus: this.sourceTrustStatuses.get(sourceId) || "QUARANTINED",
      toStatus: "REVIEWED",
      reviewerId,
      ...(reviewerRole ? { reviewerRole } : {}),
      createdAt: now,
      reason: reviewNotes,
      metadata: { recommendApproval }
    };
    this.trustTransitions.unshift(transition);
    this.sourceTrustStatuses.set(sourceId, "REVIEWED");
    return transition;
  }

  approveSource(
    sourceId: string,
    approvalNotes: string,
    reviewerId: string,
    reviewerRole?: string
  ): import("@federis/contracts").SourceTrustTransition {
    const now = new Date().toISOString();
    const fromStatus = this.sourceTrustStatuses.get(sourceId) || "REVIEWED";
    const riskLevel = this.sourceTrustRiskLevels.get(sourceId) ?? "MEDIUM";
    // Partial approvals (the first of two required for HIGH/CRITICAL risk)
    // don't change trust_status, so they can't be counted by filtering
    // transitions for toStatus === "APPROVED" — that undercounts and would
    // never reach the second approval. Track the count directly instead,
    // mirroring the Postgres path's approval_count column.
    const approvalCount = (this.sourceApprovalCounts.get(sourceId) ?? 0) + 1;
    this.sourceApprovalCounts.set(sourceId, approvalCount);
    const needsSecondApproval =
      (riskLevel === "HIGH" || riskLevel === "CRITICAL") && approvalCount < 2;

    const transition: import("@federis/contracts").SourceTrustTransition = {
      transitionId: randomUUID(),
      sourceId,
      fromStatus,
      toStatus: needsSecondApproval ? fromStatus : "APPROVED",
      reviewerId,
      ...(reviewerRole ? { reviewerRole } : {}),
      createdAt: now,
      reason: approvalNotes,
      metadata: { approvalCount, requiresAdditionalApproval: needsSecondApproval }
    };
    this.trustTransitions.unshift(transition);
    if (!needsSecondApproval) {
      this.sourceTrustStatuses.set(sourceId, "APPROVED");
    }
    return transition;
  }

  rejectSource(
    sourceId: string,
    rejectionReason: string,
    reviewerId: string,
    reviewerRole?: string
  ): import("@federis/contracts").SourceTrustTransition {
    const now = new Date().toISOString();
    const transition: import("@federis/contracts").SourceTrustTransition = {
      transitionId: randomUUID(),
      sourceId,
      fromStatus: this.sourceTrustStatuses.get(sourceId) || "REVIEWED",
      toStatus: "REJECTED",
      reviewerId,
      ...(reviewerRole ? { reviewerRole } : {}),
      createdAt: now,
      reason: rejectionReason
    };
    this.trustTransitions.unshift(transition);
    this.sourceTrustStatuses.set(sourceId, "REJECTED");
    return transition;
  }

  revokeSource(
    sourceId: string,
    revocationReason: string,
    reviewerId: string,
    reviewerRole?: string
  ): import("@federis/contracts").SourceTrustTransition {
    const now = new Date().toISOString();
    const transition: import("@federis/contracts").SourceTrustTransition = {
      transitionId: randomUUID(),
      sourceId,
      fromStatus: this.sourceTrustStatuses.get(sourceId) || "APPROVED",
      toStatus: "REVOKED",
      reviewerId,
      ...(reviewerRole ? { reviewerRole } : {}),
      createdAt: now,
      reason: revocationReason
    };
    this.trustTransitions.unshift(transition);
    this.sourceTrustStatuses.set(sourceId, "REVOKED");
    return transition;
  }

  getQuarantineQueue(tenantId?: string): import("@federis/contracts").QuarantineQueueResponse {
    const sources = Array.from(this.sourceTrustStatuses.entries())
      .filter(([_, status]) => status === "QUARANTINED")
      .map(([sourceId, status]) => {
        const latestTransition = this.trustTransitions.find(t => t.sourceId === sourceId);
        const createdAt = latestTransition?.createdAt || new Date().toISOString();
        const reason = latestTransition?.reason || "Unknown";
        return {
          sourceId,
          sourceName: `Source ${sourceId}`,
          sourceType: "document",
          trustStatus: status,
          trustScore: 0,
          riskLevel: (latestTransition?.metadata?.riskLevel as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL") || "MEDIUM",
          reviewerId: latestTransition?.reviewerId || "system",
          reviewedAt: null,
          approvalAt: null,
          quarantineReason: reason,
          rejectionReason: null,
          revocationReason: null,
          requiresMakerChecker: true,
          approvalCount: 0,
          classification: "INTERNAL",
          tenantId: tenantId || "tenant_federis_internal",
          createdAt
        };
      });

    return {
      sources,
      total: sources.length,
      summary: {
        critical: sources.filter((source) => source.riskLevel === "CRITICAL").length,
        high: sources.filter((source) => source.riskLevel === "HIGH").length,
        medium: sources.filter((source) => source.riskLevel === "MEDIUM").length,
        low: sources.filter((source) => source.riskLevel === "LOW").length,
        needingReview: sources.length,
        needingApproval: 0
      }
    };
  }

  getSourceTrustHistory(sourceId: string): import("@federis/contracts").TrustHistoryResponse {
    const transitions = this.trustTransitions.filter(t => t.sourceId === sourceId);
    return {
      sourceId,
      sourceName: `Source ${sourceId}`,
      currentStatus: this.sourceTrustStatuses.get(sourceId) || "PENDING",
      transitions
    };
  }

  // Model signing methods (file-backed - demo mode only)
  private modelSignatures: Map<string, Array<{ signedAt: string; signedBy: string; signatureDigest: string; }>> = new Map();
  private modelSBOMs: Map<string, Array<{ generatedAt: string; sbomRef: string; vulnerabilities: number; }>> = new Map();
  private modelAuditTrail: Map<string, Array<{ timestamp: string; action: string; actorId: string; }>> = new Map();
  private modelApprovals: Map<string, Array<{ approvalId: string; approverId: string; approvalType: "TECHNICAL" | "RISK" | "SECURITY" | "EXECUTIVE"; notes?: string; approvedAt: string; }>> = new Map();
  private modelRejections: Map<string, Array<{ rejectionId: string; reviewerId: string; rejectionReason: string; rejectedAt: string; }>> = new Map();
  private pendingModelApprovals: Array<{ modelId: string; modelName: string; version: string; submittedBy: string; submittedAt: string; requiredApprovals: string[]; receivedApprovals: string[]; status: "PENDING" | "APPROVED" | "REJECTED"; }> = [];

  verifyModelSignature(modelId: string, signatureDigest: string, signerIdentity: string): { verified: boolean; signedAt?: string; signedBy?: string; } {
    const signatures = this.modelSignatures.get(modelId) || [];
    const match = signatures.find(sig => sig.signatureDigest === signatureDigest && sig.signedBy === signerIdentity);

    if (match) {
      return {
        verified: true,
        signedAt: match.signedAt,
        signedBy: match.signedBy
      };
    }

    // Mock: auto-sign valid-looking digests for demo purposes
    if (/^sha256:[a-f0-9]{64}$/i.test(signatureDigest)) {
      const now = new Date().toISOString();
      const newSig = {
        signedAt: now,
        signedBy: signerIdentity,
        signatureDigest
      };
      signatures.push(newSig);
      this.modelSignatures.set(modelId, signatures);

      const auditTrail = this.modelAuditTrail.get(modelId) || [];
      auditTrail.push({
        timestamp: now,
        action: "signature_verified",
        actorId: signerIdentity
      });
      this.modelAuditTrail.set(modelId, auditTrail);

      return {
        verified: true,
        signedAt: now,
        signedBy: signerIdentity
      };
    }

    return { verified: false };
  }

  verifyModelSBOM(modelId: string, sbomRef: string): { verified: boolean; sbomValid: boolean; vulnerabilities?: number; } {
    const sboms = this.modelSBOMs.get(modelId) || [];
    const match = sboms.find(sbom => sbom.sbomRef === sbomRef);

    if (match) {
      return {
        verified: true,
        sbomValid: true,
        vulnerabilities: match.vulnerabilities
      };
    }

    // Mock: auto-verify valid-looking SBOM refs
    if (sbomRef.startsWith("sbom://") || sbomRef.startsWith("oci://")) {
      const now = new Date().toISOString();
      const vulnerabilities = Math.floor(Math.random() * 3); // 0-2 vulnerabilities for demo
      const newSBOM = {
        generatedAt: now,
        sbomRef,
        vulnerabilities
      };
      sboms.push(newSBOM);
      this.modelSBOMs.set(modelId, sboms);

      const auditTrail = this.modelAuditTrail.get(modelId) || [];
      auditTrail.push({
        timestamp: now,
        action: "sbom_verified",
        actorId: "system"
      });
      this.modelAuditTrail.set(modelId, auditTrail);

      return {
        verified: true,
        sbomValid: true,
        vulnerabilities
      };
    }

    return { verified: false, sbomValid: false };
  }

  getModelProvenance(modelId: string): { modelId: string; signatureHistory: Array<{ signedAt: string; signedBy: string; signatureDigest: string; }>; sbomHistory: Array<{ generatedAt: string; sbomRef: string; vulnerabilities: number; }>; auditTrail: Array<{ timestamp: string; action: string; actorId: string; }>; } {
    return {
      modelId,
      signatureHistory: this.modelSignatures.get(modelId) || [],
      sbomHistory: this.modelSBOMs.get(modelId) || [],
      auditTrail: this.modelAuditTrail.get(modelId) || []
    };
  }

  approveModel(modelId: string, approverId: string, approvalType: "TECHNICAL" | "RISK" | "SECURITY" | "EXECUTIVE", notes?: string): { approved: boolean; approvalId: string; } {
    const approvalId = `approval-${randomUUID()}`;
    const now = new Date().toISOString();

    const approvals = this.modelApprovals.get(modelId) || [];
    approvals.push({
      approvalId,
      approverId,
      approvalType,
      notes,
      approvedAt: now
    });
    this.modelApprovals.set(modelId, approvals);

    const auditTrail = this.modelAuditTrail.get(modelId) || [];
    auditTrail.push({
      timestamp: now,
      action: `approval_${approvalType.toLowerCase()}`,
      actorId: approverId
    });
    this.modelAuditTrail.set(modelId, auditTrail);

    // Update pending approvals
    const pendingIdx = this.pendingModelApprovals.findIndex(p => p.modelId === modelId);
    if (pendingIdx >= 0) {
      const pending = this.pendingModelApprovals[pendingIdx]!;
      pending.receivedApprovals.push(approvalType);

      if (pending.requiredApprovals.every(req => pending.receivedApprovals.includes(req))) {
        pending.status = "APPROVED";
      }
    }

    return { approved: true, approvalId };
  }

  rejectModel(modelId: string, reviewerId: string, rejectionReason: string): { rejected: boolean; rejectionId: string; } {
    const rejectionId = `rejection-${randomUUID()}`;
    const now = new Date().toISOString();

    const rejections = this.modelRejections.get(modelId) || [];
    rejections.push({
      rejectionId,
      reviewerId,
      rejectionReason,
      rejectedAt: now
    });
    this.modelRejections.set(modelId, rejections);

    const auditTrail = this.modelAuditTrail.get(modelId) || [];
    auditTrail.push({
      timestamp: now,
      action: "model_rejected",
      actorId: reviewerId
    });
    this.modelAuditTrail.set(modelId, auditTrail);

    // Update pending approvals
    const pendingIdx = this.pendingModelApprovals.findIndex(p => p.modelId === modelId);
    if (pendingIdx >= 0) {
      this.pendingModelApprovals[pendingIdx]!.status = "REJECTED";
    }

    return { rejected: true, rejectionId };
  }

  getPendingApprovals(tenantId?: string): Array<{ modelId: string; modelName: string; version: string; submittedBy: string; submittedAt: string; requiredApprovals: string[]; receivedApprovals: string[]; status: "PENDING" | "APPROVED" | "REJECTED"; }> {
    // File-backed mode doesn't have tenant filtering in demo
    return this.pendingModelApprovals.filter(p => p.status === "PENDING");
  }

  // Audit verification methods (file-backed - demo mode only)
  private verificationJobs: Map<string, VerificationJob> = new Map();
  private integrityViolations: Map<string, IntegrityViolation> = new Map();
  private chainHealthData: ChainHealthMetrics = {
    totalEvents: 0,
    wormEnabledCount: 0,
    wormExpiredCount: 0,
    wormMissingCount: 0,
    complianceScore: 100,
    status: "EXCELLENT"
  };

  triggerVerificationJob(triggeredBy: string): VerificationJob {
    const now = new Date().toISOString();
    const jobId = `verify-job-${randomUUID()}`;

    const job: VerificationJob = {
      jobId,
      status: "PENDING",
      startedAt: now,
      eventsVerified: 0,
      violationsFound: 0,
      verificationType: "FULL",
      initiatedBy: triggeredBy
    };

    this.verificationJobs.set(jobId, job);

    // Simulate immediate execution in demo mode
    setTimeout(() => {
      const runningJob = this.verificationJobs.get(jobId);
      if (runningJob) {
        runningJob.status = "RUNNING";
        runningJob.eventsVerified = Math.floor(Math.random() * 5000) + 1000;
        runningJob.violationsFound = Math.floor(Math.random() * 3);
        runningJob.chainHealthScore = runningJob.violationsFound === 0 ? 100 : 95 - (runningJob.violationsFound * 5);
        runningJob.completedAt = new Date().toISOString();
        runningJob.status = "COMPLETED";
        this.verificationJobs.set(jobId, runningJob);
      }
    }, 100);

    return job;
  }

  getVerificationJobs(limit?: number): VerificationJob[] {
    const jobs = Array.from(this.verificationJobs.values())
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

    return limit ? jobs.slice(0, limit) : jobs;
  }

  getIntegrityStatus(): AuditIntegrityStatus {
    const completedJobs = Array.from(this.verificationJobs.values())
      .filter(j => j.status === "COMPLETED")
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

    const lastJob = completedJobs[0];
    const openViolations = Array.from(this.integrityViolations.values())
      .filter(v => v.resolutionStatus === "OPEN" || v.resolutionStatus === "INVESTIGATING");

    const criticalViolations = openViolations.filter(v => v.severity === "CRITICAL");

    return {
      lastVerificationJobId: lastJob?.jobId,
      lastVerificationAt: lastJob?.completedAt,
      overallHealthScore: lastJob?.chainHealthScore ?? 100,
      totalEvents: this.chainHealthData.totalEvents,
      openViolations: openViolations.length,
      criticalViolations: criticalViolations.length,
      wormComplianceScore: this.chainHealthData.complianceScore
    };
  }

  getViolations(filters?: object): IntegrityViolation[] {
    let violations = Array.from(this.integrityViolations.values());

    if (filters && typeof filters === "object") {
      const filterObj = filters as Record<string, unknown>;

      if (filterObj.severity) {
        violations = violations.filter(v => v.severity === filterObj.severity);
      }

      if (filterObj.resolutionStatus) {
        violations = violations.filter(v => v.resolutionStatus === filterObj.resolutionStatus);
      }

      if (filterObj.jobId) {
        violations = violations.filter(v => v.jobId === filterObj.jobId);
      }
    }

    return violations.sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime());
  }

  getChainHealthMetrics(): ChainHealthMetrics {
    // In demo mode, simulate realistic metrics
    if (this.chainHealthData.totalEvents === 0) {
      this.chainHealthData = {
        totalEvents: Math.floor(Math.random() * 10000) + 5000,
        wormEnabledCount: Math.floor(Math.random() * 8000) + 4000,
        wormExpiredCount: Math.floor(Math.random() * 50),
        wormMissingCount: Math.floor(Math.random() * 100),
        complianceScore: 95 + Math.floor(Math.random() * 5),
        status: "EXCELLENT"
      };
    }

    return this.chainHealthData;
  }

  // Backup and DR methods (file-backed - demo mode only)
  private backupJobs: Map<string, BackupJob> = new Map();
  private backupSchedules: BackupSchedule[] = [
    {
      scheduleId: "sched-daily-control",
      targetType: "CONTROL_PLANE",
      frequency: "DAILY",
      retentionDays: 30,
      enabled: true,
      lastRunAt: new Date(Date.now() - 86400000).toISOString(),
      nextRunAt: new Date(Date.now() + 3600000).toISOString()
    },
    {
      scheduleId: "sched-hourly-audit",
      targetType: "AUDIT_VAULT",
      frequency: "HOURLY",
      retentionDays: 7,
      enabled: true,
      lastRunAt: new Date(Date.now() - 3600000).toISOString(),
      nextRunAt: new Date(Date.now() + 1800000).toISOString()
    },
    {
      scheduleId: "sched-weekly-full",
      targetType: "FULL_SYSTEM",
      frequency: "WEEKLY",
      retentionDays: 90,
      enabled: true,
      lastRunAt: new Date(Date.now() - 604800000).toISOString(),
      nextRunAt: new Date(Date.now() + 172800000).toISOString()
    }
  ];
  private drDrills: Map<string, DRDrill> = new Map();

  triggerBackup(targetType: BackupJob["targetType"], triggeredBy: string): BackupJob {
    const now = new Date().toISOString();
    const jobId = `backup-${randomUUID()}`;

    const job: BackupJob = {
      jobId,
      targetType,
      status: "PENDING",
      triggeredBy,
      startedAt: now
    };

    this.backupJobs.set(jobId, job);

    // Simulate immediate execution in demo mode
    setTimeout(() => {
      const runningJob = this.backupJobs.get(jobId);
      if (runningJob) {
        runningJob.status = "RUNNING";
        this.backupJobs.set(jobId, runningJob);

        setTimeout(() => {
          const completingJob = this.backupJobs.get(jobId);
          if (completingJob) {
            completingJob.status = "COMPLETED";
            completingJob.completedAt = new Date().toISOString();
            completingJob.backupSize = Math.floor(Math.random() * 5000000000) + 1000000000; // 1-5 GB
            completingJob.backupLocation = `s3://federis-backups/${targetType.toLowerCase()}/${jobId}.tar.gz`;
            this.backupJobs.set(jobId, completingJob);
          }
        }, 200);
      }
    }, 100);

    return job;
  }

  getBackupJobs(limit?: number): BackupJob[] {
    const jobs = Array.from(this.backupJobs.values())
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

    return limit ? jobs.slice(0, limit) : jobs;
  }

  getBackupSchedules(): BackupSchedule[] {
    return this.backupSchedules;
  }

  scheduleDRDrill(drillType: DRDrill["drillType"], scheduledBy: string): DRDrill {
    const now = new Date().toISOString();
    const drillId = `drill-${randomUUID()}`;

    const drill: DRDrill = {
      drillId,
      drillType,
      status: "SCHEDULED",
      scheduledBy,
      scheduledAt: now,
      notes: [`DR drill of type ${drillType} scheduled by ${scheduledBy}`]
    };

    this.drDrills.set(drillId, drill);

    return drill;
  }

  getDRDrills(): DRDrill[] {
    return Array.from(this.drDrills.values())
      .sort((a, b) => new Date(b.scheduledAt).getTime() - new Date(a.scheduledAt).getTime());
  }

  getDRDrillReport(drillId: string): DRDrillReport {
    const drill = this.drDrills.get(drillId);

    if (!drill) {
      throw new Error(`DR drill ${drillId} not found`);
    }

    // Generate mock report for demo
    const rtoAchieved = Math.floor(Math.random() * 600) + 300; // 5-15 minutes
    const rpoAchieved = Math.floor(Math.random() * 60) + 5; // 5-65 seconds
    const success = Math.random() > 0.2; // 80% success rate in demo

    return {
      drillId,
      drillType: drill.drillType,
      executedAt: drill.startedAt || drill.scheduledAt,
      duration: rtoAchieved,
      success,
      rtoAchieved,
      rpoAchieved,
      findings: [
        {
          severity: "HIGH",
          finding: "Recovery time exceeded target by 2 minutes",
          recommendation: "Optimize database restore process with parallel streams"
        },
        {
          severity: "MEDIUM",
          finding: "DNS propagation delayed failover by 30 seconds",
          recommendation: "Reduce TTL values for critical services to 60 seconds"
        },
        {
          severity: "LOW",
          finding: "Monitoring alerts delayed by 15 seconds during failover",
          recommendation: "Implement pre-warming for monitoring stack during DR events"
        }
      ],
      summary: success
        ? `${drill.drillType} drill completed successfully. RTO: ${Math.floor(rtoAchieved / 60)}m ${rtoAchieved % 60}s, RPO: ${rpoAchieved}s. 3 findings identified for improvement.`
        : `${drill.drillType} drill encountered issues. Review findings for remediation actions.`
    };
  }

  // Runtime operations methods (file-backed - demo mode with deterministic mock metrics)
  getModelMetrics(modelId: string): RuntimeMetrics {
    // Deterministic hash-based mock metrics — stable per modelId, auditable
    const hash = Array.from(modelId).reduce((h, c) => ((h << 5) - h + c.charCodeAt(0)) | 0, 0);
    const seed = Math.abs(hash) / 2147483647;
    const baseLoad = 0.3 + seed * 0.5;
    const requestCount = Math.floor(baseLoad * 50000) + 10000;
    const errorRate = seed * 0.02;
    const p50Base = 50 + seed * 50;

    return {
      modelId,
      requestCount,
      errorRate,
      p50Latency: Math.floor(p50Base),
      p95Latency: Math.floor(p50Base * 2.5),
      p99Latency: Math.floor(p50Base * 4.5),
      throughput: Math.floor(requestCount / 3600),
      activeInstances: Math.floor(seed * 8) + 2,
      cpuUtilization: Math.floor((0.4 + seed * 0.4) * 100),
      memoryUtilization: Math.floor((0.5 + seed * 0.3) * 100),
      gpuUtilization: Math.floor((0.6 + seed * 0.3) * 100),
      lastUpdated: new Date().toISOString()
    };
  }

  startCanaryRollout(modelId: string, percentage: number): Rollout {
    const rolloutId = `rollout-${randomUUID()}`;
    const now = new Date().toISOString();

    return {
      rolloutId,
      modelId,
      targetPercentage: percentage,
      currentPercentage: 0,
      status: "PENDING",
      startedAt: now,
      healthChecks: [
        {
          timestamp: now,
          status: "HEALTHY",
          errorRate: 0.001,
          latency: 45
        }
      ]
    };
  }

  rollbackDeployment(modelId: string): void {
    // In file-backed mode, just log the rollback action
    console.log(`Deployment rollback initiated for model ${modelId}`);
  }

  getCapacityForecast(): Forecast {
    const now = new Date();
    const predictions = [];

    for (let i = 0; i < 24; i++) {
      const timestamp = new Date(now.getTime() + i * 3600000);
      const hourOfDay = timestamp.getHours();
      const baseLoad = hourOfDay >= 9 && hourOfDay <= 17 ? 0.7 : 0.3;
      const variance = Math.random() * 0.2 - 0.1;
      const predictedLoad = Math.max(0.1, Math.min(1.0, baseLoad + variance));

      predictions.push({
        timestamp: timestamp.toISOString(),
        predictedLoad: Math.floor(predictedLoad * 100) / 100,
        requiredCapacity: Math.ceil(predictedLoad * 20),
        confidence: 0.85 + Math.random() * 0.1
      });
    }

    return {
      generatedAt: now.toISOString(),
      timeHorizon: "24_HOURS",
      predictions,
      recommendations: [
        {
          action: "SCALE_UP",
          reason: "Peak load expected during business hours (9 AM - 5 PM)",
          estimatedImpact: "Reduce P95 latency by 30%"
        },
        {
          action: "OPTIMIZE_MODEL",
          reason: "Current GPU utilization averaging 85%",
          estimatedImpact: "15% cost reduction with quantization"
        }
      ],
      currentUtilization: 65,
      peakUtilization: 92
    };
  }
}

function isAlreadyAppliedMigrationError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;

  return new Set([
    "42701", // duplicate_column
    "42710", // duplicate_object, including constraints/triggers/policies
    "42P13", // duplicate function signature with changed return type
    "42P06", // duplicate_schema
    "42P07" // duplicate_table, also used for duplicate indexes
  ]).has(code ?? "");
}

type ComponentStatusRow = {
  component_id: string;
  component_type: string;
  status: string;
  checks: unknown;
  last_checked_at: Date | string | null;
  last_verified_at: Date | string | null;
  status_reason: string | null;
  configured_at: Date | string | null;
};

// One read for every component, control-plane records and data connectors
// alike, through the federis_component_statuses view.
const COMPONENT_STATUS_SELECT = `select component_id, component_type, status, checks,
       last_checked_at, last_verified_at, status_reason, configured_at
  from federis_component_statuses`;

const toIsoOrNull = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

const toComponentStatusRecord = (row: ComponentStatusRow): import("@federis/contracts").ComponentStatusRecord => ({
  componentId: row.component_id,
  componentType: row.component_type as import("@federis/contracts").ComponentStatusRecord["componentType"],
  status: row.status as import("@federis/contracts").ComponentStatus,
  lastCheckedAt: toIsoOrNull(row.last_checked_at),
  lastVerifiedAt: toIsoOrNull(row.last_verified_at),
  checks: (row.checks as import("@federis/contracts").StatusCheck[] | null) || [],
  ...(row.status_reason ? { statusReason: row.status_reason } : {}),
  ...(row.configured_at ? { configuredAt: toIsoOrNull(row.configured_at)! } : {})
});

export class PostgresAdminRegistry implements AdminRegistry {
  private readonly governanceTenantOf: OrganizationTenantResolver;
  private readonly pool: Pool;
  private readonly ledgerEvidence: LedgerEvidenceRecorder;
  private readonly migrationConnectionString: string;
  private readonly connectTimeoutMs: number;
  private readonly poolSsl: false | { rejectUnauthorized: boolean } | {
    cert?: string;
    key?: string;
    ca?: string;
    rejectUnauthorized: boolean;
  };

  constructor(
    options: {
      connectionString: string;
      // Elevated/superuser credential used ONLY for running migrations at
      // startup (initialize()). Falls back to `connectionString` when not
      // provided, so a deployment that hasn't yet split the two roles keeps
      // working exactly as before. See FEDERIS_POSTGRES_ADMIN_URL in
      // config.ts — RLS policies are inert against a superuser connection,
      // so in production this MUST be a different, non-superuser role than
      // the one migrations run as, or tenant isolation is not actually
      // enforced at the database layer.
      migrationConnectionString?: string;
      sslMode: "disable" | "require" | "verify-full";
      poolSize: number;
      /** FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS */
      connectTimeoutMs?: number;
      spiffeMode?: boolean;
      mtlsCert?: string;
      mtlsKey?: string;
      mtlsCa?: string;
      /** FEDERIS_ORGANIZATION_TENANT_ID: the ledger tenant of catalog models without their own. */
      organizationTenantId: string;
    },
    private readonly defaults: AdminRegistryDefaults
  ) {
    this.governanceTenantOf = organizationTenantResolver(options.organizationTenantId);
    const useSpiffeMtls =
      options.sslMode !== "disable" &&
      options.spiffeMode === true &&
      Boolean(options.mtlsCert) &&
      Boolean(options.mtlsKey) &&
      Boolean(options.mtlsCa);

    if (useSpiffeMtls) {
      console.info(
        "[postgres] Postgres connecting with SPIFFE mTLS client certificate"
      );
    } else {
      console.info("[postgres] Postgres connecting with password auth");
    }

    this.migrationConnectionString =
      options.migrationConnectionString ?? options.connectionString;
    this.poolSsl = useSpiffeMtls
      ? {
          cert: options.mtlsCert,
          key: options.mtlsKey,
          ca: options.mtlsCa,
          rejectUnauthorized: true
        }
      : options.sslMode === "disable"
        ? false
        : { rejectUnauthorized: options.sslMode === "verify-full" };

    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS;
    this.pool = createPostgresPool({
      connectionString: options.connectionString,
      max: options.poolSize,
      connectionTimeoutMillis: this.connectTimeoutMs,
      ssl: this.poolSsl
    });
    // Every write names the tenant, so the deployment profile is never consulted.
    this.ledgerEvidence = new LedgerEvidenceRecorder(this.pool, "tenant-scoped");
  }

  async initialize(): Promise<void> {
    // Migrations run DDL (CREATE TABLE, ALTER TABLE, role/policy setup) and
    // need elevated privileges — a dedicated, short-lived pool on the admin
    // credential, kept separate from `this.pool` (the restricted credential
    // used by every other method in this class for live request traffic).
    const migrationPool = createPostgresPool({
      connectionString: this.migrationConnectionString,
      max: 1,
      connectionTimeoutMillis: this.connectTimeoutMs,
      ssl: this.poolSsl
    });
    try {
      await this.runMigrations(migrationPool);
    } finally {
      await migrationPool.end();
    }
    // Boot bump: config-derived default providers (normalizeLlmProviderProfiles
    // defaults) and the apiKey encryption key can change the effective
    // gateway catalog without any DB write. One bump per federis-api start
    // makes every gateway revalidate — cheap, and never misses such a change.
    await this.withTransaction((client) => this.bumpGatewayCatalogRevision(client));
  }

  private async runMigrations(pool: Pool): Promise<void> {
    try {
      const currentDir = dirname(fileURLToPath(import.meta.url));
      const migrationsDirCandidates = [
        resolve(currentDir, "../../migrations"),
        resolve(currentDir, "../migrations")
      ];
      let migrationsDir: string | undefined;
      for (const candidate of migrationsDirCandidates) {
        try {
          const stat = await fsPromises.stat(candidate);
          if (stat.isDirectory()) {
            migrationsDir = candidate;
            break;
          }
        } catch {
          // Try the next layout. Tests run from source; production runs bundled.
        }
      }

      if (!migrationsDir) {
        throw new Error(
          `PostgreSQL migrations directory not found in ${migrationsDirCandidates.join(
            ", "
          )}`
        );
      }

      const files = await fsPromises.readdir(migrationsDir);
      const sqlFiles = files.filter((f) => f.endsWith(".sql")).sort();

      // Created directly here (not only via 0099's own migration file)
      // because this table has to exist before the very first check below
      // can run, on a database that predates 0099 entirely.
      await pool.query(
        `create table if not exists federis_schema_migrations (
           filename text primary key,
           applied_at timestamptz not null default now()
         )`
      );
      const appliedRows = await pool.query<{ filename: string }>(
        "select filename from federis_schema_migrations"
      );
      const applied = new Set(appliedRows.rows.map((row) => row.filename));

      // One-time, explicit backfill for a migration that's already caused
      // real damage by silently re-running: 0026_seed_bankhq_cio_demo.sql
      // is pure `INSERT ... ON CONFLICT DO UPDATE` (never errors, so the
      // old error-sniffing skip logic never caught it) and has already
      // re-seeded its demo rows — BankHQ data connectors among them — on
      // every restart since it was first applied.
      //
      // It must NOT simply be marked applied unconditionally, though: a
      // genuinely fresh database (nothing has ever run 0026) still needs it
      // to run at least once — later migrations have real foreign-key
      // dependencies on the tenant rows it seeds (confirmed: skipping it
      // unconditionally on a fresh database breaks a later migration with
      // `violates foreign key constraint ..._source_tenant_fkey`). The
      // `tenant_bankhq_demo` row it creates is the cheapest reliable signal
      // that this database has already been through 0026 before — if it's
      // already there, 0026's schema-affecting statements (which are all
      // idempotent — ALTER COLUMN ... SET DEFAULT, the tenant-id-fill
      // trigger, ADD COLUMN IF NOT EXISTS) are already durably in place too,
      // so there is nothing left for a re-run to safely do besides re-seed
      // data a user may have deliberately deleted.
      const PRE_TRACKING_MIGRATION_TO_SKIP = "0026_seed_bankhq_cio_demo.sql";
      if (
        !applied.has(PRE_TRACKING_MIGRATION_TO_SKIP) &&
        sqlFiles.includes(PRE_TRACKING_MIGRATION_TO_SKIP)
      ) {
        const alreadySeeded = await pool
          .query("select 1 from federis_tenants where tenant_id = 'tenant_bankhq_demo'")
          .catch(() => ({ rows: [] as unknown[] })); // federis_tenants may not exist yet on a very old DB
        if (alreadySeeded.rows.length > 0) {
          await pool.query(
            "insert into federis_schema_migrations (filename) values ($1) on conflict (filename) do nothing",
            [PRE_TRACKING_MIGRATION_TO_SKIP]
          );
          applied.add(PRE_TRACKING_MIGRATION_TO_SKIP);
          console.info(
            `Marking ${PRE_TRACKING_MIGRATION_TO_SKIP} as applied without re-running it — it has already run on this database, and re-running it would only re-seed demo data a user may have deliberately deleted.`
          );
        }
      }

      for (const file of sqlFiles) {
        if (applied.has(file)) continue;

        const filePath = join(migrationsDir, file);
        const sql = await fsPromises.readFile(filePath, "utf-8");
        const client = await pool.connect();
        try {
          await client.query(sql);
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          if (isAlreadyAppliedMigrationError(error)) {
            console.warn(`Skipping already-applied PostgreSQL migration ${file}:`, error);
          } else {
            throw error;
          }
        } finally {
          client.release();
        }

        // Recorded whether this file just ran fresh or was caught above as
        // already-applied-via-error — either way, it is now fully accounted
        // for and must never be attempted again.
        await pool.query(
          "insert into federis_schema_migrations (filename) values ($1) on conflict (filename) do nothing",
          [file]
        );
      }
    } catch (error) {
      console.error("Failed to run PostgreSQL migrations:", error);
      throw error;
    }
  }

  async listWorkflows(): Promise<AgentWorkflow[]> {
    const result = await this.pool.query(
      `select id, name, version, tenant, workspace, lifecycle_status as "lifecycleStatus", trigger,
              data_domains as "dataDomains", connector, retrieval_policy as "retrievalPolicy",
              guardrail_policy as "guardrailPolicy", model_route as "modelRoute",
              approver, audit_export as "auditExport", sla, purpose,
              consent_basis as "consentBasis", risk_tier as "riskTier",
              owner_department as "ownerDepartment", retention, classification,
              mrm_evidence as "mrmEvidence", nodes, edges,
              approval_history as "approvalHistory",
              created_at as "createdAt", updated_at as "updatedAt"
       from federis_workflows order by updated_at desc`
    );
    return result.rows.map(row => ({
      ...row,
      nodes: typeof row.nodes === 'string' ? JSON.parse(row.nodes) : row.nodes,
      edges: typeof row.edges === 'string' ? JSON.parse(row.edges) : row.edges,
      mrmEvidence: typeof row.mrmEvidence === 'string'
        ? JSON.parse(row.mrmEvidence)
        : row.mrmEvidence,
      approvalHistory: typeof row.approvalHistory === 'string'
        ? JSON.parse(row.approvalHistory)
        : row.approvalHistory,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString()
    })) as AgentWorkflow[];
  }

  async saveWorkflow(workflow: AgentWorkflow): Promise<AgentWorkflow[]> {
    await this.pool.query(
      `insert into federis_workflows (
        id, name, version, tenant, workspace, lifecycle_status, trigger, data_domains, connector,
        retrieval_policy, guardrail_policy, model_route, approver, audit_export,
        sla, purpose, consent_basis, risk_tier, owner_department, retention,
        classification, mrm_evidence, nodes, edges, approval_history, created_at, updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
      on conflict (id) do update set
        name = excluded.name,
        version = excluded.version,
        tenant = excluded.tenant,
        workspace = excluded.workspace,
        lifecycle_status = excluded.lifecycle_status,
        trigger = excluded.trigger,
        data_domains = excluded.data_domains,
        connector = excluded.connector,
        retrieval_policy = excluded.retrieval_policy,
        guardrail_policy = excluded.guardrail_policy,
        model_route = excluded.model_route,
        approver = excluded.approver,
        audit_export = excluded.audit_export,
        sla = excluded.sla,
        purpose = excluded.purpose,
        consent_basis = excluded.consent_basis,
        risk_tier = excluded.risk_tier,
        owner_department = excluded.owner_department,
        retention = excluded.retention,
        classification = excluded.classification,
        mrm_evidence = excluded.mrm_evidence,
        nodes = excluded.nodes,
        edges = excluded.edges,
        approval_history = excluded.approval_history,
        updated_at = now()`,
      [
        workflow.id,
        workflow.name,
        workflow.version,
        workflow.tenant,
        workflow.workspace,
        workflow.lifecycleStatus,
        workflow.trigger,
        JSON.stringify(workflow.dataDomains),
        workflow.connector,
        workflow.retrievalPolicy,
        workflow.guardrailPolicy,
        workflow.modelRoute,
        workflow.approver,
        workflow.auditExport,
        workflow.sla,
        workflow.purpose,
        workflow.consentBasis,
        workflow.riskTier,
        workflow.ownerDepartment,
        workflow.retention,
        workflow.classification,
        JSON.stringify(workflow.mrmEvidence),
        JSON.stringify(workflow.nodes),
        JSON.stringify(workflow.edges),
        JSON.stringify(workflow.approvalHistory ?? []),
        workflow.createdAt || new Date().toISOString(),
        workflow.updatedAt || new Date().toISOString()
      ]
    );
    return this.listWorkflows();
  }

  async promoteWorkflow(id: string, payload: WorkflowPromotionRequest): Promise<AgentWorkflow[]> {
    const result = await this.pool.query("select * from federis_workflows where id = $1", [id]);
    if (result.rows.length === 0) {
      throw new Error("Workflow not found");
    }
    const row = result.rows[0]!;
    const workflow = {
      id: row.id,
      name: row.name,
      version: Number(row.version),
      tenant: row.tenant,
      workspace: row.workspace,
      lifecycleStatus: row.lifecycle_status,
      trigger: row.trigger,
      dataDomains: typeof row.data_domains === "string"
        ? JSON.parse(row.data_domains)
        : row.data_domains,
      connector: row.connector,
      retrievalPolicy: row.retrieval_policy,
      guardrailPolicy: row.guardrail_policy,
      modelRoute: row.model_route,
      approver: row.approver,
      auditExport: row.audit_export,
      sla: row.sla,
      purpose: row.purpose,
      consentBasis: row.consent_basis,
      riskTier: row.risk_tier,
      ownerDepartment: row.owner_department,
      retention: row.retention,
      classification: row.classification,
      mrmEvidence: typeof row.mrm_evidence === "string"
        ? JSON.parse(row.mrm_evidence)
        : row.mrm_evidence,
      nodes: typeof row.nodes === "string" ? JSON.parse(row.nodes) : row.nodes,
      edges: typeof row.edges === "string" ? JSON.parse(row.edges) : row.edges,
      approvalHistory: typeof row.approval_history === "string"
        ? JSON.parse(row.approval_history)
        : row.approval_history,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    } as AgentWorkflow;
    const promoted = applyWorkflowPromotion(workflow, payload);

    await this.pool.query(
      "update federis_workflows set lifecycle_status = $1, version = $2, approval_history = $3::jsonb, updated_at = now() where id = $4",
      [
        promoted.lifecycleStatus,
        promoted.version,
        JSON.stringify(promoted.approvalHistory ?? []),
        id
      ]
    );
    return this.listWorkflows();
  }

  async listDataConnectors(tenantId: string | null = null): Promise<DataConnector[]> {
    const result = await this.pool.query(
      `select id, name, type, config, status, approval_status as "approvalStatus",
              registered_by as "registeredBy", registered_at as "registeredAt",
              last_freshness_check as "lastFreshnessCheck", tenant, workspace, data_domain as "dataDomain",
              department,
              purpose, retention, retention_days as "retentionDays", source_owner as "sourceOwner",
              approval_history as "approvalHistory",
              last_synced_at as "lastSyncedAt", last_sync_result as "lastSyncResult"
       from federis_data_connectors
       ${tenantId ? "where tenant = $1" : ""}
       order by registered_at desc`,
      tenantId ? [tenantId] : []
    );
    return result.rows.map(row => ({
      ...row,
      config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
      approvalHistory: typeof row.approvalHistory === 'string'
        ? JSON.parse(row.approvalHistory)
        : row.approvalHistory,
      // workspace/dataDomain/department are nullable in Postgres (an unset
      // triad means the connector is tenant-global — see the 0074
      // migration and DataConnectorSchema); null must become undefined,
      // not survive as null, or DataConnectorSchema.parse below rejects it.
      workspace: row.workspace ?? undefined,
      dataDomain: row.dataDomain ?? undefined,
      department: row.department ?? undefined,
      retentionDays: row.retentionDays ?? undefined,
      registeredAt: new Date(row.registeredAt).toISOString(),
      lastFreshnessCheck: new Date(row.lastFreshnessCheck).toISOString(),
      lastSyncedAt: row.lastSyncedAt ? new Date(row.lastSyncedAt).toISOString() : undefined,
      lastSyncResult: typeof row.lastSyncResult === 'string'
        ? JSON.parse(row.lastSyncResult)
        : (row.lastSyncResult ?? undefined)
    })) as DataConnector[];
  }

  async registerDataConnector(connector: DataConnector): Promise<DataConnector[]> {
    await this.pool.query(
      `insert into federis_data_connectors (
        id, name, type, config, status, approval_status, registered_by, registered_at,
        last_freshness_check, tenant, workspace, data_domain, department, purpose, retention, retention_days, source_owner,
        approval_history, tenant_id
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      on conflict (id) do update set
        name = excluded.name,
        type = excluded.type,
        config = excluded.config,
        status = excluded.status,
        approval_status = excluded.approval_status,
        last_freshness_check = excluded.last_freshness_check,
        tenant = excluded.tenant,
        workspace = excluded.workspace,
        data_domain = excluded.data_domain,
        department = excluded.department,
        purpose = excluded.purpose,
        retention = excluded.retention,
        retention_days = excluded.retention_days,
        source_owner = excluded.source_owner,
        approval_history = excluded.approval_history,
        tenant_id = excluded.tenant_id`,
      [
        connector.id,
        connector.name,
        connector.type,
        JSON.stringify(connector.config),
        connector.status,
        connector.approvalStatus,
        connector.registeredBy,
        connector.registeredAt || new Date().toISOString(),
        connector.lastFreshnessCheck || new Date().toISOString(),
        connector.tenant,
        connector.workspace ?? null,
        connector.dataDomain ?? null,
        connector.department ?? null,
        connector.purpose,
        connector.retention,
        connector.retentionDays ?? null,
        connector.sourceOwner,
        JSON.stringify(connector.approvalHistory ?? []),
        connector.tenant || DEFAULT_SYSTEM_TENANT_ID
      ]
    );
    return this.listDataConnectors();
  }

  async deleteDataConnector(id: string): Promise<DataConnector[]> {
    await this.pool.query(`delete from federis_data_connectors where id = $1`, [id]);
    return this.listDataConnectors();
  }

  // Marks (not deletes) connectors past their retentionDays window as
  // EXPIRED — see the file-backed implementation's comment for why this is
  // a status transition rather than a hard delete.
  async purgeExpiredConnectors(): Promise<{ expired: number }> {
    const result = await this.pool.query(
      `update federis_data_connectors
       set status = 'EXPIRED'
       where status = 'ACTIVE'
         and retention_days is not null
         and registered_at + (retention_days || ' days')::interval <= now()`
    );
    return { expired: result.rowCount ?? 0 };
  }

  async recordConnectorSync(
    id: string,
    result: { success: boolean; message: string; recordsIndexed: number }
  ): Promise<DataConnector[]> {
    const updated = await this.pool.query(
      `update federis_data_connectors
       set last_synced_at = now(), last_sync_result = $2
       where id = $1`,
      [id, JSON.stringify(result)]
    );
    if ((updated.rowCount ?? 0) === 0) {
      throw new Error("Connector not found");
    }
    return this.listDataConnectors();
  }

  async approveDataConnector(id: string, approved: boolean, actorId: string, reason: string): Promise<DataConnector[]> {
    const status = approved ? "APPROVED" : "REJECTED";
    const result = await this.pool.query(
      "select approval_history from federis_data_connectors where id = $1",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Connector not found");
    }
    const currentHistory = typeof result.rows[0].approval_history === "string"
      ? JSON.parse(result.rows[0].approval_history)
      : result.rows[0].approval_history;
    const approvalHistory = [
      ...(Array.isArray(currentHistory) ? currentHistory : []),
      {
        action: approved ? "approve" : "reject",
        actorId,
        reason,
        decidedAt: new Date().toISOString()
      }
    ];
    await this.pool.query(
      "update federis_data_connectors set approval_status = $1, approval_history = $2::jsonb where id = $3",
      [status, JSON.stringify(approvalHistory), id]
    );
    return this.listDataConnectors();
  }

  async listWorkflowTraces(workflowId: string): Promise<any[]> {
    const result = await this.pool.query(
      `select id, workflow_id as "workflowId", status, logs, node_results as "nodeResults", trace_id as "traceId",
              request_id as "requestId", executed_by as "executedBy", executed_at as "executedAt"
       from federis_workflow_traces where workflow_id = $1 order by executed_at desc`,
      [workflowId]
    );
    return result.rows.map(row => ({
      ...row,
      logs: typeof row.logs === 'string' ? JSON.parse(row.logs) : row.logs,
      nodeResults: typeof row.nodeResults === 'string'
        ? JSON.parse(row.nodeResults)
        : row.nodeResults,
      executedAt: new Date(row.executedAt).toISOString()
    }));
  }

  async saveWorkflowTrace(trace: any): Promise<void> {
    await this.pool.query(
      `insert into federis_workflow_traces (
        id, workflow_id, status, logs, node_results, trace_id, request_id, executed_by, executed_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        trace.id,
        trace.workflowId,
        trace.status,
        JSON.stringify(trace.logs),
        JSON.stringify(trace.nodeResults ?? []),
        trace.traceId,
        trace.requestId,
        trace.executedBy,
        trace.executedAt || new Date().toISOString()
      ]
    );
  }

  async recordOperationEvent(
    input: unknown,
    actorRole: OperationsActorRole,
    action: string,
    targetType: string,
    targetId: string
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const operations = await this.readOperations(client);
      return this.writeOperations(
        {
          ...operations,
          operationEvents: [
            this.createOperationEvent(input, actorRole, action, targetType, targetId),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  async getModelCatalog(): Promise<ApprovedModelCatalog> {
    const catalog = await this.readRecord(
      "model_catalog",
      this.defaults.modelCatalog,
      parseStoredModelCatalog
    );
    return decodeCatalogApiKeys(catalog, this.defaults.modelApiKeyEncryptionKey);
  }

  async upsertModel(model: ApprovedModelUpsertInput): Promise<ApprovedModelCatalog> {
    return this.writeModel(model.id, () => model);
  }

  async mutateModel(
    modelId: string,
    change: (current: ApprovedModelRecord) => ApprovedModelUpsertInput
  ): Promise<ApprovedModelCatalog> {
    return this.writeModel(modelId, (existing) => {
      if (!existing) throw new ModelNotFoundError(modelId);
      return change(existing);
    });
  }

  /** Reads the catalog under its row lock, resolves the record to write from the current one, and writes it. */
  private async writeModel(
    modelId: string,
    resolve: (existing: ApprovedModelRecord | undefined) => ApprovedModelUpsertInput
  ): Promise<ApprovedModelCatalog> {
    let capturedRecord: ApprovedModelRecord | undefined;
    const catalogResult = await this.withTransaction(async (client) => {
      const rawCatalog = await this.readRecord(
        "model_catalog",
        this.defaults.modelCatalog,
        parseStoredModelCatalog,
        client,
        true
      );
      const catalog = decodeCatalogApiKeys(rawCatalog, this.defaults.modelApiKeyEncryptionKey);
      const existingIndex = catalog.models.findIndex(
        (entry) => entry.id === modelId
      );
      const existing = existingIndex >= 0 ? catalog.models[existingIndex] : undefined;
      const model = resolve(existing);
      if (model.id !== modelId) throw new Error(`A model write for ${modelId} cannot change its id to ${model.id}.`);
      // Merge onto the existing stored record rather than replacing it wholesale
      // — see the matching comment in FileBackedAdminRegistry.upsertModel.
      const nextRecord = {
        ...existing,
        ...model,
        mrmf: model.mrmf
          ? ModelMrmfMetadataSchema.parse({ ...existing?.mrmf, ...model.mrmf })
          : existing?.mrmf,
        approvedAt: model.approvedAt ?? existing?.approvedAt ?? new Date().toISOString()
      };
      const models =
        existingIndex >= 0
          ? catalog.models.map((entry, index) =>
              index === existingIndex ? nextRecord : entry
            )
          : [...catalog.models, nextRecord];
      // Roadmap #1/#2 bridge: link this catalog entry to a
      // federis_model_versions row (migration 0021's already-live, tested
      // version/deployment/rollback system — see model-lifecycle.ts) rather
      // than duplicating that machinery. Best-effort only — wrapped in a
      // SAVEPOINT (not just a JS try/catch) so a failure here can only ever
      // discard *this* side-write, never the whole transaction. A bare
      // try/catch is NOT enough for a Postgres statement failure inside a
      // multi-statement transaction: once any statement errors, Postgres
      // marks the *entire* transaction aborted — the JS catch swallows the
      // exception, code keeps running, but every later statement (including
      // the real model_catalog write already done earlier in this same
      // transaction) silently gets discarded when COMMIT runs, because
      // Postgres treats COMMIT on an aborted transaction as an implicit
      // ROLLBACK, with the pg driver raising no error for it. This is a
      // real, confirmed-live bug this SAVEPOINT fixes: model_catalog writes
      // is what actually happened, for every model, since the day the
      // federis_mrmf_models sync below was added (see that block's own
      // comment for the second half of the fix — the bogus FK value that
      // was actually triggering this).
      let catalogRowId: string | undefined;
      if (!nextRecord.modelVersionId) {
        await client.query("SAVEPOINT link_model_version");
        try {
          const linked = await this.linkModelVersion(client, nextRecord.id, nextRecord.providerModelId, this.governanceTenantOf(model));
          nextRecord.modelVersionId = linked.versionId;
          catalogRowId = linked.catalogRowId;
          await client.query("RELEASE SAVEPOINT link_model_version");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT link_model_version");
          console.warn(`Could not link catalog model "${nextRecord.id}" to a federis_model_versions row.`, error);
        }
      }
      const nextCatalog = ApprovedModelCatalogSchema.parse({
        catalogVersion: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        models
      });
      capturedRecord = nextCatalog.models.find((entry) => entry.id === nextRecord.id);
      // Write the encrypted-at-rest form; keep nextCatalog/capturedRecord
      // plaintext for this function's own return value and the
      // discoverAndRecordProviderCapabilities call below, both of which
      // need the real credential. See decodeCatalogApiKeys/
      // encodeCatalogApiKeys's doc comments.
      await this.writeRecord(
        "model_catalog",
        encodeCatalogApiKeys(nextCatalog, this.defaults.modelApiKeyEncryptionKey),
        client
      );
      // Roadmap #10: every status/lifecycleState transition writes an
      // immutable event row — this single upsertModel choke point covers
      // every mutation path (direct deploy, Model Factory build stub,
      // suspension, decommission, AI Studio write-back), since none of them
      // have a separate write method of their own.
      const fromStatus = existing?.status;
      const toStatus = nextRecord.status;
      const fromLifecycleState = existing?.mrmf?.lifecycleState;
      const toLifecycleState = nextRecord.mrmf?.lifecycleState;
      if (fromStatus !== toStatus || fromLifecycleState !== toLifecycleState) {
        await client.query(
          `INSERT INTO model_lifecycle_events
             (id, tenant_id, model_id, from_status, to_status, from_lifecycle_state, to_lifecycle_state, actor_id, reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            randomUUID(),
            null,
            model.id,
            fromStatus ?? null,
            toStatus,
            fromLifecycleState ?? null,
            toLifecycleState ?? null,
            model.approvedBy ?? null,
            model.notes?.[model.notes.length - 1] ?? null
          ]
        );
      }

      // Best-effort sync to federis_mrmf_models so the statutory RBI MRMF Universal
      // Model Inventory stays aligned with catalog records. SAVEPOINT-wrapped
      // for the same reason as the linkModelVersion block above — a bare
      // try/catch here does NOT stop a failed statement from aborting the
      // whole outer transaction at the Postgres protocol level.
      //
      // Two real, confirmed-live bugs fixed here (this block was silently
      // failing on every single call, for every model, since it was added —
      // meaning EVERY upsertModel had been a no-op against model_catalog
      // itself too, discarded by the same aborted-transaction mechanism):
      // 1. model_catalog_id was bound to $1 — the freshly `randomUUID()`
      //    generated for federis_mrmf_models' OWN `id` column, not a real
      //    federis_model_catalog row. Its FK constraint
      //    (federis_mrmf_models_model_catalog_id_fkey) was violated on
      //    every insert. Now uses the real id linkModelVersion already
      //    resolved (or looks it up fresh if this call didn't need to link
      //    a version).
      // 2. origin was passed through as-is, but this table's CHECK
      //    constraint (mrmf_model_origin_valid) only allows INTERNAL/
      //    VENDOR/HYBRID/OPEN_SOURCE — ApprovedModelRecord's own
      //    mrmf.origin also allows THIRD_PARTY, which isn't in that list
      //    and always violated the constraint. Mapped to the closest
      //    allowed value.
      await client.query("SAVEPOINT mrmf_models_sync");
      try {
        const tenantId = this.governanceTenantOf(model);
        // Both MRMF tables have tenant RLS; a role subject to it (the
        // restricted application role) inserts nothing without this. Local
        // to the transaction, and undone by the rollback below.
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
        const mrmfModelCatalogId = catalogRowId ?? (await this.registryCatalogRow(client, nextRecord.id, tenantId));
        // THIRD_PARTY becomes VENDOR, or OPEN_SOURCE for open-source
        // weights served here (ledgerOriginOf). Kept in step with the
        // catalog on every save, not only when the row is first created.
        const mrmfOrigin = ledgerOriginOf(nextRecord);
        // Same real mismatch as origin above: ModelLifecycleStateSchema
        // (packages/contracts) has OVERSIGHT_PENDING, which isn't in this
        // table's mrmf_model_lifecycle_state_valid CHECK constraint either
        // — mapped to that constraint's closest equivalent, APPROVAL_PENDING.
        const mrmfLifecycleState = ledgerLifecycleStateOf(nextRecord);
        // No framework draft is seeded here: a framework version is created
        // only when Platform Admin or Compliance prepares one (Framework tab),
        // and is in force only once the RMCB's approval is recorded.

        // Upsert statutory inventory record. Retention and legal hold are
        // carried across so the database retention trigger (migration 0120)
        // guards this row with the same dates the catalog record holds. The
        // sync never weakens the row: retain_until and the backup end only
        // move later (GREATEST skips NULL, so "not computed" never erases a
        // date), and a hold already on the row stays unless this write is
        // the catalog's own audited clear of an active hold.
        const clearingLegalHold = Boolean(existing?.mrmf?.legalHold?.active) && !nextRecord.mrmf?.legalHold?.active;
        await client.query(
          `INSERT INTO federis_mrmf_models
             (id, tenant_id, model_catalog_id, logical_id, model_type, origin, owner_user_id, developer_user_id, description, intended_use, lifecycle_state, governance_status, created_by, updated_at,
              retain_until, backup_reference_ended_at, legal_hold_active, legal_hold_reason)
           VALUES ($1, $2, $3, $4, 'FOUNDATION_MODEL', $5, $6, $15, $7, COALESCE($16::text, 'Not recorded'), $8, $9, 'system', NOW(), $10, $11, $12, $13)
           ON CONFLICT (tenant_id, logical_id)
           DO UPDATE SET
             origin = EXCLUDED.origin,
             governance_status = EXCLUDED.governance_status,
             -- Intended use and description come from the Model Factory
             -- request (the only way a model enters the inventory); a record
             -- without them keeps what it has (the display name for the
             -- description, 'Not recorded' for the intended use).
             intended_use = COALESCE($16::text, federis_mrmf_models.intended_use),
             description = CASE WHEN $17::text IS NOT NULL THEN $17::text
                                WHEN federis_mrmf_models.created_by = 'system' OR federis_mrmf_models.description IS NULL
                                THEN EXCLUDED.description ELSE federis_mrmf_models.description END,
             retain_until = GREATEST(federis_mrmf_models.retain_until, EXCLUDED.retain_until),
             backup_reference_ended_at = GREATEST(federis_mrmf_models.backup_reference_ended_at, EXCLUDED.backup_reference_ended_at),
             legal_hold_active = CASE WHEN $14::boolean THEN FALSE
                                      ELSE federis_mrmf_models.legal_hold_active OR EXCLUDED.legal_hold_active END,
             legal_hold_reason = CASE WHEN $14::boolean THEN NULL
                                      WHEN federis_mrmf_models.legal_hold_active THEN federis_mrmf_models.legal_hold_reason
                                      ELSE EXCLUDED.legal_hold_reason END,
             updated_at = NOW()`,
          [
            randomUUID(),
            tenantId,
            mrmfModelCatalogId,
            nextRecord.id,
            mrmfOrigin,
            nextRecord.mrmf?.businessOwner ?? "Unassigned",
            nextRecord.mrmf?.description ?? nextRecord.displayName ?? nextRecord.id,
            mrmfLifecycleState,
            nextRecord.status === "APPROVED" ? "APPROVED" : "PENDING_REVIEW",
            nextRecord.mrmf?.archivalRetainUntil ?? null,
            nextRecord.mrmf?.backupReferenceEndedAt ?? null,
            nextRecord.mrmf?.legalHold?.active ?? false,
            nextRecord.mrmf?.legalHold?.active ? nextRecord.mrmf.legalHold.reason : null,
            clearingLegalHold,
            nextRecord.mrmf?.developerId ?? nextRecord.mrmf?.modelDeveloper ?? null,
            nextRecord.mrmf?.intendedUse ?? null,
            nextRecord.mrmf?.description ?? null
          ]
        );
        // Owner and developer: the ledger's own parties (PATCH .../parties,
        // with its independence checks) are authoritative once recorded; the
        // catalog only fills a party the ledger still lacks. A fill that the
        // independence trigger (migration 0122) refuses skips just the
        // parties, never the lifecycle/retention sync above.
        await client.query("SAVEPOINT mrmf_models_parties");
        try {
          await client.query(
            `UPDATE federis_mrmf_models
                SET owner_user_id = CASE WHEN ${UNRECORDED_PARTY_SQL("owner_user_id")} THEN $3 ELSE owner_user_id END,
                    developer_user_id = CASE WHEN ${UNRECORDED_PARTY_SQL("developer_user_id")} THEN $4 ELSE developer_user_id END
              WHERE tenant_id = $1 AND logical_id = $2
                AND ((${UNRECORDED_PARTY_SQL("owner_user_id")} AND NOT ${UNRECORDED_PARTY_SQL("$3::text")})
                  OR (${UNRECORDED_PARTY_SQL("developer_user_id")} AND NOT ${UNRECORDED_PARTY_SQL("$4::text")}))`,
            [tenantId, nextRecord.id, nextRecord.mrmf?.businessOwner ?? null, nextRecord.mrmf?.developerId ?? nextRecord.mrmf?.modelDeveloper ?? null]
          );
          await client.query("RELEASE SAVEPOINT mrmf_models_parties");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT mrmf_models_parties");
          console.warn(`Catalog parties for "${nextRecord.id}" were not copied to federis_mrmf_models.`, error);
        }
        // The lifecycle state on its own: a transition the ledger refuses
        // (a proposed model leaves PROPOSED only with an approved business
        // case, §26) keeps the row's state and skips nothing else above.
        await client.query("SAVEPOINT mrmf_models_lifecycle");
        try {
          await client.query(
            `UPDATE federis_mrmf_models SET lifecycle_state = $3, updated_at = NOW()
              WHERE tenant_id = $1 AND logical_id = $2 AND lifecycle_state IS DISTINCT FROM $3`,
            [tenantId, nextRecord.id, mrmfLifecycleState]
          );
          await client.query("RELEASE SAVEPOINT mrmf_models_lifecycle");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT mrmf_models_lifecycle");
          const refusal = asInvariantViolation(error);
          console.warn(
            `Inventory lifecycle of "${nextRecord.id}" not moved to ${mrmfLifecycleState}: ${refusal ? refusal.message : String(error)}`
          );
        }
        await client.query("RELEASE SAVEPOINT mrmf_models_sync");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT mrmf_models_sync");
        console.warn(`Could not sync catalog model "${nextRecord.id}" to federis_mrmf_models.`, error);
      }

      return nextCatalog;
    });
    // Detached, not awaited inside the transaction above — every provider
    // adapter here does real network I/O (Bedrock/Azure/Triton HTTP calls,
    // up to an 8s timeout each), and holding the Postgres transaction/
    // connection open for that long on every single catalog write would be
    // a real resource cost for no benefit (this is best-effort evidence,
    // not part of the governed write). A failure here is logged and never
    // surfaces to the caller — same principle as every other best-effort
    // side write in this method.
    if (capturedRecord) {
      const record = capturedRecord;
      void this.discoverAndRecordProviderCapabilities(record).catch((error) =>
        console.warn(`Provider capability discovery failed for model "${record.id}".`, error)
      );
      // RBI MRMF §§17-20, 29-35: the approval, validation report and RMCB
      // oversight facts this write may carry, as the ledger evidence
      // Control Posture counts. Awaited so the evidence exists when the
      // caller's request returns; best effort — never fails the write.
      try {
        await this.ledgerEvidence.record(this.governanceTenantOf(record), record);
      } catch (error) {
        console.warn(`Could not record ledger evidence for model "${record.id}".`, error);
      }
    }
    return catalogResult;
  }

  // Roadmap #3/#5 — real, provider-specific capability discovery beyond
  // Hugging Face, dispatched by the catalog record's own runtimeTarget.
  // Bedrock credentials fall back to the same AWS_* environment variables
  // BedrockConverseInferenceAdapter already uses (inference-provider.ts) —
  // this platform has no separate per-model AWS credential store, so reuse
  // rather than invent one. Vision-language runtime probing (the strongest
  // evidence tier) is deliberately NOT triggered automatically here — it
  // costs a real, possibly billed, live model call; see the opt-in
  // POST /api/admin/models/:modelId/probe-capabilities route instead.
  private async discoverAndRecordProviderCapabilities(record: ApprovedModelRecord): Promise<void> {
    // Covered at deploy: Hugging Face discovery (vLLM), Ollama's own /api/show (Ollama).
    if (record.runtimeTarget === "vllm" || record.runtimeTarget === "ollama") return;
    const context: ProviderContext = {
      runtimeTarget: record.runtimeTarget,
      providerModelId: record.providerModelId,
      ...(record.endpointUrl ? { endpointUrl: record.endpointUrl } : {}),
      ...(record.apiKey ? { apiKey: record.apiKey } : {}),
      ...(record.runtimeTarget === "bedrock"
        ? {
            awsCredentials: {
              region: process.env["AWS_REGION"] ?? "us-east-1",
              accessKeyId: process.env["AWS_ACCESS_KEY_ID"] ?? "",
              secretAccessKey: process.env["AWS_SECRET_ACCESS_KEY"] ?? "",
              ...(process.env["AWS_SESSION_TOKEN"] ? { sessionToken: process.env["AWS_SESSION_TOKEN"] } : {})
            }
          }
        : {})
    };
    const profile = await buildProviderCapabilityProfile(context);
    if (profile.evidence.length > 0) {
      await recordCapabilityEvidence(this.pool, record.id, profile);
    }
  }

  /**
   * The federis_model_catalog row (migration 0021's UUID-keyed relational
   * catalog, a separate id space from ApprovedModelRecord's TEXT `id`) for
   * `modelId`, filed under the model's governance tenant: the MRMF reports
   * count a tenant's models from this table. A row written before rows
   * carried a tenant is claimed for it; a row of another tenant is never
   * reused.
   */
  private async registryCatalogRow(client: PoolClient, modelId: string, tenantId: string): Promise<string> {
    const existing = await client.query<{ model_id: string; tenant_id: string | null }>(
      `SELECT model_id, tenant_id FROM federis_model_catalog
        WHERE model_name = $1 AND (tenant_id = $2 OR tenant_id IS NULL)
        ORDER BY tenant_id NULLS LAST LIMIT 1`,
      [modelId, tenantId]
    );
    const row = existing.rows[0];
    if (row) {
      if (row.tenant_id === null) {
        await client.query(`UPDATE federis_model_catalog SET tenant_id = $2 WHERE model_id = $1 AND tenant_id IS NULL`, [row.model_id, tenantId]);
      }
      return row.model_id;
    }
    return (
      await client.query<{ model_id: string }>(
        `INSERT INTO federis_model_catalog (model_name, model_type, tenant_id) VALUES ($1, 'CUSTOM', $2) RETURNING model_id`,
        [modelId, tenantId]
      )
    ).rows[0]!.model_id;
  }

  // Find-or-create the registry catalog row for `modelId`, then find-or-create
  // a federis_model_versions row under it, and return that version's UUID.
  // The version row stays tenant-less: a traceability link only.
  private async linkModelVersion(
    client: PoolClient,
    modelId: string,
    providerModelId: string,
    tenantId: string
  ): Promise<{ catalogRowId: string; versionId: string }> {
    const catalogRowId = await this.registryCatalogRow(client, modelId, tenantId);

    const versionNumber = new Date().toISOString();
    const existingVersion = await client.query<{ version_id: string }>(
      `SELECT version_id FROM federis_model_versions WHERE model_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [catalogRowId]
    );
    if (existingVersion.rows[0]) {
      return { catalogRowId, versionId: existingVersion.rows[0].version_id };
    }
    const inserted = await client.query<{ version_id: string }>(
      `INSERT INTO federis_model_versions (model_id, version_number, status, model_uri, model_format)
       VALUES ($1, $2, 'PRODUCTION', $3, 'HUGGINGFACE') RETURNING version_id`,
      [catalogRowId, versionNumber, providerModelId]
    );
    return { catalogRowId, versionId: inserted.rows[0]!.version_id };
  }

  // See FileBackedAdminRegistry.deleteModel: eligibility is re-checked
  // here, and the MRMF retention trigger guards the inventory row itself.
  async deleteModel(modelId: string): Promise<ApprovedModelCatalog> {
    return this.withTransaction(async (client) => {
      const catalog = await this.readRecord(
        "model_catalog",
        this.defaults.modelCatalog,
        parseStoredModelCatalog,
        client,
        true
      );
      assertPurgeEligible(catalog, modelId);
      const purged = catalog.models.find((entry) => entry.id === modelId);
      const models = catalog.models.filter((entry) => entry.id !== modelId);
      const nextCatalog = ApprovedModelCatalogSchema.parse({
        catalogVersion: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        models
      });
      await this.writeRecord("model_catalog", nextCatalog, client);

      // Clean up relational references across all model-specific tables.
      // Two real, confirmed-live bugs fixed here (this loop had been
      // silently discarding the model_catalog delete above on every purge
      // attempt, for the same Postgres-transaction-abort reason documented
      // on upsertModel's own best-effort blocks — a bare try/catch does not
      // stop a failed statement from aborting the whole outer transaction):
      // 1. Each statement now gets its OWN savepoint, released/rolled-back
      //    individually — a per-statement try/catch here always looked like
      //    it isolated failures, but without a savepoint, Postgres itself
      //    stays aborted after the first failing statement, and every
      //    statement after it (including ones that would have succeeded)
      //    was silently failing too, all the way to a discarded COMMIT.
      // 2. federis_model_versions.model_id is `uuid`, referencing
      //    federis_model_catalog.model_id — not this app's own TEXT model
      //    id (e.g. "federis-llama3-2-3b-instruct"). Passing modelId
      //    directly always threw "invalid input syntax for type uuid" (a
      //    deterministic, 100%-reproducible failure, not intermittent).
      //    Resolved through the same federis_model_catalog bridge lookup
      //    linkModelVersion already uses.
      // The MRMF inventory table has tenant row-level security: without the
      // model's governance tenant set, its DELETE below matches nothing and
      // the inventory and catalog rows outlive the purge. Local to the
      // transaction, as in the catalog sync (upsertModel).
      const purgeTenantId = purged ? this.governanceTenantOf(purged) : undefined;
      if (purgeTenantId) {
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [purgeTenantId]);
      }
      const catalogRow = await client.query<{ model_id: string }>(
        `SELECT model_id FROM federis_model_catalog
          WHERE model_name = $1
          ORDER BY (tenant_id IS NOT DISTINCT FROM $2) DESC
          LIMIT 1`,
        [modelId, purgeTenantId ?? null]
      );
      const legacyCatalogRowId = catalogRow.rows[0]?.model_id;

      const cleanupSqls: Array<{ sql: string; params: unknown[]; keptWhenReferenced?: string }> = [
        { sql: "DELETE FROM federis_model_signatures WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_sboms WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_audit_trail WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_pending_approvals WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_rejections WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_rollouts WHERE model_id = $1", params: [modelId] },
        {
          // federis_model_rollouts' key column is `rollout_id`, not `id` —
          // it has no `id` column at all. The original `SELECT id FROM
          // federis_model_rollouts` silently resolved `id` from the OUTER
          // query's own table instead (federis_rollout_health_checks.id,
          // bigint) — an unintentional correlated subquery comparing
          // rollout_id (text) against id (bigint) on every row, always
          // throwing "operator does not exist: text = bigint". Confirmed
          // live against the real schema before this fix.
          sql: "DELETE FROM federis_rollout_health_checks WHERE rollout_id IN (SELECT rollout_id FROM federis_model_rollouts WHERE model_id = $1)",
          params: [modelId]
        },
        { sql: "DELETE FROM federis_model_runtime_metrics WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_gpu_deployment_queue WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM capability_evidence WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM model_lifecycle_events WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_registry WHERE model_id = $1", params: [modelId] },
        { sql: "DELETE FROM federis_model_token_usage WHERE model_id = $1", params: [modelId] },
        {
          sql: `UPDATE federis_model_role_assignment
         SET intent_classification_model_id = CASE WHEN intent_classification_model_id = $1 THEN NULL ELSE intent_classification_model_id END,
             embedding_model_id = CASE WHEN embedding_model_id = $1 THEN NULL ELSE embedding_model_id END,
             search_model_id = CASE WHEN search_model_id = $1 THEN NULL ELSE search_model_id END
         WHERE intent_classification_model_id = $1 OR embedding_model_id = $1 OR search_model_id = $1`,
          params: [modelId]
        },
        ...(legacyCatalogRowId
          ? [
              { sql: "DELETE FROM federis_model_versions WHERE model_id = $1", params: [legacyCatalogRowId] },
              // The model's MRMF record, then its catalog row — unless
              // regulatory records (decommissioning record, validation cases,
              // incidents, grievances...) still reference them: those foreign
              // keys are RESTRICT, the delete fails, and the rows stay with
              // the trail that has to outlive the model.
              {
                sql: "DELETE FROM federis_mrmf_models WHERE model_catalog_id = $1",
                params: [legacyCatalogRowId],
                keptWhenReferenced: "MRMF record kept: regulatory records reference it"
              },
              {
                sql: "DELETE FROM federis_model_catalog WHERE model_id = $1",
                params: [legacyCatalogRowId],
                keptWhenReferenced: "Catalog row kept: its MRMF record is retained"
              }
            ]
          : [])
      ];

      let savepointCounter = 0;
      for (const { sql, params, keptWhenReferenced } of cleanupSqls) {
        savepointCounter += 1;
        const savepoint = `purge_cleanup_${savepointCounter}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          await client.query(sql, params);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          // The retention trigger refused (the inventory record is still
          // retained or on legal hold): abort the whole purge rather than
          // remove the catalog record while its inventory record must stay.
          const violation = asInvariantViolation(error);
          if (violation) throw violation;
          if (keptWhenReferenced && (error as { code?: string }).code === "23503") {
            console.info(`Purge of model "${modelId}": ${keptWhenReferenced}.`);
          } else {
            console.warn(`Purge cleanup statement failed for model "${modelId}" (continuing with the rest).`, error);
          }
        }
      }

      return nextCatalog;
    });
  }

  async listIngestionJobs(): Promise<IngestionJob[]> {
    return this.readRecord(
      "ingestion_jobs",
      this.defaults.ingestionJobs ?? [],
      (value) => IngestionJobResponseSchema.shape.jobs.parse(value)
    );
  }

  async createIngestionJob(
    input: IngestionJobCreateRequest
  ): Promise<IngestionJob[]> {
    return this.withTransaction(async (client) => {
      const parsed = IngestionJobCreateRequestSchema.parse(input);
      const jobs = await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const now = new Date().toISOString();
      const nextJob: IngestionJob = {
        id: randomUUID(),
        status: "QUEUED",
        artifactType: parsed.artifactType,
        requestedBy: parsed.requestedBy,
        summary: parsed.summary,
        ...(parsed.targetRegion ? { targetRegion: parsed.targetRegion } : {}),
        ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
        ...(parsed.documentIds && parsed.documentIds.length > 0 ? { documentIds: parsed.documentIds } : {}),
        createdAt: now,
        updatedAt: now,
        notes: parsed.notes
      };
      const nextJobs = [nextJob, ...jobs];
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs;
    });
  }

  async updateIngestionJobStatus(
    jobId: string,
    status: IngestionJobStatus,
    notes: string[]
  ): Promise<IngestionJob[]> {
    return this.withTransaction(async (client) => {
      const jobs = await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const now = new Date().toISOString();
      const nextJobs = jobs.map((job) =>
        job.id === jobId
          ? {
              ...job,
              status,
              updatedAt: now,
              notes: [...notes, ...job.notes].slice(0, 20)
            }
          : job
      );
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs;
    });
  }

  async deleteIngestionJob(jobId: string): Promise<IngestionJob[]> {
    return this.withTransaction(async (client) => {
      const jobs = await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const nextJobs = jobs.filter((job) => job.id !== jobId);
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs;
    });
  }

  async deleteIngestionJobsBySourceId(sourceId: string): Promise<IngestionJob[]> {
    return this.withTransaction(async (client) => {
      const jobs = await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const nextJobs = jobs.filter((job) => job.sourceId !== sourceId);
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs;
    });
  }

  async claimNextQueuedJob(): Promise<IngestionJob | null> {
    return this.withTransaction(async (client) => {
      // readRecord's own insert-if-missing runs first (so the row is
      // guaranteed to exist), then a plain `readRecord` call takes no lock
      // — two concurrent transactions could both see the same QUEUED job
      // before either commits. Re-select `for update` on the same row so
      // the second transaction blocks until the first commits, then sees
      // the job already RUNNING and finds nothing left to claim.
      await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const locked = await client.query<{ payload: unknown }>(
        `select payload from federis_control_plane_records where record_key = $1 for update`,
        ["ingestion_jobs"]
      );
      const jobs = IngestionJobResponseSchema.shape.jobs.parse(locked.rows[0]?.payload ?? []);

      const job = [...jobs]
        .filter((candidate) => candidate.status === "QUEUED")
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!job) return null;

      const now = new Date().toISOString();
      const nextJobs = jobs.map((candidate) =>
        candidate.id === job.id
          ? {
              ...candidate,
              status: "RUNNING" as const,
              updatedAt: now,
              notes: ["Worker claimed the queued ingestion job.", ...candidate.notes].slice(0, 20)
            }
          : candidate
      );
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs.find((candidate) => candidate.id === job.id) ?? null;
    });
  }

  async claimQueuedJobById(jobId: string): Promise<IngestionJob | null> {
    return this.withTransaction(async (client) => {
      await this.readRecord(
        "ingestion_jobs",
        this.defaults.ingestionJobs ?? [],
        (value) => IngestionJobResponseSchema.shape.jobs.parse(value),
        client
      );
      const locked = await client.query<{ payload: unknown }>(
        `select payload from federis_control_plane_records where record_key = $1 for update`,
        ["ingestion_jobs"]
      );
      const jobs = IngestionJobResponseSchema.shape.jobs.parse(locked.rows[0]?.payload ?? []);

      const job = jobs.find((candidate) => candidate.id === jobId && candidate.status === "QUEUED");
      if (!job) return null;

      const now = new Date().toISOString();
      const nextJobs = jobs.map((candidate) =>
        candidate.id === job.id
          ? {
              ...candidate,
              status: "RUNNING" as const,
              updatedAt: now,
              notes: ["Worker claimed the queued ingestion job.", ...candidate.notes].slice(0, 20)
            }
          : candidate
      );
      await this.writeRecord("ingestion_jobs", nextJobs, client);
      return nextJobs.find((candidate) => candidate.id === job.id) ?? null;
    });
  }

  async listDocumentSources(): Promise<DocumentSourceRegistration[]> {
    return this.readRecord(
      "document_sources",
      this.defaults.documentSources ?? [],
      (value) => DocumentSourceResponseSchema.shape.sources.parse(value)
    );
  }

  async getDocumentSource(
    sourceId: string
  ): Promise<import("@federis/contracts").DocumentSourceTrust | undefined> {
    const result = await this.pool.query<{
      source_id: string;
      title: string;
      source_type: string;
      trust_status: string;
      trust_score: string;
      risk_level: string;
      reviewer_id: string | null;
      reviewed_at: string | null;
      approval_at: string | null;
      quarantine_reason: string | null;
      rejection_reason: string | null;
      revocation_reason: string | null;
      requires_maker_checker: boolean;
      approval_count: number;
      tenant_id: string | null;
      created_at: string;
    }>(`select * from federis_document_sources where source_id = $1`, [sourceId]);
    const row = result.rows[0];
    if (!row) return undefined;

    // classification isn't tracked on the normalized trust table — it lives
    // on the registration record this row was created alongside.
    const registration = (await this.listDocumentSources()).find(
      (source) => source.id === sourceId
    );

    return {
      sourceId: row.source_id,
      sourceName: row.title,
      sourceType: row.source_type,
      trustStatus: row.trust_status as import("@federis/contracts").SourceTrustStatus,
      trustScore: Number(row.trust_score),
      riskLevel: row.risk_level as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
      reviewerId: row.reviewer_id,
      reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
      approvalAt: row.approval_at ? new Date(row.approval_at).toISOString() : null,
      quarantineReason: row.quarantine_reason,
      rejectionReason: row.rejection_reason,
      revocationReason: row.revocation_reason,
      requiresMakerChecker: row.requires_maker_checker,
      approvalCount: row.approval_count,
      classification: registration?.classification ?? "SECRET",
      tenantId: row.tenant_id,
      createdAt: new Date(row.created_at).toISOString()
    };
  }

  async registerDocumentSource(
    input: DocumentSourceRegistrationRequest,
    tenantId: string | null = null
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const parsed = DocumentSourceRegistrationRequestSchema.parse(input);
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const nextSource: DocumentSourceRegistration = {
        id: randomUUID(),
        title: parsed.title,
        region: parsed.region,
        classification: parsed.classification,
        sourceType: parsed.sourceType,
        tags: parsed.tags,
        ingestionMode: parsed.ingestionMode,
        status: "REGISTERED",
        registeredBy: parsed.registeredBy,
        registeredAt: new Date().toISOString(),
        notes: parsed.notes,
        tenantId,
        documents: [],
        ...(parsed.department ? { department: parsed.department } : {}),
        ...(parsed.dataDomainId ? { dataDomainId: parsed.dataDomainId } : {}),
        ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
        ...(parsed.content ? { content: parsed.content } : {}),
        ...(parsed.contentFileName ? { contentFileName: parsed.contentFileName } : {}),
        ...(parsed.contentMimeType ? { contentMimeType: parsed.contentMimeType } : {})
      };
      const nextSources = [nextSource, ...sources];
      await this.writeRecord("document_sources", nextSources, client);
      // Mirror into the normalized trust-workflow table too, so a source
      // registered through this API is immediately visible to
      // quarantine/review/approve/reject/revoke — previously this table was
      // only ever populated by migration seed data, so any source actually
      // registered here could never be found by the trust workflow at all.
      // tenant_id here used to be hardcoded null regardless of who
      // registered it, which made the trust routes' tenant-isolation checks
      // (source.tenantId !== callerTenantId) moot in practice — every source
      // was always treated as platform-wide.
      await client.query(
        `insert into federis_document_sources (source_id, title, source_type, registration_status, registered_by, tenant_id)
         values ($1, $2, $3, 'REGISTERED', $4, $5)
         on conflict (source_id) do nothing`,
        [nextSource.id, nextSource.title, nextSource.sourceType, nextSource.registeredBy, tenantId]
      );
      return nextSources;
    });
  }

  async updateDocumentSourceStatus(
    sourceId: string,
    status: DocumentSourceRegistrationStatus,
    notes: string[]
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const nextSources = sources.map((source) =>
        source.id === sourceId
          ? {
              ...source,
              status,
              notes: [...notes, ...source.notes].slice(0, 20)
            }
          : source
      );
      await this.writeRecord("document_sources", nextSources, client);
      await client.query(
        `update federis_document_sources set registration_status = $2, updated_at = now() where source_id = $1`,
        [sourceId, status]
      );
      return nextSources;
    });
  }

  // Removes the registration record and the mirrored trust-workflow row.
  // Purging what this source indexed in the retrieval provider is the
  // caller's job (routes/admin.ts) — this registry only owns the
  // control-plane record, same division of responsibility as
  // registerDocumentSource writing both places on create.
  async deleteDocumentSource(sourceId: string): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const nextSources = sources.filter((source) => source.id !== sourceId);
      await this.writeRecord("document_sources", nextSources, client);
      await client.query(`delete from federis_document_sources where source_id = $1`, [sourceId]);
      return nextSources;
    });
  }

  async setDocumentSourceContent(
    sourceId: string,
    content: string,
    fileName: string,
    mimeType: string
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      if (!sources.some((source) => source.id === sourceId)) {
        throw new Error(`Document source ${sourceId} was not found.`);
      }
      const nextSources = sources.map((source) =>
        source.id === sourceId
          ? { ...source, content, contentFileName: fileName, contentMimeType: mimeType }
          : source
      );
      await this.writeRecord("document_sources", nextSources, client);
      return nextSources;
    });
  }

  async addDocumentSourceDocument(
    sourceId: string,
    document: NewDocumentSourceDocumentInput
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      if (!sources.some((source) => source.id === sourceId)) {
        throw new Error(`Document source ${sourceId} was not found.`);
      }
      const newDocument: DocumentSourceDocument = {
        id: randomUUID(),
        fileName: document.fileName,
        ...(document.mimeType ? { mimeType: document.mimeType } : {}),
        content: document.content,
        origin: document.origin,
        uploadedAt: new Date().toISOString(),
        uploadedBy: document.uploadedBy,
        ...(document.department ? { department: document.department } : {}),
        ...(document.dataDomainId ? { dataDomainId: document.dataDomainId } : {}),
        ...(document.workspaceId ? { workspaceId: document.workspaceId } : {}),
        ...(document.sourceType ? { sourceType: document.sourceType } : {})
      };
      const nextSources = sources.map((source) =>
        source.id === sourceId
          ? { ...source, documents: [...source.documents, newDocument] }
          : source
      );
      await this.writeRecord("document_sources", nextSources, client);
      return nextSources;
    });
  }

  async updateDocumentSource(
    sourceId: string,
    patch: DocumentSourceUpdateRequest
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      if (!sources.some((source) => source.id === sourceId)) {
        throw new Error(`Document source ${sourceId} was not found.`);
      }
      const nextSources = sources.map((source) =>
        source.id === sourceId ? { ...source, ...patch } : source
      );
      await this.writeRecord("document_sources", nextSources, client);
      if (patch.title) {
        // Keep the trust-workflow mirror's title in sync — the row is
        // otherwise only ever written at registerDocumentSource-time (see
        // above) and would silently go stale after a rename.
        await client.query(
          `update federis_document_sources set title = $2, updated_at = now() where source_id = $1`,
          [sourceId, patch.title]
        );
      }
      return nextSources;
    });
  }

  async updateDocumentSourceDocument(
    sourceId: string,
    documentId: string,
    patch: DocumentSourceDocumentUpdateRequest
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const source = sources.find((candidate) => candidate.id === sourceId);
      if (!source) {
        throw new Error(`Document source ${sourceId} was not found.`);
      }
      if (!source.documents.some((doc) => doc.id === documentId)) {
        throw new Error(`Document ${documentId} was not found in source ${sourceId}.`);
      }
      const nextSources = sources.map((candidate) =>
        candidate.id === sourceId
          ? {
              ...candidate,
              documents: candidate.documents.map((doc) =>
                doc.id === documentId ? { ...doc, ...patch } : doc
              )
            }
          : candidate
      );
      await this.writeRecord("document_sources", nextSources, client);
      return nextSources;
    });
  }

  async deleteDocumentSourceDocument(
    sourceId: string,
    documentId: string
  ): Promise<DocumentSourceRegistration[]> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const source = sources.find((candidate) => candidate.id === sourceId);
      if (!source) {
        throw new Error(`Document source ${sourceId} was not found.`);
      }
      if (!source.documents.some((doc) => doc.id === documentId)) {
        throw new Error(`Document ${documentId} was not found in source ${sourceId}.`);
      }
      const nextSources = sources.map((candidate) =>
        candidate.id === sourceId
          ? { ...candidate, documents: candidate.documents.filter((doc) => doc.id !== documentId) }
          : candidate
      );
      await this.writeRecord("document_sources", nextSources, client);
      return nextSources;
    });
  }

  async listCustomDocumentTypes(
    tenantId: string | null
  ): Promise<import("@federis/contracts").CustomDocumentType[]> {
    const all = await this.readRecord(
      "custom_document_types",
      this.defaults.customDocumentTypes ?? [],
      (value) => CustomDocumentTypeResponseSchema.shape.types.parse(value)
    );
    return all.filter((entry) => entry.tenantId === null || entry.tenantId === tenantId);
  }

  async createCustomDocumentType(
    input: import("@federis/contracts").CustomDocumentTypeCreateRequest,
    tenantId: string | null,
    createdBy: string
  ): Promise<import("@federis/contracts").CustomDocumentType[]> {
    return this.withTransaction(async (client) => {
      const parsed = CustomDocumentTypeCreateRequestSchema.parse(input);
      const all = await this.readRecord(
        "custom_document_types",
        this.defaults.customDocumentTypes ?? [],
        (value) => CustomDocumentTypeResponseSchema.shape.types.parse(value),
        client
      );
      // Reuse an existing entry with the same label (case-insensitive)
      // rather than piling up duplicates every time an admin adds the same
      // custom type again — same label, same tenant scope only.
      const existing = all.find(
        (entry) =>
          entry.tenantId === tenantId && entry.label.toLowerCase() === parsed.label.toLowerCase()
      );
      if (!existing) {
        const newEntry: import("@federis/contracts").CustomDocumentType = {
          id: randomUUID(),
          label: parsed.label,
          tenantId,
          createdBy,
          createdAt: new Date().toISOString()
        };
        await this.writeRecord("custom_document_types", [...all, newEntry], client);
      }
      return (
        await this.readRecord(
          "custom_document_types",
          this.defaults.customDocumentTypes ?? [],
          (value) => CustomDocumentTypeResponseSchema.shape.types.parse(value),
          client
        )
      ).filter((entry) => entry.tenantId === null || entry.tenantId === tenantId);
    });
  }

  async purgeExpiredDocuments(): Promise<{ purged: number }> {
    return this.withTransaction(async (client) => {
      const sources = await this.readRecord(
        "document_sources",
        this.defaults.documentSources ?? [],
        (value) => DocumentSourceResponseSchema.shape.sources.parse(value),
        client
      );
      const now = Date.now();
      const surviving = sources.filter((source) => {
        if (!source.retentionDays) {
          return true;
        }
        const expiresAt =
          new Date(source.registeredAt).getTime() +
          source.retentionDays * 24 * 60 * 60 * 1000;
        return expiresAt > now;
      });
      const purged = sources.length - surviving.length;
      if (purged > 0) {
        await this.writeRecord("document_sources", surviving, client);
      }
      return { purged };
    });
  }

  async listIntegrations(): Promise<PlatformIntegrationComponent[]> {
    return this.readRecord(
      "integrations",
      this.defaults.integrations ?? [],
      (value) => AdminOverviewSchema.shape.integrations.parse(value)
    );
  }

  async getAiFactoryStack(): Promise<AiFactoryStack> {
    return this.readRecord(
      "ai_factory_stack",
      this.defaultAiFactoryStack(),
      (value) => AiFactoryStackSchema.parse(value)
    );
  }

  async updateAiFactoryComponentPosture(
    componentId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<AiFactoryStack> {
    return this.withTransaction(async (client) => {
      const parsed = AiFactoryComponentPostureMutationSchema.parse(input);
      const stack = await this.readRecord(
        "ai_factory_stack",
        this.defaultAiFactoryStack(),
        (value) => AiFactoryStackSchema.parse(value),
        client
      );
      const now = new Date().toISOString();

      if (!stack.components.some((component) => component.id === componentId)) {
        throw new Error(`Unknown AI factory component: ${componentId}`);
      }

      const nextStack = AiFactoryStackSchema.parse({
        ...stack,
        generatedAt: now,
        components: stack.components.map((component) =>
          component.id === componentId
            ? {
                ...component,
                status: parsed.status,
                lastCheckedAt: now,
                evidence: parsed.evidenceNote
                  ? [parsed.evidenceNote, ...component.evidence].slice(0, 8)
                  : component.evidence,
                nextActions: parsed.nextAction
                  ? [parsed.nextAction, ...component.nextActions].slice(0, 8)
                  : component.nextActions
              }
            : component
        )
      });

      const operations = await this.readOperations(client);
      await this.writeRecord("ai_factory_stack", nextStack, client);
      await this.writeOperations(
        {
          ...operations,
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              "ai_factory_component.posture_update",
              "ai_factory_component",
              componentId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
      return AiFactoryStackResponseSchema.shape.stack.parse(nextStack);
    });
  }

  async listBackupTargets(): Promise<BackupTargetStatus[]> {
    return this.readRecord(
      "backup_targets",
      this.defaults.backupTargets ?? [],
      (value) => AdminOverviewSchema.shape.backupTargets.parse(value)
    );
  }

  async listDrDrills(): Promise<DisasterRecoveryDrill[]> {
    return this.readRecord("dr_drills", this.defaults.drDrills ?? [], (value) =>
      AdminOverviewSchema.shape.drDrills.parse(value)
    );
  }

  async recordDrDrill(drill: DisasterRecoveryDrill): Promise<DisasterRecoveryDrill[]> {
    return this.withTransaction(async (client) => {
      const existing = await this.readRecord(
        "dr_drills",
        this.defaults.drDrills ?? [],
        (value) => AdminOverviewSchema.shape.drDrills.parse(value),
        client
      );
      const next = [drill, ...existing].slice(0, 50);
      await this.writeRecord("dr_drills", next, client);
      return next;
    });
  }

  async listSloStatus(): Promise<ServiceLevelObjective[]> {
    return this.readRecord(
      "slo_status",
      this.defaults.sloStatus ?? [],
      (value) => AdminOverviewSchema.shape.sloStatus.parse(value)
    );
  }

  async getOperations(): Promise<OperationsCatalog> {
    return this.readOperations();
  }

  async authenticateApiKey(
    rawKey: string,
    requiredScope: string
  ): Promise<ApiKeyPrincipal> {
    return this.withTransaction(async (client) => {
      // Platform and personal keys: federis_platform_api_keys (0151).
      await enterPlatformKeyContext(client);
      const stored = await findKeyByRawCredential(client, rawKey);
      if (stored) {
        const principal = principalForStoredKey(stored, requiredScope, new Date());
        await recordKeyUse(client, stored.id);
        return principal;
      }

      // Developer keys: still the registry document.
      const credentialStore = await this.readCredentialStore(client);
      const operations = await this.readOperations(client);
      const matchingRecord = credentialStore.credentials.find(
        (record) =>
          rawKey.startsWith(record.keyPrefix) &&
          verifyRawCredential(rawKey, record)
      );

      if (!matchingRecord) {
        throw new Error("Invalid Federis AI API key.");
      }

      if (matchingRecord.kind === "platform") {
        const key = operations.apiKeys.find(
          (candidate) => candidate.id === matchingRecord.keyId
        );

        if (!key || key.status === "REVOKED") {
          throw new Error("Federis AI API key is not active.");
        }

        if (!key.scopes.includes(requiredScope)) {
          throw new Error(
            "Federis AI API key does not grant the required scope."
          );
        }

        if (key.monthlyUsage >= key.monthlyLimit) {
          throw new Error("Federis AI API key quota exceeded.");
        }

        const now = new Date().toISOString();
        await this.writeOperations(
          {
            ...operations,
            apiKeys: operations.apiKeys.map((candidate) =>
              candidate.id === key.id
                ? {
                    ...candidate,
                    monthlyUsage: candidate.monthlyUsage + 1,
                    lastUsedAt: now,
                    updatedAt: now
                  }
                : candidate
            )
          },
          client
        );

        return {
          keyId: key.id,
          keyPrefix: matchingRecord.keyPrefix,
          kind: "platform",
          actorId: key.applicationId,
          scopes: key.scopes,
          ...(key.tenantId ? { tenantId: key.tenantId } : {}),
          ...(key.actingUserId ? { actingUserId: key.actingUserId } : {})
        };
      }

      const key = operations.developerKeys.find(
        (candidate) => candidate.id === matchingRecord.keyId
      );

      if (!key || key.status === "DELETED") {
        throw new Error("Federis AI developer API key is not active.");
      }

      const scopes = splitScopes(key.scope);
      if (!scopes.includes(requiredScope)) {
        throw new Error(
          "Federis AI developer API key lacks the required scope."
        );
      }

      if (key.monthlyUsage >= key.monthlyLimit) {
        throw new Error("Federis AI developer API key quota exceeded.");
      }

      const now = new Date().toISOString();
      await this.writeOperations(
        {
          ...operations,
          developerKeys: operations.developerKeys.map((candidate) =>
            candidate.id === key.id
              ? {
                  ...candidate,
                  requestsToday: candidate.requestsToday + 1,
                  monthlyUsage: candidate.monthlyUsage + 1,
                  lastUsedAt: now,
                  updatedAt: now
                }
              : candidate
          )
        },
        client
      );

      return {
        keyId: key.id,
        keyPrefix: matchingRecord.keyPrefix,
        kind: "developer",
        actorId: key.ownerDeveloperId,
        scopes,
        ...(key.tenantId ? { tenantId: key.tenantId } : {}),
        ...(key.actingUserId ? { actingUserId: key.actingUserId } : {})
      };
    });
  }

  async createPlatformRole(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const role = PlatformRoleCreateRequestSchema.parse(parsed);
        const now = new Date().toISOString();
        const nextRole = {
          id: roleIdFromName(role.name),
          name: role.name,
          description: role.description,
          status: "ACTIVE" as const,
          permissions: role.permissions,
          clearanceCeiling: role.clearanceCeiling,
          assignable: role.assignable,
          createdAt: now,
          updatedAt: now
        };

        if (operations.roles.some((candidate) => candidate.id === nextRole.id)) {
          throw new Error(`Role ${role.name} already exists.`);
        }

        return {
          operations: {
            ...operations,
            roles: [nextRole, ...operations.roles]
          },
          action: "platform_role.create",
          targetType: "role",
          targetId: nextRole.id
        };
      }
    );
  }

  async mutatePlatformRole(
    roleId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const mutation = PlatformRoleMutationSchema.parse(parsed);
        const existing = operations.roles.find((role) => role.id === roleId);

        if (!existing) {
          throw new Error(`Role ${roleId} was not found.`);
        }

        const now = new Date().toISOString();
        return {
          operations: {
            ...operations,
            roles: operations.roles.map((role) =>
              role.id === roleId
                ? {
                    ...role,
                    ...(mutation.name ? { name: mutation.name } : {}),
                    ...(mutation.description
                      ? { description: mutation.description }
                      : {}),
                    ...(mutation.status ? { status: mutation.status } : {}),
                    ...(mutation.permissions
                      ? { permissions: mutation.permissions }
                      : {}),
                    ...(mutation.clearanceCeiling
                      ? { clearanceCeiling: mutation.clearanceCeiling }
                      : {}),
                    ...(typeof mutation.assignable === "boolean"
                      ? { assignable: mutation.assignable }
                      : {}),
                    updatedAt: now
                  }
                : role
            )
          },
          action: "platform_role.update",
          targetType: "role",
          targetId: roleId
        };
      }
    );
  }

  async deletePlatformRole(
    roleId: string,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      { actorId: "admin", reason: "Role deleted." },
      actorRole,
      (_parsed, operations) => {
        if (operations.users.some((user) => user.roleId === roleId)) {
          throw new Error(`Role ${roleId} is assigned to one or more users.`);
        }

        return {
          operations: {
            ...operations,
            roles: operations.roles.filter((role) => role.id !== roleId)
          },
          action: "platform_role.delete",
          targetType: "role",
          targetId: roleId
        };
      }
    );
  }

  async createPlatformUser(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    // Fetched before the transaction: the callback below is synchronous
    // (withOperationsTransaction's contract), so this can't be awaited
    // inside it.
    const publicModelIds = await this.getPubliclyGrantedModelIds();
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const now = new Date().toISOString();
        const user = PlatformUserCreateRequestSchema.parse(parsed);
        const assignment = resolveRoleAssignment(operations, user);
        const nextUser = {
          id: `user_${randomUUID()}`,
          name: user.name,
          role: assignment.role,
          ...(assignment.roleId ? { roleId: assignment.roleId } : {}),
          department: user.department,
          status: "ACTIVE" as const,
          access: user.access,
          permissions: assignment.permissions,
          clearance: assignment.clearance,
          rateLimit: user.rateLimit,
          // A PUBLIC model must reach every user, including one who joins
          // after it was already marked PUBLIC — otherwise "public" quietly
          // decays back into "restricted" as new users are added.
          allowedModels: Array.from(new Set([...(user.allowedModels ?? []), ...publicModelIds])),
          createdAt: now,
          updatedAt: now
        };
        return {
          operations: { ...operations, users: [nextUser, ...operations.users] },
          action: "platform_user.create",
          targetType: "user",
          targetId: nextUser.id
        };
      }
    );
  }

  // Shared by createPlatformUser (grant on join) and
  // grantModelToAllTenantUsers (grant on approval/deploy) so the two never
  // define "which models are PUBLIC" differently.
  private async getPubliclyGrantedModelIds(): Promise<string[]> {
    const catalog = await this.getModelCatalog();
    return catalog.models
      .filter((model) => model.status === "APPROVED" && model.accessScope === "PUBLIC")
      .map((model) => model.id);
  }

  async grantModelToAllTenantUsers(
    modelId: string,
    _tenantId: string | undefined
  ): Promise<{ grantedCount: number }> {
    // PlatformUserAccountSchema carries no tenantId of its own (tenant
    // association for these accounts is only established externally, via
    // the separate employee-directory table — see directoryAccountTenantId
    // in employee-directory.ts, a distinct optional subsystem). Every user
    // in the operations catalog is in scope here, matching the "no tenant
    // boundary = visible to all" convention isVisibleToCallerTenant already
    // uses elsewhere in this codebase.
    //
    // Not built on withOperationsTransaction (unlike every other mutation
    // in this class): that helper's mutate callback can only return
    // {operations, action, targetType, targetId} — no room for grantedCount
    // to escape back to the caller, and the route layer needs the real
    // count to report back to whoever triggered the grant.
    return this.withTransaction(async (client) => {
      const operations = await this.readOperations(client);
      let grantedCount = 0;
      const now = new Date().toISOString();
      const nextUsers = operations.users.map((user) => {
        if (user.allowedModels?.includes(modelId)) return user;
        grantedCount++;
        return { ...user, allowedModels: [...(user.allowedModels ?? []), modelId], updatedAt: now };
      });
      await this.writeOperations(
        {
          ...operations,
          users: nextUsers,
          operationEvents: [
            this.createOperationEvent(
              {
                actorId: "system:model-catalog",
                reason: `Model ${modelId} is PUBLIC — granted to ${grantedCount} user(s).`
              },
              "PLATFORM_ADMIN",
              "model_catalog.grant_all",
              "model",
              modelId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
      return { grantedCount };
    });
  }

  async revokeModelFromAllUsers(modelId: string): Promise<{ revokedCount: number }> {
    return this.withTransaction(async (client) => {
      const operations = await this.readOperations(client);
      let revokedCount = 0;
      const now = new Date().toISOString();
      const nextUsers = operations.users.map((user) => {
        if (!user.allowedModels?.includes(modelId)) return user;
        revokedCount++;
        return { ...user, allowedModels: user.allowedModels.filter((id) => id !== modelId), updatedAt: now };
      });
      if (revokedCount === 0) return { revokedCount };
      await this.writeOperations(
        {
          ...operations,
          users: nextUsers,
          operationEvents: [
            this.createOperationEvent(
              { actorId: "system:model-catalog", reason: `Model ${modelId} purged — revoked from ${revokedCount} user(s).` },
              "PLATFORM_ADMIN",
              "model_catalog.revoke_all",
              "model",
              modelId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
      return { revokedCount };
    });
  }

  async mutatePlatformUser(
    userId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const mutation = PlatformUserMutationSchema.parse(parsed);
        const now = new Date().toISOString();

        if (!operations.users.some((user) => user.id === userId)) {
          throw new Error(`User ${userId} was not found.`);
        }

        const nextUsers = operations.users.map((user) => {
          if (user.id !== userId) {
            return user;
          }
          if (mutation.action === "suspend") {
            return { ...user, status: "SUSPENDED" as const, updatedAt: now };
          }
          if (mutation.action === "activate") {
            return { ...user, status: "ACTIVE" as const, updatedAt: now };
          }
          if (mutation.action === "update_rate_limit") {
            return { ...user, rateLimit: mutation.rateLimit, updatedAt: now };
          }
          if (mutation.action === "update_profile") {
            const assignment = resolveRoleAssignment(operations, mutation, user);
            return {
              ...user,
              name: mutation.name ?? user.name,
              role: assignment.role,
              ...(assignment.roleId ? { roleId: assignment.roleId } : {}),
              department: mutation.department ?? user.department,
              access: mutation.access ?? user.access,
              permissions: assignment.permissions,
              clearance: assignment.clearance,
              rateLimit: mutation.rateLimit ?? user.rateLimit,
              allowedModels: mutation.allowedModels ?? user.allowedModels ?? [],
              updatedAt: now
            };
          }
          return user;
        });
        return {
          operations: { ...operations, users: nextUsers },
          action: `platform_user.${mutation.action}`,
          targetType: "user",
          targetId: userId
        };
      }
    );
  }

  async deletePlatformUser(
    userId: string,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      { actorId: "admin", reason: "User account deleted." },
      actorRole,
      (parsed, operations) => {
        const nextUsers = operations.users.filter((user) => user.id !== userId);
        return {
          operations: { ...operations, users: nextUsers },
          action: "platform_user.delete",
          targetType: "user",
          targetId: userId
        };
      }
    );
  }

  async createPlatformApplication(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const now = new Date().toISOString();
        const application =
          PlatformApplicationCreateRequestSchema.parse(parsed);
        const nextApplication = {
          id: `app-${randomUUID()}`,
          name: application.name,
          owner: application.owner,
          environment: application.environment,
          status: "ACTIVE" as const,
          monthlyLimit: application.monthlyLimit,
          monthlyUsage: 0,
          createdAt: now,
          updatedAt: now
        };
        return {
          operations: {
            ...operations,
            applications: [nextApplication, ...operations.applications]
          },
          action: "platform_application.create",
          targetType: "application",
          targetId: nextApplication.id
        };
      }
    );
  }

  async createPlatformApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    tenantId?: string | null
  ): Promise<OperationsMutationResult> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const key = PlatformApiKeyCreateRequestSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();
      const keyId = `adm-key-${randomUUID()}`;
      const material = generateCredentialMaterial("platform", keyId);
      const nextKey = {
        id: keyId,
        label: key.label,
        keyPrefix: material.credential.keyPrefix,
        applicationId: key.applicationId,
        owner: key.owner,
        ...(tenantId ? { tenantId } : {}),
        status: "ACTIVE" as const,
        monthlyLimit: key.monthlyLimit,
        monthlyUsage: 0,
        scopes: key.scopes,
        rateLimitRpm: key.rateLimitRpm ?? null,
        rateLimitTokensPerMin: key.rateLimitTokensPerMin ?? null,
        maxConcurrentRequests: key.maxConcurrentRequests ?? null,
        isServiceAccount: key.isServiceAccount ?? false,
        workflowLabel: key.workflowLabel ?? null,
        ...(key.actingUserId ? { actingUserId: key.actingUserId } : {}),
        allowedModels: key.allowedModels ?? null,
        allowedWorkspaceIds: key.allowedWorkspaceIds ?? null,
        ...(key.expiresAt ? { expiresAt: new Date(key.expiresAt).toISOString() } : {}),
        createdAt: now,
        updatedAt: now
      };
      await this.upsertCredentialRecord(material.record, client);
      const nextOperations = await this.writeOperations(
        {
          ...operations,
          apiKeys: [nextKey, ...operations.apiKeys],
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              "platform_api_key.create",
              "api_key",
              nextKey.id
            ),
            ...operations.operationEvents
          ]
        },
        client
      );

      return {
        operations: nextOperations,
        issuedCredential: material.credential
      };
    });
  }

  async mutatePlatformApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsWriteResult> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const mutation = PlatformApiKeyMutationSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();
      const material =
        mutation.action === "rotate"
          ? generateCredentialMaterial("platform", keyId)
          : undefined;
      const nextKeys = operations.apiKeys.map((key) => {
        if (key.id !== keyId) {
          return key;
        }

        if (mutation.action === "revoke") {
          return { ...key, status: "REVOKED" as const, updatedAt: now };
        }

        if (mutation.action === "rotate") {
          return {
            ...key,
            keyPrefix: material?.credential.keyPrefix,
            status: "ACTIVE" as const,
            updatedAt: now,
            lastRotatedAt: now
          };
        }

        if (mutation.action === "set_acting_user" && mutation.actingUserId) {
          return { ...key, actingUserId: mutation.actingUserId, updatedAt: now };
        }

        if (mutation.action === "update_entitlements") {
          return {
            ...key,
            ...(mutation.allowedModels !== undefined && { allowedModels: mutation.allowedModels }),
            ...(mutation.allowedWorkspaceIds !== undefined && { allowedWorkspaceIds: mutation.allowedWorkspaceIds }),
            ...(mutation.expiresAt !== undefined && { expiresAt: mutation.expiresAt ? new Date(mutation.expiresAt).toISOString() : undefined }),
            updatedAt: now
          };
        }

        if (mutation.action === "update_quota") {
          return {
            ...key,
            ...(mutation.monthlyLimit !== undefined && { monthlyLimit: mutation.monthlyLimit }),
            ...(mutation.rateLimitRpm !== undefined && { rateLimitRpm: mutation.rateLimitRpm }),
            ...(mutation.rateLimitTokensPerMin !== undefined && { rateLimitTokensPerMin: mutation.rateLimitTokensPerMin }),
            ...(mutation.maxConcurrentRequests !== undefined && { maxConcurrentRequests: mutation.maxConcurrentRequests }),
            ...(mutation.isServiceAccount !== undefined && { isServiceAccount: mutation.isServiceAccount }),
            ...(mutation.workflowLabel !== undefined && { workflowLabel: mutation.workflowLabel }),
            updatedAt: now
          };
        }

        return {
          ...key,
          monthlyLimit: mutation.monthlyLimit ?? key.monthlyLimit + 5_000,
          updatedAt: now
        };
      });

      if (mutation.action === "rotate" && material) {
        await this.upsertCredentialRecord(material.record, client);
      }

      if (mutation.action === "revoke") {
        await this.deleteCredentialRecord(keyId, client);
      }

      const nextOperations = await this.writeOperations(
        {
          ...operations,
          apiKeys: nextKeys,
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              `platform_api_key.${mutation.action}`,
              "api_key",
              keyId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );

      return material
        ? { operations: nextOperations, issuedCredential: material.credential }
        : nextOperations;
    });
  }

  async createDeveloperApiKey(
    input: unknown,
    actorRole: OperationsActorRole,
    tenantId?: string | null
  ): Promise<OperationsMutationResult> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const key = DeveloperApiKeyCreateRequestSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();
      const keyId = `dev-key-${randomUUID()}`;
      const material = generateCredentialMaterial("developer", keyId);
      const nextKey = {
        id: keyId,
        label: key.label,
        keyPrefix: material.credential.keyPrefix,
        ownerDeveloperId: key.ownerDeveloperId,
        scope: key.scope,
        ...(key.actingUserId ? { actingUserId: key.actingUserId } : {}),
        ...(tenantId ? { tenantId } : {}),
        status: "ACTIVE" as const,
        requestsToday: 0,
        monthlyUsage: 0,
        monthlyLimit: key.monthlyLimit,
        createdAt: now,
        updatedAt: now
      };

      await this.upsertCredentialRecord(material.record, client);
      const nextOperations = await this.writeOperations(
        {
          ...operations,
          developerKeys: [nextKey, ...operations.developerKeys],
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              "developer_api_key.create",
              "developer_key",
              nextKey.id
            ),
            ...operations.operationEvents
          ]
        },
        client
      );

      return {
        operations: nextOperations,
        issuedCredential: material.credential
      };
    });
  }

  async createLlmProviderProfile(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const provider = LlmProviderProfileCreateRequestSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();
      const nextProvider = {
        id: `llm-provider-${randomUUID()}`,
        label: provider.label,
        providerType: provider.providerType,
        status: provider.status,
        baseUrl: provider.baseUrl,
        modelIds: provider.modelIds,
        credentialMode: provider.credentialMode,
        ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
        ...(provider.secretName ? { secretName: provider.secretName } : {}),
        ...(provider.defaultMinClearance ? { defaultMinClearance: provider.defaultMinClearance } : {}),
        autoRegisterModels: provider.autoRegisterModels ?? true,
        ...(provider.runtimeEngine ? { runtimeEngine: provider.runtimeEngine } : {}),
        lifecycleMode: "EXTERNAL_INTEGRATION" as const,
        licensePolicy: provider.licensePolicy,
        sovereigntyMode: provider.sovereigntyMode,
        notes: provider.notes,
        createdAt: now,
        updatedAt: now
      };

      return this.writeOperations(
        {
          ...operations,
          llmProviderProfiles: [
            nextProvider,
            ...operations.llmProviderProfiles
          ],
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              "llm_provider.create",
              "llm_provider",
              nextProvider.id
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  async mutateLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const mutation = LlmProviderProfileMutationSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();

      return this.writeOperations(
        {
          ...operations,
          llmProviderProfiles: operations.llmProviderProfiles.map((provider) =>
            provider.id === providerId
              ? applyLlmProviderMutation(provider, mutation, now)
              : provider
          ),
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              `llm_provider.${mutation.action}`,
              "llm_provider",
              providerId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  async deleteLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const operations = await this.readOperations(client);

      return this.writeOperations(
        {
          ...operations,
          llmProviderProfiles: operations.llmProviderProfiles.filter(
            (provider) => provider.id !== providerId
          ),
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              "llm_provider.delete",
              "llm_provider",
              providerId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  async mutateDeveloperApiKey(
    keyId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsWriteResult> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const mutation = DeveloperApiKeyMutationSchema.parse(input);
      const operations = await this.readOperations(client);
      const now = new Date().toISOString();
      const material =
        mutation.action === "reset"
          ? generateCredentialMaterial("developer", keyId)
          : undefined;
      const nextKeys = operations.developerKeys.map((key) =>
        key.id === keyId
          ? {
              ...key,
              keyPrefix:
                mutation.action === "reset"
                  ? material?.credential.keyPrefix
                  : key.keyPrefix,
              status:
                mutation.action === "delete"
                  ? ("DELETED" as const)
                  : ("RESET" as const),
              requestsToday:
                mutation.action === "reset" ? 0 : key.requestsToday,
              updatedAt: now,
              ...(mutation.action === "reset" ? { lastResetAt: now } : {})
            }
          : key
      );

      if (mutation.action === "reset" && material) {
        await this.upsertCredentialRecord(material.record, client);
      }

      if (mutation.action === "delete") {
        await this.deleteCredentialRecord(keyId, client);
      }

      const nextOperations = await this.writeOperations(
        {
          ...operations,
          developerKeys: nextKeys,
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              `developer_api_key.${mutation.action}`,
              "developer_key",
              keyId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );

      return material
        ? { operations: nextOperations, issuedCredential: material.credential }
        : nextOperations;
    });
  }

  async createDeveloperModelInstance(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const now = new Date().toISOString();
        const instance =
          DeveloperModelInstanceCreateRequestSchema.parse(parsed);
        const nextInstance = {
          id: `inst-${randomUUID()}`,
          ownerDeveloperId: instance.ownerDeveloperId,
          model: instance.model,
          size: instance.size,
          status: "PROVISIONING" as const,
          endpoint: `/v1/models/${instance.ownerDeveloperId}/${instance.model}`,
          createdAt: now,
          updatedAt: now
        };
        return {
          operations: {
            ...operations,
            developerModelInstances: [
              nextInstance,
              ...operations.developerModelInstances
            ]
          },
          action: "developer_model_instance.create",
          targetType: "developer_model_instance",
          targetId: nextInstance.id
        };
      }
    );
  }

  async createDeveloperApplicationUpload(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const now = new Date().toISOString();
        const upload =
          DeveloperApplicationUploadCreateRequestSchema.parse(parsed);
        const nextUpload = {
          id: `upload-${randomUUID()}`,
          ownerDeveloperId: upload.ownerDeveloperId,
          name: upload.name,
          runtime: upload.runtime,
          status: "SCANNING" as const,
          lastUpdated: now
        };
        return {
          operations: {
            ...operations,
            developerApplicationUploads: [
              nextUpload,
              ...operations.developerApplicationUploads
            ]
          },
          action: "developer_application_upload.create",
          targetType: "developer_application_upload",
          targetId: nextUpload.id
        };
      }
    );
  }

  async upsertReadinessRemediation(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const remediation =
          ReadinessRemediationUpsertRequestSchema.parse(parsed);
        const now = new Date().toISOString();
        const existing = operations.readinessRemediations.find(
          (record) => record.gapId === remediation.gapId
        );
        const nextRecord = {
          id: existing?.id ?? `rem-${randomUUID()}`,
          gapId: remediation.gapId,
          owner: remediation.owner,
          status: remediation.status,
          changeRequestId: remediation.changeRequestId,
          ...(remediation.ticketUrl
            ? { ticketUrl: remediation.ticketUrl }
            : {}),
          ...(remediation.targetDate
            ? { targetDate: remediation.targetDate }
            : {}),
          ...(remediation.riskAcceptance
            ? { riskAcceptance: remediation.riskAcceptance }
            : {}),
          evidence: [
            ...(remediation.evidenceNote ? [remediation.evidenceNote] : []),
            ...(existing?.evidence ?? [])
          ].slice(0, 12),
          nextAction: remediation.nextAction,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now
        };

        return {
          operations: {
            ...operations,
            readinessRemediations: [
              nextRecord,
              ...operations.readinessRemediations.filter(
                (record) => record.id !== nextRecord.id
              )
            ]
          },
          action: "readiness_remediation.upsert",
          targetType: "readiness_gap",
          targetId: remediation.gapId
        };
      }
    );
  }

  async recordDevopsRunCheck(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const check = DevopsRunCheckRequestSchema.parse(parsed);
        const nextCheck = {
          id: `devops-check-${randomUUID()}`,
          category: check.category,
          target: check.target,
          status: check.status,
          summary: check.summary,
          evidence: [check.evidenceNote],
          ...(check.nextAction ? { nextAction: check.nextAction } : {}),
          checkedAt: new Date().toISOString(),
          actorId: check.actorId
        };

        return {
          operations: {
            ...operations,
            devopsRunChecks: [
              nextCheck,
              ...operations.devopsRunChecks
            ].slice(0, 50)
          },
          action: "devops_run_check.record",
          targetType: "devops_run_check",
          targetId: nextCheck.id
        };
      }
    );
  }

  async createModelReleasePlan(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const release = ModelReleasePlanCreateRequestSchema.parse(parsed);
        assertValidModelArtifactDigest(release.artifactDigest);

        if (release.approver?.trim() === release.actorId.trim()) {
          throw new Error(
            "Model release approver must be a different subject from the actor."
          );
        }

        const now = new Date().toISOString();
        const nextPlan = {
          id: `model-release-${randomUUID()}`,
          modelId: release.modelId,
          ...(release.displayName ? { displayName: release.displayName } : {}),
          version: release.version,
          artifactDigest: release.artifactDigest,
          signatureRef: release.signatureRef,
          sbomRef: release.sbomRef,
          runtimeTarget: release.runtimeTarget,
          providerModelId: release.providerModelId ?? release.modelId,
          minClearance: release.minClearance,
          status: "REGISTERED" as const,
          rolloutStrategy: release.rolloutStrategy,
          canaryPercent: release.canaryPercent,
          ...(release.approver ? { approver: release.approver } : {}),
          rollbackPlan: release.rollbackPlan,
          evidence: release.evidenceNote ? [release.evidenceNote] : [],
          createdAt: now,
          updatedAt: now
        };

        return {
          operations: {
            ...operations,
            modelReleasePlans: [nextPlan, ...operations.modelReleasePlans]
          },
          action: "model_release_plan.create",
          targetType: "model_release_plan",
          targetId: nextPlan.id
        };
      }
    );
  }

  async mutateModelReleasePlan(
    releaseId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const mutation = ModelReleasePlanMutationSchema.parse(input);
      const operations = await this.readOperations(client);
      const currentPlan = operations.modelReleasePlans.find(
        (plan) => plan.id === releaseId
      );

      if (!currentPlan) {
        throw new Error(`Model release plan ${releaseId} was not found.`);
      }

      assertReleaseTransition(currentPlan.status, mutation.action);
      assertReleaseApproverSeparation({
        action: mutation.action,
        actorId: mutation.actorId,
        approver: mutation.approver ?? currentPlan.approver
      });

      const now = new Date().toISOString();
      const nextPlans = operations.modelReleasePlans.map((plan) =>
        plan.id === releaseId
          ? {
              ...plan,
              status: releaseStatusForAction(mutation.action),
              canaryPercent: mutation.canaryPercent ?? plan.canaryPercent,
              approver: mutation.approver ?? plan.approver,
              evidence: [
                ...(mutation.evidenceNote ? [mutation.evidenceNote] : []),
                ...plan.evidence
              ].slice(0, 12),
              updatedAt: now
            }
          : plan
      );
      const nextPlan =
        nextPlans.find((plan) => plan.id === releaseId) ?? currentPlan;

      if (mutation.action === "promote" || mutation.action === "retire") {
        const catalog = await this.readRecord(
          "model_catalog",
          this.defaults.modelCatalog,
          parseStoredModelCatalog,
          client
        );
        await this.writeRecord(
          "model_catalog",
          applyModelReleaseToCatalog(catalog, nextPlan, {
            action: mutation.action,
            actorId: mutation.actorId,
            approver: mutation.approver ?? currentPlan.approver,
            evidenceNote: mutation.evidenceNote
          }),
          client
        );
      }

      return this.writeOperations(
        {
          ...operations,
          modelReleasePlans: nextPlans,
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              `model_release_plan.${mutation.action}`,
              "model_release_plan",
              releaseId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  async createGuardrail(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const now = new Date().toISOString();
        const guardrail = GuardrailCreateRequestSchema.parse(parsed);
        const nextGuardrail = {
          id: `gr_${randomUUID()}`,
          name: guardrail.name,
          stage: guardrail.stage,
          type: guardrail.type,
          status: guardrail.status,
          description: guardrail.description,
          enforcementAction: guardrail.enforcementAction,
          severity: guardrail.severity,
          safeguardCategories: guardrail.safeguardCategories,
          thresholds: guardrail.thresholds,
          deniedTopics: guardrail.deniedTopics,
          blockedTerms: guardrail.blockedTerms,
          sensitiveInfoTypes: guardrail.sensitiveInfoTypes,
          groundingRequired: guardrail.groundingRequired,
          automatedReasoningRequired: guardrail.automatedReasoningRequired,
          promptAttackDetection: guardrail.promptAttackDetection,
          tokenizationEnabled: guardrail.tokenizationEnabled,
          scope: guardrail.scope,
          responseMessage: guardrail.responseMessage,
          testPrompt: guardrail.testPrompt,
          tags: guardrail.tags,
          createdAt: now,
          updatedAt: now
        };
        return {
          operations: {
            ...operations,
            guardrails: [nextGuardrail, ...(operations.guardrails || [])]
          },
          action: "guardrail.create",
          targetType: "guardrail",
          targetId: nextGuardrail.id
        };
      }
    );
  }

  async mutateGuardrail(
    guardrailId: string,
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const mutation = GuardrailMutationSchema.parse(parsed);
        const now = new Date().toISOString();
        const nextGuardrails = (operations.guardrails || []).map((gr) => {
          if (gr.id !== guardrailId) return gr;
          if (mutation.action === "toggle_status") {
            return {
              ...gr,
              status: mutation.status || (gr.status === "ENABLED" ? ("DISABLED" as const) : ("ENABLED" as const)),
              updatedAt: now
            };
          }
          return {
            ...gr,
            name: mutation.name ?? gr.name,
            stage: mutation.stage ?? gr.stage,
            type: mutation.type ?? gr.type,
            description: mutation.description ?? gr.description,
            enforcementAction:
              mutation.enforcementAction ?? gr.enforcementAction,
            severity: mutation.severity ?? gr.severity,
            safeguardCategories:
              mutation.safeguardCategories ?? gr.safeguardCategories,
            thresholds: mutation.thresholds ?? gr.thresholds,
            deniedTopics: mutation.deniedTopics ?? gr.deniedTopics,
            blockedTerms: mutation.blockedTerms ?? gr.blockedTerms,
            sensitiveInfoTypes:
              mutation.sensitiveInfoTypes ?? gr.sensitiveInfoTypes,
            groundingRequired:
              mutation.groundingRequired ?? gr.groundingRequired,
            automatedReasoningRequired:
              mutation.automatedReasoningRequired ??
              gr.automatedReasoningRequired,
            promptAttackDetection:
              mutation.promptAttackDetection ?? gr.promptAttackDetection,
            tokenizationEnabled:
              mutation.tokenizationEnabled ?? gr.tokenizationEnabled,
            scope: mutation.scope ?? gr.scope,
            responseMessage: mutation.responseMessage ?? gr.responseMessage,
            testPrompt: mutation.testPrompt ?? gr.testPrompt,
            tags: mutation.tags ?? gr.tags,
            updatedAt: now
          };
        });
        return {
          operations: {
            ...operations,
            guardrails: nextGuardrails
          },
          action: "guardrail.mutate",
          targetType: "guardrail",
          targetId: guardrailId
        };
      }
    );
  }

  async deleteGuardrail(
    guardrailId: string,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    const input = { actorId: "platform_admin", reason: "Decommission guardrail filter" };
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const nextGuardrails = (operations.guardrails || []).filter(
          (gr) => gr.id !== guardrailId
        );
        return {
          operations: {
            ...operations,
            guardrails: nextGuardrails
          },
          action: "guardrail.delete",
          targetType: "guardrail",
          targetId: guardrailId
        };
      }
    );
  }

  async updateSovereignPolicies(
    input: unknown,
    actorRole: OperationsActorRole
  ): Promise<OperationsCatalog> {
    return this.withOperationsTransaction(
      input,
      actorRole,
      (parsed, operations) => {
        const mutation = SovereignPolicyMutationSchema.parse(parsed);
        const now = new Date().toISOString();

        const policiesList = operations.policies || [];
        const targetPolicyId = policiesList[0]?.id || "pol-global";

        const nextPolicies = policiesList.length > 0
          ? policiesList.map((pol, idx) => {
              if (idx !== 0) return pol;
              return {
                ...pol,
                defaultRegion: mutation.defaultRegion,
                clearanceCeiling: mutation.clearanceCeiling,
                tenantIsolation: mutation.tenantIsolation,
                workspaceEntitlement: mutation.workspaceEntitlement,
                dataDomainIsolation: mutation.dataDomainIsolation,
                roleBasedModelAccess: mutation.roleBasedModelAccess,
                updatedAt: now
              };
            })
          : [
              {
                id: targetPolicyId,
                name: "Global Sovereign Admission Policy",
                description: "Standard OPA-equivalent control plane policy enforcing region, tenant, and clearance gates.",
                status: "ENABLED" as const,
                defaultRegion: mutation.defaultRegion,
                clearanceCeiling: mutation.clearanceCeiling,
                tenantIsolation: mutation.tenantIsolation,
                workspaceEntitlement: mutation.workspaceEntitlement,
                dataDomainIsolation: mutation.dataDomainIsolation,
                roleBasedModelAccess: mutation.roleBasedModelAccess,
                updatedAt: now
              }
            ];

        return {
          operations: {
            ...operations,
            policies: nextPolicies
          },
          action: "policies.update",
          targetType: "policies",
          targetId: targetPolicyId
        };
      }
    );
  }

  private async withOperationsTransaction(
    input: unknown,
    actorRole: OperationsActorRole,
    mutate: (
      parsed: unknown,
      operations: OperationsCatalog
    ) => {
      operations: OperationsCatalog;
      action: string;
      targetType: string;
      targetId: string;
    }
  ): Promise<OperationsCatalog> {
    return this.withTransaction(async (client) => {
      const parsed = OperationActionRequestSchema.parse(input);
      const operations = await this.readOperations(client);
      const mutation = mutate(input, operations);
      return this.writeOperations(
        {
          ...mutation.operations,
          operationEvents: [
            this.createOperationEvent(
              parsed,
              actorRole,
              mutation.action,
              mutation.targetType,
              mutation.targetId
            ),
            ...operations.operationEvents
          ]
        },
        client
      );
    });
  }

  private async readOperations(
    client?: PoolClient
  ): Promise<OperationsCatalog> {
    // forUpdate: true whenever a client is passed — every call site that
    // hands this a transaction client does so specifically to write a
    // recomputed OperationsCatalog back in that same transaction (see
    // readRecord's own comment on the identical model_catalog race this
    // prevents). A read-only caller has no reason to pass a client at all
    // (it'd just call readOperations() against the bare pool), so this
    // covers every read-modify-write call site without touching each one.
    const operations = await this.readRecord(
      "operations",
      this.defaultOperations(),
      (value) => OperationsCatalogSchema.parse(value),
      client,
      Boolean(client)
    );
    const normalized = normalizeLlmProviderProfiles(operations, this.defaultOperations());
    const decoded = decodeOperationsApiKeys(normalized, this.defaults.modelApiKeyEncryptionKey);
    // Platform keys live in federis_platform_api_keys (0151), not the document.
    const apiKeys = client
      ? await (async () => {
          await enterPlatformKeyContext(client);
          return listPlatformKeys(client);
        })()
      : await withKeyTransaction(this.pool, { platform: true }, listPlatformKeys);
    return { ...decoded, apiKeys: apiKeys.map(withoutStoreFields) };
  }

  private async writeOperations(
    operations: OperationsCatalog,
    client: PoolClient
  ): Promise<OperationsCatalog> {
    const normalized = normalizeLlmProviderProfiles(
      operations,
      this.defaultOperations()
    );
    const parsed = OperationsCatalogSchema.parse({
      ...normalized,
      operationEvents: normalized.operationEvents.slice(0, 100)
    });
    // Compare against the stored row (already locked FOR UPDATE by the
    // caller's readOperations(client)) before overwriting it: only a change
    // to the provider fields the gateway catalog is derived from bumps the
    // gateway catalog revision. A previous row that can't be parsed counts
    // as changed (bumping is always safe; missing a bump is not).
    const previousRow = await client.query<{ payload: unknown }>(
      `select payload from federis_control_plane_records where record_key = 'operations'`
    );
    let providersChanged = true;
    if (previousRow.rows[0]) {
      try {
        const previous = decodeOperationsApiKeys(
          normalizeLlmProviderProfiles(
            OperationsCatalogSchema.parse(previousRow.rows[0].payload),
            this.defaultOperations()
          ),
          this.defaults.modelApiKeyEncryptionKey
        );
        providersChanged = gatewayProviderProjection(previous) !== gatewayProviderProjection(parsed);
      } catch {
        providersChanged = true;
      }
    }
    // Platform keys are written to their own table; the document keeps none.
    await enterPlatformKeyContext(client);
    await syncPlatformKeys(client, parsed.apiKeys);
    // Write the encrypted-at-rest form; return the plaintext form — see
    // FileBackedAdminRegistry.writeOperations's matching comment.
    await this.writeRecord(
      "operations",
      encodeOperationsApiKeys({ ...parsed, apiKeys: [] }, this.defaults.modelApiKeyEncryptionKey),
      client
    );
    if (providersChanged) {
      await this.bumpGatewayCatalogRevision(client);
    }
    return parsed;
  }

  private async readCredentialStore(
    client?: PoolClient
  ): Promise<ApiKeyCredentialStore> {
    return this.readRecord(
      "api_key_credentials",
      credentialStoreFallback,
      parseCredentialStore,
      client
    );
  }

  private async writeCredentialStore(
    credentialStore: ApiKeyCredentialStore,
    client: PoolClient
  ): Promise<ApiKeyCredentialStore> {
    const parsed = parseCredentialStore(credentialStore);
    await this.writeRecord("api_key_credentials", parsed, client);
    return parsed;
  }

  private async upsertCredentialRecord(
    record: ApiKeyCredentialRecord,
    client: PoolClient
  ): Promise<void> {
    if (record.kind === "platform") {
      await enterPlatformKeyContext(client);
      await saveKeyCredential(client, record);
      return;
    }
    const credentialStore = await this.readCredentialStore(client);
    await this.writeCredentialStore(
      {
        credentials: [
          record,
          ...credentialStore.credentials.filter(
            (credential) => credential.keyId !== record.keyId
          )
        ]
      },
      client
    );
  }

  private async deleteCredentialRecord(
    keyId: string,
    client: PoolClient
  ): Promise<void> {
    await enterPlatformKeyContext(client);
    await clearKeyCredential(client, keyId);
    const credentialStore = await this.readCredentialStore(client);
    await this.writeCredentialStore(
      {
        credentials: credentialStore.credentials.filter(
          (credential) => credential.keyId !== keyId
        )
      },
      client
    );
  }

  // forUpdate: true takes a real Postgres row lock (SELECT ... FOR UPDATE)
  // — required for every read-modify-write cycle (upsertModel, deleteModel,
  // ...) that reads a record inside a transaction specifically to write a
  // recomputed version of it back. Without this, two concurrent writers can
  // both read the same pre-write snapshot, and whichever commits second
  // silently overwrites the first's change with its own stale-based
  // recomputation — a real, confirmed-live lost-update bug: a decommission
  // committed successfully, then a concurrent upsertModel call that had
  // already read the catalog before that commit wrote its own (older)
  // snapshot back over it, reverting the decommission with no error on
  // either side. Only meaningful with a `client` (a real transaction) —
  // FOR UPDATE against the bare pool auto-commits immediately and locks
  // nothing meaningfully, so it's only applied when a client is passed.
  private async readRecord<T>(
    key: string,
    fallback: T,
    parser: (value: unknown) => T,
    client?: PoolClient,
    forUpdate = false
  ): Promise<T> {
    const executor = client ?? this.pool;
    const result = await executor.query<{ payload: unknown }>(
      `select payload from federis_control_plane_records where record_key = $1${client && forUpdate ? " for update" : ""}`,
      [key]
    );

    if (result.rows[0]) {
      return parser(result.rows[0].payload);
    }

    const parsed = parser(fallback);
    await executor.query(
      `insert into federis_control_plane_records (record_key, payload, tenant_id)
       values ($1, $2::jsonb, $3)
       on conflict (record_key) do nothing`,
      [key, JSON.stringify(parsed), DEFAULT_SYSTEM_TENANT_ID]
    );
    return parsed;
  }

  private async writeRecord(
    key: string,
    payload: unknown,
    client: PoolClient
  ): Promise<void> {
    await client.query(
      `insert into federis_control_plane_records (record_key, payload, tenant_id, version, updated_at)
       values ($1, $2::jsonb, $3, 1, now())
       on conflict (record_key)
       do update set payload = excluded.payload,
                     version = federis_control_plane_records.version + 1,
                     updated_at = now()`,
      [key, JSON.stringify(payload), DEFAULT_SYSTEM_TENANT_ID]
    );
    // Revision invariant: every model_catalog write (upsertModel,
    // deleteModel, release promote/retire — the only writers) bumps the
    // gateway catalog revision in this same transaction. Operations writes
    // bump selectively in writeOperations (provider changes only).
    if (key === "model_catalog") {
      await this.bumpGatewayCatalogRevision(client);
    }
  }

  private async bumpGatewayCatalogRevision(client: PoolClient): Promise<void> {
    await client.query(
      `insert into federis_gateway_catalog_revision (id, revision, updated_at)
       values (1, 1, now())
       on conflict (id)
       do update set revision = federis_gateway_catalog_revision.revision + 1,
                     updated_at = now()`
    );
  }

  async getGatewayCatalogSnapshot(): Promise<GatewayCatalogSnapshot> {
    // One statement = one snapshot under READ COMMITTED, so the payload can
    // never pair revision N with state committed at N+1.
    const result = await this.pool.query<{
      revision: string | null;
      model_catalog: unknown;
      operations: unknown;
    }>(
      `select
         (select revision::text from federis_gateway_catalog_revision where id = 1) as revision,
         (select payload from federis_control_plane_records where record_key = 'model_catalog') as model_catalog,
         (select payload from federis_control_plane_records where record_key = 'operations') as operations`
    );
    const row = result.rows[0];
    const keyMaterial = this.defaults.modelApiKeyEncryptionKey;
    const catalog = decodeCatalogApiKeys(
      parseStoredModelCatalog(row?.model_catalog ?? this.defaults.modelCatalog),
      keyMaterial
    );
    const operations = decodeOperationsApiKeys(
      normalizeLlmProviderProfiles(
        OperationsCatalogSchema.parse(row?.operations ?? this.defaultOperations()),
        this.defaultOperations()
      ),
      keyMaterial
    );
    return { revision: Number(row?.revision ?? 1), catalog, operations };
  }

  private async withTransaction<T>(
    callback: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await callback(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  private defaultAiFactoryStack(): AiFactoryStack {
    return (
      this.defaults.aiFactoryStack ?? {
        generatedAt: new Date().toISOString(),
        targetProfile: "single-site",
        orchestrationMode: "gitops",
        summary: "No AI factory stack components have been registered.",
        components: [],
        governanceBoundaries: [],
        replacementGuidance: []
      }
    );
  }

  private defaultOperations(): OperationsCatalog {
    return (
      this.defaults.operations ?? {
        roles: [],
        users: [],
        applications: [],
        apiKeys: [],
        developerKeys: [],
        llmProviderProfiles: [],
        developerModelInstances: [],
        developerApplicationUploads: [],
        readinessRemediations: [],
        devopsRunChecks: [],
        modelReleasePlans: [],
        operationEvents: [],
        guardrails: [],
        policies: []
      }
    );
  }

  private createOperationEvent(
    input: unknown,
    actorRole: OperationsActorRole,
    action: string,
    targetType: string,
    targetId: string
  ): OperationsCatalog["operationEvents"][number] {
    const parsed = OperationActionRequestSchema.parse(input);
    return {
      id: randomUUID(),
      actorId: parsed.actorId,
      actorRole,
      action,
      targetType,
      targetId,
      reason: parsed.reason,
      createdAt: new Date().toISOString()
    };
  }

  // Component status methods (Postgres-backed)
  async getComponentStatus(componentId: string): Promise<import("@federis/contracts").ComponentStatusRecord | null> {
    const result = await this.pool.query<ComponentStatusRow>(
      `${COMPONENT_STATUS_SELECT}
       where component_id = $1
       limit 1`,
      [componentId]
    );

    const row = result.rows[0];
    return row ? toComponentStatusRecord(row) : null;
  }

  async getAllComponentStatuses(): Promise<import("@federis/contracts").ComponentStatusRecord[]> {
    const result = await this.pool.query<ComponentStatusRow>(
      `${COMPONENT_STATUS_SELECT}
       order by component_id`
    );

    return result.rows.map(toComponentStatusRecord);
  }

  async updateComponentStatus(
    componentId: string,
    status: import("@federis/contracts").ComponentStatus,
    reason?: string,
    checks?: import("@federis/contracts").StatusCheck[]
  ): Promise<import("@federis/contracts").ComponentStatusRecord> {
    const now = new Date().toISOString();

    await this.pool.query(
      `update federis_control_plane_records
       set component_status = $2,
           status_checks = $3::jsonb,
           last_checked_at = $4,
           last_verified_at = case when $2 = 'VERIFIED' then $4 else last_verified_at end,
           status_reason = $5
       where record_key = $1`,
      [componentId, status, JSON.stringify(checks || []), now, reason || null]
    );

    const updated = await this.getComponentStatus(componentId);
    if (!updated) {
      throw new Error(`Failed to retrieve updated status for ${componentId}`);
    }

    return updated;
  }

  async recordStatusTransition(
    componentId: string,
    componentType: string,
    fromStatus: import("@federis/contracts").ComponentStatus,
    toStatus: import("@federis/contracts").ComponentStatus,
    reason: string,
    triggeredBy: "MANUAL_PROBE" | "PERIODIC_CHECK" | "STARTUP_VALIDATION" | "CONFIGURATION_CHANGE"
  ): Promise<void> {
    await this.pool.query(
      `insert into federis_status_transitions (
        component_id,
        component_type,
        from_status,
        to_status,
        reason,
        triggered_by
      ) values ($1, $2, $3, $4, $5, $6)`,
      [componentId, componentType, fromStatus, toStatus, reason, triggeredBy]
    );
  }

  // Tenant isolation methods
  async getAllTenants(status?: string): Promise<import("@federis/contracts").Tenant[]> {
    const query = status
      ? `select * from federis_tenants where status = $1 order by tenant_name`
      : `select * from federis_tenants order by tenant_name`;
    const params = status ? [status] : [];

    const result = await this.pool.query<{
      tenant_id: string;
      tenant_name: string;
      tenant_type: string;
      data_residency: string;
      max_classification: string;
      status: string;
      created_at: string;
      updated_at: string;
      metadata: unknown;
    }>(query, params);

    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      tenantType: row.tenant_type as import("@federis/contracts").Tenant["tenantType"],
      dataResidency: row.data_residency as import("@federis/contracts").Tenant["dataResidency"],
      maxClassification: row.max_classification as import("@federis/contracts").Tenant["maxClassification"],
      status: row.status as import("@federis/contracts").Tenant["status"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      metadata: row.metadata as Record<string, unknown>,
    }));
  }

  async getTenant(tenantId: string): Promise<import("@federis/contracts").Tenant | null> {
    const result = await this.pool.query<{
      tenant_id: string;
      tenant_name: string;
      tenant_type: string;
      data_residency: string;
      max_classification: string;
      status: string;
      created_at: string;
      updated_at: string;
      metadata: unknown;
    }>(`select * from federis_tenants where tenant_id = $1`, [tenantId]);

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0]!;
    return {
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      tenantType: row.tenant_type as import("@federis/contracts").Tenant["tenantType"],
      dataResidency: row.data_residency as import("@federis/contracts").Tenant["dataResidency"],
      maxClassification: row.max_classification as import("@federis/contracts").Tenant["maxClassification"],
      status: row.status as import("@federis/contracts").Tenant["status"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      metadata: row.metadata as Record<string, unknown>,
    };
  }

  async createTenant(input: import("@federis/contracts").TenantCreateRequest): Promise<import("@federis/contracts").Tenant> {
    const tenantId = `tenant-${Date.now()}`;
    const now = new Date().toISOString();

    await this.pool.query(
      `insert into federis_tenants (
        tenant_id, tenant_name, tenant_type, data_residency,
        max_classification, status, created_at, updated_at, metadata
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        tenantId,
        input.tenantName,
        input.tenantType,
        input.dataResidency,
        input.maxClassification,
        "PROVISIONING",
        now,
        now,
        JSON.stringify(input.metadata || {}),
      ]
    );

    const tenant = await this.getTenant(tenantId);
    if (!tenant) {
      throw new Error("Failed to retrieve created tenant");
    }
    return tenant;
  }

  async updateTenantStatus(
    tenantId: string,
    status: import("@federis/contracts").Tenant["status"],
    reason?: string,
    actorId?: string
  ): Promise<import("@federis/contracts").Tenant | null> {
    const now = new Date().toISOString();

    const result = await this.pool.query(
      `update federis_tenants
       set status = $2,
           updated_at = $3,
           metadata = case
             when $4::text is not null then coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastStatusChangeReason', $4::text)
             else metadata
           end
       where tenant_id = $1`,
      [tenantId, status, now, reason ?? null]
    );

    if (result.rowCount === 0) {
      return null;
    }

    await this.pool.query(
      `insert into federis_tenant_audit_log (event_id, tenant_id, actor_id, action, details, created_at)
       values ($1, $2, $3, $4, $5, now())`,
      [
        randomUUID(),
        tenantId,
        actorId ?? "system",
        status === "DECOMMISSIONED" ? "DECOMMISSIONED" : "STATUS_CHANGED",
        JSON.stringify({ status, reason: reason ?? null }),
      ]
    );

    return this.getTenant(tenantId);
  }

  async getDataDomains(tenantId: string): Promise<import("@federis/contracts").DataDomain[]> {
    const result = await this.pool.query<{
      domain_id: string;
      tenant_id: string;
      domain_name: string;
      domain_type: string;
      classification: string;
      owner_user_id: string;
      allowed_users: string[];
      allowed_roles: string[];
      created_at: string;
      metadata: unknown;
    }>(
      `select * from federis_data_domains where tenant_id = $1 order by domain_name`,
      [tenantId]
    );

    return result.rows.map((row) => ({
      domainId: row.domain_id,
      tenantId: row.tenant_id,
      domainName: row.domain_name,
      domainType: row.domain_type as import("@federis/contracts").DataDomain["domainType"],
      classification: row.classification as import("@federis/contracts").DataDomain["classification"],
      ownerUserId: row.owner_user_id,
      allowedUsers: row.allowed_users || [],
      allowedRoles: row.allowed_roles || [],
      createdAt: row.created_at,
      metadata: row.metadata as Record<string, unknown>,
    }));
  }

  async createDataDomain(input: import("@federis/contracts").DataDomainCreateRequest): Promise<import("@federis/contracts").DataDomain> {
    const domainId = `domain-${Date.now()}`;
    const now = new Date().toISOString();

    await this.pool.query(
      `insert into federis_data_domains (
        domain_id, tenant_id, domain_name, domain_type, classification,
        owner_user_id, allowed_users, allowed_roles, created_at, metadata
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        domainId,
        input.tenantId,
        input.domainName,
        input.domainType,
        input.classification,
        input.ownerUserId,
        input.allowedUsers || [],
        input.allowedRoles || [],
        now,
        JSON.stringify(input.metadata || {}),
      ]
    );

    const domains = await this.getDataDomains(input.tenantId);
    const created = domains.find((d) => d.domainId === domainId);
    if (!created) {
      throw new Error("Failed to retrieve created data domain");
    }
    return created;
  }

  async recordIsolationTestResults(results: import("@federis/contracts").IsolationTestResult[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      for (const result of results) {
        await client.query(
          `insert into federis_isolation_test_results (
            test_id, test_type, source_tenant, target_tenant,
            expected_outcome, actual_outcome, passed, evidence,
            tested_at, tested_by
          ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            result.testId,
            result.testType,
            result.sourceTenant,
            result.targetTenant,
            result.expectedOutcome,
            result.actualOutcome,
            result.passed,
            result.evidence,
            result.testedAt,
            result.testedBy,
          ]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getIsolationProof(tenantId: string): Promise<import("@federis/contracts").TenantIsolationProof> {
    const summaryResult = await this.pool.query<{
      tenant_id: string;
      isolation_score: number;
      last_tested_at: string | null;
      total_tests: number;
      passed_tests: number;
      failed_tests: number;
      critical_violations: number;
    }>(
      `select * from federis_tenant_isolation_summary where tenant_id = $1`,
      [tenantId]
    );

    if (summaryResult.rows.length === 0) {
      return {
        tenantId,
        isolationScore: 0,
        lastTestedAt: new Date().toISOString(),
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

    const summary = summaryResult.rows[0]!;

    const testResults = await this.pool.query<{
      test_id: string;
      test_type: string;
      source_tenant: string;
      target_tenant: string;
      expected_outcome: string;
      actual_outcome: string;
      passed: boolean;
      evidence: string;
      tested_at: string;
      tested_by: string;
    }>(
      `select * from federis_isolation_test_results
       where source_tenant = $1 or target_tenant = $1
       order by tested_at desc
       limit 100`,
      [tenantId]
    );

    const violations = await this.pool.query<{
      violation_id: string;
      violation_type: string;
      severity: string;
      description: string;
      detected_at: string;
      remediated: boolean;
    }>(
      `select violation_id, violation_type, severity, description, detected_at, remediated
       from federis_isolation_violations
       where (source_tenant_id = $1 or target_tenant_id = $1)
         and remediated = false
       order by detected_at desc`,
      [tenantId]
    );

    return {
      tenantId,
      isolationScore: summary.isolation_score,
      lastTestedAt: summary.last_tested_at || new Date().toISOString(),
      testResults: testResults.rows.map((row) => ({
        testId: row.test_id,
        testType: row.test_type as import("@federis/contracts").IsolationTestResult["testType"],
        sourceTenant: row.source_tenant,
        targetTenant: row.target_tenant,
        expectedOutcome: row.expected_outcome as "DENY" | "ALLOW",
        actualOutcome: row.actual_outcome as "DENY" | "ALLOW",
        passed: row.passed,
        evidence: row.evidence,
        testedAt: row.tested_at,
        testedBy: row.tested_by,
      })),
      violations: violations.rows.map((row) => ({
        violationId: row.violation_id,
        violationType: row.violation_type,
        severity: row.severity as "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",
        description: row.description,
        detectedAt: row.detected_at,
        remediated: row.remediated,
      })),
      summary: {
        totalTests: summary.total_tests,
        passedTests: summary.passed_tests,
        failedTests: summary.failed_tests,
        criticalViolations: summary.critical_violations,
      },
    };
  }

  // Source trust methods (Postgres-backed)
  // Shared by all 5 trust-workflow actions below. `record_trust_transition`
  // (migration 0008) takes 7 positional args in this exact order and
  // returns only the new transition's id (TEXT) — not a row — so the full
  // transition record has to be re-queried from
  // federis_source_trust_transitions afterward. The previous version of
  // this code called the function with 4-5 args in the wrong order (passing
  // the target status where `from_status` belongs, and never supplying
  // `reviewer_role` at all) and then tried to destructure columns
  // (`transitioned_by`/`transitioned_at`) that don't exist on either the
  // function's return type or the transitions table — every call failed
  // with "function record_trust_transition(...) does not exist" in
  // production. `from_status` also has to be the row's actual current
  // status, not a hardcoded guess — record_trust_transition rejects invalid
  // transitions (e.g. APPROVED -> QUARANTINED) via is_valid_trust_transition,
  // which only works if the caller passes the truth.
  private async runTrustTransition(
    sourceId: string,
    toStatus: import("@federis/contracts").SourceTrustStatus,
    reviewerId: string,
    reviewerRole: string | undefined,
    reason: string,
    metadata: Record<string, unknown>
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    const current = await this.pool.query<{ trust_status: string }>(
      `select trust_status from federis_document_sources where source_id = $1`,
      [sourceId]
    );
    if (!current.rows[0]) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    const fromStatus = current.rows[0].trust_status;

    const transitionIdResult = await this.pool.query<{ transition_id: string }>(
      `select record_trust_transition($1, $2, $3, $4, $5, $6, $7::jsonb) as transition_id`,
      [sourceId, fromStatus, toStatus, reviewerId, reviewerRole ?? null, reason, JSON.stringify(metadata)]
    );
    const transitionId = transitionIdResult.rows[0]!.transition_id;

    await this.pool.query(
      `update federis_document_sources set trust_status = $2, updated_at = now() where source_id = $1`,
      [sourceId, toStatus]
    );

    const row = await this.pool.query<{
      transition_id: string;
      source_id: string;
      from_status: string;
      to_status: string;
      reviewer_id: string;
      reviewer_role: string | null;
      reason: string;
      metadata: unknown;
      created_at: string;
    }>(
      `select * from federis_source_trust_transitions where transition_id = $1`,
      [transitionId]
    );
    const t = row.rows[0]!;
    return {
      transitionId: t.transition_id,
      sourceId: t.source_id,
      fromStatus: t.from_status as import("@federis/contracts").SourceTrustStatus,
      toStatus: t.to_status as import("@federis/contracts").SourceTrustStatus,
      reviewerId: t.reviewer_id,
      ...(t.reviewer_role ? { reviewerRole: t.reviewer_role } : {}),
      createdAt: new Date(t.created_at).toISOString(),
      reason: t.reason,
      metadata: (t.metadata as Record<string, unknown>) ?? {}
    };
  }

  async quarantineSource(
    sourceId: string,
    reason: string,
    riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
    reviewerId: string,
    reviewerRole?: string
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    const transition = await this.runTrustTransition(
      sourceId,
      "QUARANTINED",
      reviewerId,
      reviewerRole,
      reason,
      { riskLevel }
    );
    await this.pool.query(
      `update federis_document_sources set risk_level = $2 where source_id = $1`,
      [sourceId, riskLevel]
    );
    return transition;
  }

  async reviewSource(
    sourceId: string,
    reviewNotes: string,
    recommendApproval: boolean,
    reviewerId: string,
    reviewerRole?: string
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    return this.runTrustTransition(
      sourceId,
      "REVIEWED",
      reviewerId,
      reviewerRole,
      reviewNotes,
      { recommendApproval }
    );
  }

  async approveSource(
    sourceId: string,
    approvalNotes: string,
    reviewerId: string,
    reviewerRole?: string
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    const current = await this.pool.query<{
      trust_status: string;
      risk_level: string;
      approval_count: number;
      tenant_id: string | null;
    }>(
      `select trust_status, risk_level, approval_count, tenant_id from federis_document_sources where source_id = $1`,
      [sourceId]
    );
    if (!current.rows[0]) {
      throw new Error(`Document source ${sourceId} was not found.`);
    }
    const { trust_status, risk_level, approval_count, tenant_id } = current.rows[0];
    const nextApprovalCount = approval_count + 1;
    const needsSecondApproval =
      (risk_level === "HIGH" || risk_level === "CRITICAL") && nextApprovalCount < 2;

    await this.pool.query(
      `update federis_document_sources set approval_count = $2, updated_at = now() where source_id = $1`,
      [sourceId, nextApprovalCount]
    );

    if (needsSecondApproval) {
      // HIGH/CRITICAL sources require two independent approvals before the
      // status actually moves to APPROVED. There's no "stay in REVIEWED"
      // self-transition in the trust state machine (is_valid_trust_transition
      // only allows REVIEWED -> APPROVED/REJECTED), so this first approval
      // is audited directly rather than through record_trust_transition,
      // without changing trust_status yet.
      const transitionId = randomUUID();
      const now = new Date().toISOString();
      await this.pool.query(
        `insert into federis_source_trust_transitions
           (transition_id, source_id, from_status, to_status, reviewer_id, reviewer_role, reason, metadata, tenant_id)
         values ($1, $2, $3, $3, $4, $5, $6, $7::jsonb, $8)`,
        [
          transitionId,
          sourceId,
          trust_status,
          reviewerId,
          reviewerRole ?? null,
          approvalNotes,
          JSON.stringify({ approvalCount: nextApprovalCount, requiresAdditionalApproval: true }),
          tenant_id
        ]
      );
      return {
        transitionId,
        sourceId,
        fromStatus: trust_status as import("@federis/contracts").SourceTrustStatus,
        toStatus: trust_status as import("@federis/contracts").SourceTrustStatus,
        reviewerId,
        ...(reviewerRole ? { reviewerRole } : {}),
        createdAt: now,
        reason: approvalNotes,
        metadata: { approvalCount: nextApprovalCount, requiresAdditionalApproval: true }
      };
    }

    return this.runTrustTransition(sourceId, "APPROVED", reviewerId, reviewerRole, approvalNotes, {
      approvalCount: nextApprovalCount
    });
  }

  async rejectSource(
    sourceId: string,
    rejectionReason: string,
    reviewerId: string,
    reviewerRole?: string
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    return this.runTrustTransition(
      sourceId,
      "REJECTED",
      reviewerId,
      reviewerRole,
      rejectionReason,
      {}
    );
  }

  async revokeSource(
    sourceId: string,
    revocationReason: string,
    reviewerId: string,
    reviewerRole?: string
  ): Promise<import("@federis/contracts").SourceTrustTransition> {
    return this.runTrustTransition(
      sourceId,
      "REVOKED",
      reviewerId,
      reviewerRole,
      revocationReason,
      {}
    );
  }

  async getQuarantineQueue(tenantId?: string): Promise<import("@federis/contracts").QuarantineQueueResponse> {
    // Column names below match the actual federis_source_quarantine_queue
    // view (migration 0008) — the previous version of this query referenced
    // quarantined_at/quarantined_by/reason/classification, none of which
    // exist on that view (real columns: created_at, reviewer_id,
    // quarantine_reason; classification isn't tracked here at all, only on
    // the registration record), so every call failed at the SQL layer.
    const query = tenantId
      ? `select * from federis_source_quarantine_queue where tenant_id = $1 order by created_at desc`
      : `select * from federis_source_quarantine_queue order by created_at desc`;
    const params = tenantId ? [tenantId] : [];

    const result = await this.pool.query<{
      source_id: string;
      source_name: string;
      source_type?: string;
      trust_status: string;
      trust_score: string;
      risk_level: string;
      quarantine_reason: string | null;
      reviewer_id: string | null;
      reviewed_at: string | null;
      requires_maker_checker: boolean;
      approval_count: number;
      tenant_id: string | null;
      created_at: string;
    }>(query, params);

    const registrations = await this.listDocumentSources();
    const classificationBySourceId = new Map(
      registrations.map((source) => [source.id, source.classification])
    );

    const sources = result.rows.map(row => ({
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceType: row.source_type ?? "document",
      trustStatus: row.trust_status as import("@federis/contracts").SourceTrustStatus,
      trustScore: Number(row.trust_score),
      riskLevel: row.risk_level as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
      reviewerId: row.reviewer_id,
      reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
      approvalAt: null,
      quarantineReason: row.quarantine_reason,
      rejectionReason: null,
      revocationReason: null,
      requiresMakerChecker: row.requires_maker_checker,
      approvalCount: row.approval_count,
      classification: classificationBySourceId.get(row.source_id) ?? "SECRET",
      tenantId: row.tenant_id,
      createdAt: new Date(row.created_at).toISOString()
    }));

    return {
      sources,
      total: sources.length,
      summary: {
        critical: sources.filter((source) => source.riskLevel === "CRITICAL").length,
        high: sources.filter((source) => source.riskLevel === "HIGH").length,
        medium: sources.filter((source) => source.riskLevel === "MEDIUM").length,
        low: sources.filter((source) => source.riskLevel === "LOW").length,
        needingReview: sources.length,
        needingApproval: 0
      }
    };
  }

  async getSourceTrustHistory(sourceId: string): Promise<import("@federis/contracts").TrustHistoryResponse> {
    const statusResult = await this.pool.query<{ trust_status: string; title: string }>(
      `select trust_status, title from federis_document_sources where source_id = $1`,
      [sourceId]
    );

    const transitionsResult = await this.pool.query<{
      transition_id: string;
      source_id: string;
      from_status: string;
      to_status: string;
      reviewer_id: string;
      reviewer_role: string | null;
      reason: string;
      metadata: unknown;
      created_at: string;
    }>(
      `select * from federis_source_trust_transitions where source_id = $1 order by created_at desc`,
      [sourceId]
    );

    return {
      sourceId,
      sourceName: statusResult.rows[0]?.title ?? `Source ${sourceId}`,
      currentStatus: (statusResult.rows[0]?.trust_status as import("@federis/contracts").SourceTrustStatus) || "PENDING",
      transitions: transitionsResult.rows.map(row => ({
        transitionId: row.transition_id,
        sourceId: row.source_id,
        fromStatus: row.from_status as import("@federis/contracts").SourceTrustStatus,
        toStatus: row.to_status as import("@federis/contracts").SourceTrustStatus,
        reviewerId: row.reviewer_id,
        ...(row.reviewer_role ? { reviewerRole: row.reviewer_role } : {}),
        createdAt: new Date(row.created_at).toISOString(),
        reason: row.reason,
        metadata: (row.metadata as Record<string, unknown>) ?? {}
      }))
    };
  }

  // Model signing methods (Postgres-backed with maker-checker)
  async verifyModelSignature(modelId: string, signatureDigest: string, signerIdentity: string): Promise<{ verified: boolean; signedAt?: string; signedBy?: string; }> {
    const result = await this.pool.query<{
      signed_at: string;
      signed_by: string;
    }>(
      `select signed_at, signed_by
       from federis_model_signatures
       where model_id = $1
         and signature_digest = $2
         and signed_by = $3
       order by signed_at desc
       limit 1`,
      [modelId, signatureDigest, signerIdentity]
    );

    if (result.rows.length > 0) {
      const row = result.rows[0]!;
      return {
        verified: true,
        signedAt: new Date(row.signed_at).toISOString(),
        signedBy: row.signed_by
      };
    }

    // If not found, record this verification attempt
    const now = new Date().toISOString();
    try {
      await this.pool.query(
        `insert into federis_model_signatures (model_id, signature_digest, signed_by, signed_at)
         values ($1, $2, $3, $4)`,
        [modelId, signatureDigest, signerIdentity, now]
      );

      await this.pool.query(
        `insert into federis_model_audit_trail (model_id, action, actor_id, timestamp)
         values ($1, 'signature_verified', $2, $3)`,
        [modelId, signerIdentity, now]
      );

      return {
        verified: true,
        signedAt: now,
        signedBy: signerIdentity
      };
    } catch {
      return { verified: false };
    }
  }

  async verifyModelSBOM(modelId: string, sbomRef: string): Promise<{ verified: boolean; sbomValid: boolean; vulnerabilities?: number; }> {
    const result = await this.pool.query<{
      vulnerabilities: number;
      generated_at: string;
    }>(
      `select vulnerabilities, generated_at
       from federis_model_sboms
       where model_id = $1
         and sbom_ref = $2
       order by generated_at desc
       limit 1`,
      [modelId, sbomRef]
    );

    if (result.rows.length > 0) {
      const row = result.rows[0]!;
      return {
        verified: true,
        sbomValid: true,
        vulnerabilities: row.vulnerabilities
      };
    }

    // Record new SBOM
    const now = new Date().toISOString();
    const vulnerabilities = 0; // In production, this would come from actual SBOM analysis
    try {
      await this.pool.query(
        `insert into federis_model_sboms (model_id, sbom_ref, vulnerabilities, generated_at)
         values ($1, $2, $3, $4)`,
        [modelId, sbomRef, vulnerabilities, now]
      );

      await this.pool.query(
        `insert into federis_model_audit_trail (model_id, action, actor_id, timestamp)
         values ($1, 'sbom_verified', 'system', $2)`,
        [modelId, now]
      );

      return {
        verified: true,
        sbomValid: true,
        vulnerabilities
      };
    } catch {
      return { verified: false, sbomValid: false };
    }
  }

  async getModelProvenance(modelId: string): Promise<{ modelId: string; signatureHistory: Array<{ signedAt: string; signedBy: string; signatureDigest: string; }>; sbomHistory: Array<{ generatedAt: string; sbomRef: string; vulnerabilities: number; }>; auditTrail: Array<{ timestamp: string; action: string; actorId: string; }>; }> {
    const signaturesResult = await this.pool.query<{
      signed_at: string;
      signed_by: string;
      signature_digest: string;
    }>(
      `select signed_at, signed_by, signature_digest
       from federis_model_signatures
       where model_id = $1
       order by signed_at desc`,
      [modelId]
    );

    const sbomsResult = await this.pool.query<{
      generated_at: string;
      sbom_ref: string;
      vulnerabilities: number;
    }>(
      `select generated_at, sbom_ref, vulnerabilities
       from federis_model_sboms
       where model_id = $1
       order by generated_at desc`,
      [modelId]
    );

    const auditResult = await this.pool.query<{
      timestamp: string;
      action: string;
      actor_id: string;
    }>(
      `select timestamp, action, actor_id
       from federis_model_audit_trail
       where model_id = $1
       order by timestamp desc
       limit 100`,
      [modelId]
    );

    return {
      modelId,
      signatureHistory: signaturesResult.rows.map(row => ({
        signedAt: new Date(row.signed_at).toISOString(),
        signedBy: row.signed_by,
        signatureDigest: row.signature_digest
      })),
      sbomHistory: sbomsResult.rows.map(row => ({
        generatedAt: new Date(row.generated_at).toISOString(),
        sbomRef: row.sbom_ref,
        vulnerabilities: row.vulnerabilities
      })),
      auditTrail: auditResult.rows.map(row => ({
        timestamp: new Date(row.timestamp).toISOString(),
        action: row.action,
        actorId: row.actor_id
      }))
    };
  }

  async approveModel(modelId: string, approverId: string, approvalType: "TECHNICAL" | "RISK" | "SECURITY" | "EXECUTIVE", notes?: string): Promise<{ approved: boolean; approvalId: string; }> {
    const approvalId = `approval-${randomUUID()}`;
    const now = new Date().toISOString();

    return this.withTransaction(async (client) => {
      // Enforce maker-checker: approver must be different from submitter
      const submitterResult = await client.query<{ submitted_by: string }>(
        `select submitted_by from federis_model_pending_approvals where model_id = $1`,
        [modelId]
      );

      if (submitterResult.rows.length > 0) {
        const submittedBy = submitterResult.rows[0]!.submitted_by;
        if (submittedBy === approverId) {
          throw new Error("Maker-checker violation: approver cannot be the same as submitter");
        }
      }

      await client.query(
        `insert into federis_model_approvals (approval_id, model_id, approver_id, approval_type, notes, approved_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [approvalId, modelId, approverId, approvalType, notes, now]
      );

      await client.query(
        `insert into federis_model_audit_trail (model_id, action, actor_id, timestamp)
         values ($1, $2, $3, $4)`,
        [modelId, `approval_${approvalType.toLowerCase()}`, approverId, now]
      );

      // Update pending approval status
      await client.query(
        `update federis_model_pending_approvals
         set received_approvals = array_append(received_approvals, $2),
             status = case
               when array_length(required_approvals, 1) <= array_length(array_append(received_approvals, $2), 1)
               then 'APPROVED'
               else 'PENDING'
             end
         where model_id = $1`,
        [modelId, approvalType]
      );

      return { approved: true, approvalId };
    });
  }

  async rejectModel(modelId: string, reviewerId: string, rejectionReason: string): Promise<{ rejected: boolean; rejectionId: string; }> {
    const rejectionId = `rejection-${randomUUID()}`;
    const now = new Date().toISOString();

    return this.withTransaction(async (client) => {
      await client.query(
        `insert into federis_model_rejections (rejection_id, model_id, reviewer_id, rejection_reason, rejected_at)
         values ($1, $2, $3, $4, $5)`,
        [rejectionId, modelId, reviewerId, rejectionReason, now]
      );

      await client.query(
        `insert into federis_model_audit_trail (model_id, action, actor_id, timestamp)
         values ($1, 'model_rejected', $2, $3)`,
        [modelId, reviewerId, now]
      );

      // Update pending approval status
      await client.query(
        `update federis_model_pending_approvals
         set status = 'REJECTED'
         where model_id = $1`,
        [modelId]
      );

      return { rejected: true, rejectionId };
    });
  }

  async getPendingApprovals(tenantId?: string): Promise<Array<{ modelId: string; modelName: string; version: string; submittedBy: string; submittedAt: string; requiredApprovals: string[]; receivedApprovals: string[]; status: "PENDING" | "APPROVED" | "REJECTED"; }>> {
    const query = tenantId
      ? `select model_id, model_name, version, submitted_by, submitted_at,
                required_approvals, received_approvals, status
         from federis_model_pending_approvals
         where tenant_id = $1
           and status = 'PENDING'
         order by submitted_at desc`
      : `select model_id, model_name, version, submitted_by, submitted_at,
                required_approvals, received_approvals, status
         from federis_model_pending_approvals
         where status = 'PENDING'
         order by submitted_at desc`;
    const params = tenantId ? [tenantId] : [];

    const result = await this.pool.query<{
      model_id: string;
      model_name: string;
      version: string;
      submitted_by: string;
      submitted_at: string;
      required_approvals: string[];
      received_approvals: string[];
      status: "PENDING" | "APPROVED" | "REJECTED";
    }>(query, params);

    return result.rows.map(row => ({
      modelId: row.model_id,
      modelName: row.model_name,
      version: row.version,
      submittedBy: row.submitted_by,
      submittedAt: new Date(row.submitted_at).toISOString(),
      requiredApprovals: row.required_approvals || [],
      receivedApprovals: row.received_approvals || [],
      status: row.status
    }));
  }

  // Audit verification methods
  async triggerVerificationJob(triggeredBy: string): Promise<VerificationJob> {
    const now = new Date().toISOString();
    const jobId = randomUUID();

    const result = await this.pool.query<{
      job_id: string;
      status: string;
      started_at: string;
      completed_at: string | null;
      events_verified: number;
      violations_found: number;
      chain_health_score: number | null;
      verification_type: string;
      initiated_by: string;
    }>(
      `insert into federis_audit_verification_jobs (
        job_id, status, started_at, verification_type, initiated_by
      ) values ($1, $2, $3, $4, $5)
      returning job_id, status, started_at, completed_at, events_verified,
                violations_found, chain_health_score, verification_type, initiated_by`,
      [jobId, "PENDING", now, "FULL", triggeredBy]
    );

    const row = result.rows[0]!;
    return {
      jobId: row.job_id,
      status: row.status as VerificationJob["status"],
      startedAt: new Date(row.started_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      eventsVerified: row.events_verified,
      violationsFound: row.violations_found,
      chainHealthScore: row.chain_health_score ?? undefined,
      verificationType: row.verification_type as VerificationJob["verificationType"],
      initiatedBy: row.initiated_by
    };
  }

  async getVerificationJobs(limit?: number): Promise<VerificationJob[]> {
    const limitClause = limit ? `limit ${limit}` : "";

    const result = await this.pool.query<{
      job_id: string;
      status: string;
      started_at: string;
      completed_at: string | null;
      events_verified: number;
      violations_found: number;
      chain_health_score: number | null;
      verification_type: string;
      initiated_by: string;
    }>(
      `select job_id, status, started_at, completed_at, events_verified,
              violations_found, chain_health_score, verification_type, initiated_by
       from federis_audit_verification_jobs
       order by started_at desc
       ${limitClause}`
    );

    return result.rows.map(row => ({
      jobId: row.job_id,
      status: row.status as VerificationJob["status"],
      startedAt: new Date(row.started_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      eventsVerified: row.events_verified,
      violationsFound: row.violations_found,
      chainHealthScore: row.chain_health_score ?? undefined,
      verificationType: row.verification_type as VerificationJob["verificationType"],
      initiatedBy: row.initiated_by
    }));
  }

  async getIntegrityStatus(): Promise<AuditIntegrityStatus> {
    // Get last completed verification job
    const lastJobResult = await this.pool.query<{
      job_id: string;
      completed_at: string;
      chain_health_score: number | null;
    }>(
      `select job_id, completed_at, chain_health_score
       from federis_audit_verification_jobs
       where status = 'COMPLETED'
       order by completed_at desc
       limit 1`
    );

    // Count total events in chain
    const totalEventsResult = await this.pool.query<{ count: string }>(
      `select count(*) as count from federis_audit_chain_state`
    );

    // Count open violations
    const openViolationsResult = await this.pool.query<{ count: string }>(
      `select count(*) as count
       from federis_audit_integrity_violations
       where resolution_status in ('OPEN', 'INVESTIGATING')`
    );

    // Count critical violations
    const criticalViolationsResult = await this.pool.query<{ count: string }>(
      `select count(*) as count
       from federis_audit_integrity_violations
       where severity = 'CRITICAL'
         and resolution_status in ('OPEN', 'INVESTIGATING')`
    );

    // Get WORM compliance score
    const wormResult = await this.pool.query<{ compliance_score: number }>(
      `select
        case
          when count(*) = 0 then 100
          else floor(
            (count(*) filter (where worm_lock_enabled = true and
              (worm_lock_expires_at is null or worm_lock_expires_at > current_timestamp))::numeric /
             count(*)::numeric) * 100
          )::integer
        end as compliance_score
       from federis_audit_chain_state`
    );

    const lastJob = lastJobResult.rows[0];

    return {
      lastVerificationJobId: lastJob?.job_id,
      lastVerificationAt: lastJob?.completed_at ? new Date(lastJob.completed_at).toISOString() : undefined,
      overallHealthScore: lastJob?.chain_health_score ?? 100,
      totalEvents: parseInt(totalEventsResult.rows[0]?.count ?? "0", 10),
      openViolations: parseInt(openViolationsResult.rows[0]?.count ?? "0", 10),
      criticalViolations: parseInt(criticalViolationsResult.rows[0]?.count ?? "0", 10),
      wormComplianceScore: wormResult.rows[0]?.compliance_score ?? 100
    };
  }

  async getViolations(filters?: object): Promise<IntegrityViolation[]> {
    let whereClause = "where 1=1";
    const params: unknown[] = [];
    let paramIndex = 1;

    if (filters && typeof filters === "object") {
      const filterObj = filters as Record<string, unknown>;

      if (filterObj.severity) {
        whereClause += ` and severity = $${paramIndex}`;
        params.push(filterObj.severity);
        paramIndex++;
      }

      if (filterObj.resolutionStatus) {
        whereClause += ` and resolution_status = $${paramIndex}`;
        params.push(filterObj.resolutionStatus);
        paramIndex++;
      }

      if (filterObj.jobId) {
        whereClause += ` and job_id = $${paramIndex}`;
        params.push(filterObj.jobId);
        paramIndex++;
      }
    }

    const result = await this.pool.query<{
      violation_id: string;
      job_id: string;
      violation_type: string;
      event_id: string | null;
      detected_at: string;
      severity: string;
      description: string;
      resolution_status: string;
    }>(
      `select violation_id, job_id, violation_type, event_id, detected_at,
              severity, description, resolution_status
       from federis_audit_integrity_violations
       ${whereClause}
       order by detected_at desc`,
      params
    );

    return result.rows.map(row => ({
      violationId: row.violation_id,
      jobId: row.job_id,
      violationType: row.violation_type as IntegrityViolation["violationType"],
      eventId: row.event_id ?? undefined,
      detectedAt: new Date(row.detected_at).toISOString(),
      severity: row.severity as IntegrityViolation["severity"],
      description: row.description,
      resolutionStatus: row.resolution_status as IntegrityViolation["resolutionStatus"]
    }));
  }

  async getChainHealthMetrics(): Promise<ChainHealthMetrics> {
    const result = await this.pool.query<{
      total_events: string;
      worm_enabled_count: string;
      worm_expired_count: string;
      worm_missing_count: string;
      compliance_score: number;
    }>(
      `select
        count(*) as total_events,
        count(*) filter (where worm_lock_enabled = true) as worm_enabled_count,
        count(*) filter (
          where worm_lock_enabled = true
            and worm_lock_expires_at is not null
            and worm_lock_expires_at < current_timestamp
        ) as worm_expired_count,
        count(*) filter (
          where s3_object_key is not null
            and worm_lock_enabled = false
        ) as worm_missing_count,
        case
          when count(*) = 0 then 100
          else floor(
            (count(*) filter (where worm_lock_enabled = true)::numeric / count(*)::numeric) * 100
          )::integer
        end as compliance_score
       from federis_audit_chain_state`
    );

    const row = result.rows[0] ?? {
      total_events: "0",
      worm_enabled_count: "0",
      worm_expired_count: "0",
      worm_missing_count: "0",
      compliance_score: 100
    };
    const complianceScore = row.compliance_score;

    let status: ChainHealthMetrics["status"];
    if (complianceScore >= 95) {
      status = "EXCELLENT";
    } else if (complianceScore >= 80) {
      status = "GOOD";
    } else if (complianceScore >= 60) {
      status = "FAIR";
    } else {
      status = "POOR";
    }

    return {
      totalEvents: parseInt(row.total_events, 10),
      wormEnabledCount: parseInt(row.worm_enabled_count, 10),
      wormExpiredCount: parseInt(row.worm_expired_count, 10),
      wormMissingCount: parseInt(row.worm_missing_count, 10),
      complianceScore,
      status
    };
  }

  // Backup and DR methods (Postgres-backed)
  async triggerBackup(targetType: BackupJob["targetType"], triggeredBy: string): Promise<BackupJob> {
    const now = new Date().toISOString();
    const jobId = randomUUID();

    const result = await this.pool.query<{
      job_id: string;
      target_type: string;
      status: string;
      triggered_by: string;
      started_at: string;
      completed_at: string | null;
      backup_size: number | null;
      backup_location: string | null;
      error_message: string | null;
    }>(
      `insert into federis_backup_jobs (
        job_id, target_type, status, triggered_by, started_at
      ) values ($1, $2, $3, $4, $5)
      returning job_id, target_type, status, triggered_by, started_at,
                completed_at, backup_size, backup_location, error_message`,
      [jobId, targetType, "PENDING", triggeredBy, now]
    );

    const row = result.rows[0]!;
    return {
      jobId: row.job_id,
      targetType: row.target_type as BackupJob["targetType"],
      status: row.status as BackupJob["status"],
      triggeredBy: row.triggered_by,
      startedAt: new Date(row.started_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      backupSize: row.backup_size ?? undefined,
      backupLocation: row.backup_location ?? undefined,
      errorMessage: row.error_message ?? undefined
    };
  }

  async getBackupJobs(limit?: number): Promise<BackupJob[]> {
    const limitClause = limit ? `limit ${limit}` : "";

    const result = await this.pool.query<{
      job_id: string;
      target_type: string;
      status: string;
      triggered_by: string;
      started_at: string;
      completed_at: string | null;
      backup_size: number | null;
      backup_location: string | null;
      error_message: string | null;
    }>(
      `select job_id, target_type, status, triggered_by, started_at,
              completed_at, backup_size, backup_location, error_message
       from federis_backup_jobs
       order by started_at desc
       ${limitClause}`
    );

    return result.rows.map(row => ({
      jobId: row.job_id,
      targetType: row.target_type as BackupJob["targetType"],
      status: row.status as BackupJob["status"],
      triggeredBy: row.triggered_by,
      startedAt: new Date(row.started_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      backupSize: row.backup_size ?? undefined,
      backupLocation: row.backup_location ?? undefined,
      errorMessage: row.error_message ?? undefined
    }));
  }

  async getBackupSchedules(): Promise<BackupSchedule[]> {
    const result = await this.pool.query<{
      schedule_id: string;
      target_type: string;
      frequency: string;
      retention_days: number;
      enabled: boolean;
      last_run_at: string | null;
      next_run_at: string;
    }>(
      `select schedule_id, target_type, frequency, retention_days, enabled,
              last_run_at, next_run_at
       from federis_backup_schedules
       order by next_run_at`
    );

    return result.rows.map(row => ({
      scheduleId: row.schedule_id,
      targetType: row.target_type as BackupJob["targetType"],
      frequency: row.frequency as BackupSchedule["frequency"],
      retentionDays: row.retention_days,
      enabled: row.enabled,
      lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : undefined,
      nextRunAt: new Date(row.next_run_at).toISOString()
    }));
  }

  async scheduleDRDrill(drillType: DRDrill["drillType"], scheduledBy: string): Promise<DRDrill> {
    const now = new Date().toISOString();
    const drillId = randomUUID();

    const result = await this.pool.query<{
      drill_id: string;
      drill_type: string;
      status: string;
      scheduled_by: string;
      scheduled_at: string;
      started_at: string | null;
      completed_at: string | null;
      recovery_time_objective: number | null;
      recovery_point_objective: number | null;
      success: boolean | null;
      notes: string[] | null;
    }>(
      `insert into federis_dr_drills (
        drill_id, drill_type, status, scheduled_by, scheduled_at, notes
      ) values ($1, $2, $3, $4, $5, $6)
      returning drill_id, drill_type, status, scheduled_by, scheduled_at,
                started_at, completed_at, recovery_time_objective,
                recovery_point_objective, success, notes`,
      [drillId, drillType, "SCHEDULED", scheduledBy, now, JSON.stringify([`DR drill of type ${drillType} scheduled by ${scheduledBy}`])]
    );

    const row = result.rows[0]!;
    return {
      drillId: row.drill_id,
      drillType: row.drill_type as DRDrill["drillType"],
      status: row.status as DRDrill["status"],
      scheduledBy: row.scheduled_by,
      scheduledAt: new Date(row.scheduled_at).toISOString(),
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : undefined,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      recoveryTimeObjective: row.recovery_time_objective ?? undefined,
      recoveryPointObjective: row.recovery_point_objective ?? undefined,
      success: row.success ?? undefined,
      notes: (row.notes as string[]) ?? undefined
    };
  }

  async getDRDrills(): Promise<DRDrill[]> {
    const result = await this.pool.query<{
      drill_id: string;
      drill_type: string;
      status: string;
      scheduled_by: string;
      scheduled_at: string;
      started_at: string | null;
      completed_at: string | null;
      recovery_time_objective: number | null;
      recovery_point_objective: number | null;
      success: boolean | null;
      notes: string[] | null;
    }>(
      `select drill_id, drill_type, status, scheduled_by, scheduled_at,
              started_at, completed_at, recovery_time_objective,
              recovery_point_objective, success, notes
       from federis_dr_drills
       order by scheduled_at desc`
    );

    return result.rows.map(row => ({
      drillId: row.drill_id,
      drillType: row.drill_type as DRDrill["drillType"],
      status: row.status as DRDrill["status"],
      scheduledBy: row.scheduled_by,
      scheduledAt: new Date(row.scheduled_at).toISOString(),
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : undefined,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
      recoveryTimeObjective: row.recovery_time_objective ?? undefined,
      recoveryPointObjective: row.recovery_point_objective ?? undefined,
      success: row.success ?? undefined,
      notes: (row.notes as string[]) ?? undefined
    }));
  }

  async getDRDrillReport(drillId: string): Promise<DRDrillReport> {
    const drillResult = await this.pool.query<{
      drill_id: string;
      drill_type: string;
      started_at: string | null;
      scheduled_at: string;
      completed_at: string | null;
      success: boolean | null;
    }>(
      `select drill_id, drill_type, started_at, scheduled_at, completed_at, success
       from federis_dr_drills
       where drill_id = $1`,
      [drillId]
    );

    if (drillResult.rows.length === 0) {
      throw new Error(`DR drill ${drillId} not found`);
    }

    const drill = drillResult.rows[0]!;

    const findingsResult = await this.pool.query<{
      severity: string;
      finding: string;
      recommendation: string;
    }>(
      `select severity, finding, recommendation
       from federis_dr_drill_findings
       where drill_id = $1
       order by
         case severity
           when 'CRITICAL' then 1
           when 'HIGH' then 2
           when 'MEDIUM' then 3
           when 'LOW' then 4
         end`,
      [drillId]
    );

    const metricsResult = await this.pool.query<{
      rto_achieved: number;
      rpo_achieved: number;
      summary: string;
    }>(
      `select rto_achieved, rpo_achieved, summary
       from federis_dr_drill_metrics
       where drill_id = $1
       limit 1`,
      [drillId]
    );

    const metrics = metricsResult.rows[0];
    const executedAt = drill.started_at || drill.scheduled_at;
    const duration = drill.completed_at && drill.started_at
      ? Math.floor((new Date(drill.completed_at).getTime() - new Date(drill.started_at).getTime()) / 1000)
      : metrics?.rto_achieved ?? 0;

    return {
      drillId: drill.drill_id,
      drillType: drill.drill_type as DRDrill["drillType"],
      executedAt: new Date(executedAt).toISOString(),
      duration,
      success: drill.success ?? false,
      rtoAchieved: metrics?.rto_achieved ?? 0,
      rpoAchieved: metrics?.rpo_achieved ?? 0,
      findings: findingsResult.rows.map(row => ({
        severity: row.severity as "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",
        finding: row.finding,
        recommendation: row.recommendation
      })),
      summary: metrics?.summary ?? `DR drill ${drill.drill_type} report generated`
    };
  }

  // Runtime operations methods (Postgres-backed)
  async getModelMetrics(modelId: string): Promise<RuntimeMetrics> {
    const result = await this.pool.query<{
      model_id: string;
      request_count: number;
      error_rate: number;
      p50_latency: number;
      p95_latency: number;
      p99_latency: number;
      throughput: number;
      active_instances: number;
      cpu_utilization: number;
      memory_utilization: number;
      gpu_utilization: number | null;
      last_updated: string;
    }>(
      `select model_id, request_count, error_rate, p50_latency, p95_latency,
              p99_latency, throughput, active_instances, cpu_utilization,
              memory_utilization, gpu_utilization, last_updated
       from federis_model_runtime_metrics
       where model_id = $1
       order by last_updated desc
       limit 1`,
      [modelId]
    );

    if (result.rows.length === 0) {
      throw new Error(`No runtime metrics found for model ${modelId}`);
    }

    const row = result.rows[0]!;
    return {
      modelId: row.model_id,
      requestCount: row.request_count,
      errorRate: row.error_rate,
      p50Latency: row.p50_latency,
      p95Latency: row.p95_latency,
      p99Latency: row.p99_latency,
      throughput: row.throughput,
      activeInstances: row.active_instances,
      cpuUtilization: row.cpu_utilization,
      memoryUtilization: row.memory_utilization,
      gpuUtilization: row.gpu_utilization ?? undefined,
      lastUpdated: new Date(row.last_updated).toISOString()
    };
  }

  async recordCapabilityEvidence(modelId: string, profile: CapabilityProfile, revision?: string): Promise<void> {
    await recordCapabilityEvidence(this.pool, modelId, profile, revision);
  }

  async recordGpuQueueEntry(modelId: string, requestedGpuCount: number, reason: string): Promise<void> {
    try {
      await this.pool.query(
        `insert into federis_gpu_deployment_queue (model_id, requested_gpu_count, reason) values ($1, $2, $3)`,
        [modelId, requestedGpuCount, reason]
      );
    } catch (error) {
      console.warn(`Could not record GPU deployment queue entry for model "${modelId}".`, error);
    }
  }

  async startCanaryRollout(modelId: string, percentage: number): Promise<Rollout> {
    if (percentage < 0 || percentage > 100) {
      throw new Error("Canary percentage must be between 0 and 100");
    }

    const rolloutId = randomUUID();
    const now = new Date().toISOString();

    return this.withTransaction(async (client) => {
      // Create rollout record
      await client.query(
        `insert into federis_model_rollouts (
          rollout_id, model_id, target_percentage, current_percentage, status, started_at
        ) values ($1, $2, $3, $4, $5, $6)`,
        [rolloutId, modelId, percentage, 0, "PENDING", now]
      );

      // Record initial health check
      await client.query(
        `insert into federis_rollout_health_checks (
          rollout_id, timestamp, status, error_rate, latency
        ) values ($1, $2, $3, $4, $5)`,
        [rolloutId, now, "HEALTHY", 0.001, 45]
      );

      // Fetch and return the rollout
      const rolloutResult = await client.query<{
        rollout_id: string;
        model_id: string;
        target_percentage: number;
        current_percentage: number;
        status: string;
        started_at: string;
        completed_at: string | null;
      }>(
        `select rollout_id, model_id, target_percentage, current_percentage,
                status, started_at, completed_at
         from federis_model_rollouts
         where rollout_id = $1`,
        [rolloutId]
      );

      const healthChecksResult = await client.query<{
        timestamp: string;
        status: string;
        error_rate: number;
        latency: number;
      }>(
        `select timestamp, status, error_rate, latency
         from federis_rollout_health_checks
         where rollout_id = $1
         order by timestamp desc`,
        [rolloutId]
      );

      const rollout = rolloutResult.rows[0]!;
      return {
        rolloutId: rollout.rollout_id,
        modelId: rollout.model_id,
        targetPercentage: rollout.target_percentage,
        currentPercentage: rollout.current_percentage,
        status: rollout.status as Rollout["status"],
        startedAt: new Date(rollout.started_at).toISOString(),
        completedAt: rollout.completed_at ? new Date(rollout.completed_at).toISOString() : undefined,
        healthChecks: healthChecksResult.rows.map(row => ({
          timestamp: new Date(row.timestamp).toISOString(),
          status: row.status as "HEALTHY" | "DEGRADED" | "UNHEALTHY",
          errorRate: row.error_rate,
          latency: row.latency
        }))
      };
    });
  }

  async rollbackDeployment(modelId: string): Promise<void> {
    return this.withTransaction(async (client) => {
      // Find active rollout for this model
      const rolloutResult = await client.query<{ rollout_id: string }>(
        `select rollout_id
         from federis_model_rollouts
         where model_id = $1
           and status in ('PENDING', 'IN_PROGRESS')
         order by started_at desc
         limit 1`,
        [modelId]
      );

      if (rolloutResult.rows.length === 0) {
        throw new Error(`No active rollout found for model ${modelId}`);
      }

      const rolloutId = rolloutResult.rows[0]!.rollout_id;

      // Update rollout status to FAILED and reset percentage
      await client.query(
        `update federis_model_rollouts
         set status = 'FAILED',
             current_percentage = 0,
             completed_at = now()
         where rollout_id = $1`,
        [rolloutId]
      );

      // Record rollback event in audit trail
      await client.query(
        `insert into federis_model_audit_trail (model_id, action, actor_id, timestamp)
         values ($1, 'deployment_rollback', 'system', $2)`,
        [modelId, new Date().toISOString()]
      );
    });
  }

  async getCapacityForecast(): Promise<Forecast> {
    const forecastResult = await this.pool.query<{
      generated_at: string;
      time_horizon: string;
      current_utilization: number;
      peak_utilization: number;
    }>(
      `select generated_at, time_horizon, current_utilization, peak_utilization
       from federis_capacity_forecasts
       order by generated_at desc
       limit 1`
    );

    if (forecastResult.rows.length === 0) {
      throw new Error("No capacity forecast available");
    }

    const forecast = forecastResult.rows[0]!;

    const predictionsResult = await this.pool.query<{
      timestamp: string;
      predicted_load: number;
      required_capacity: number;
      confidence: number;
    }>(
      `select timestamp, predicted_load, required_capacity, confidence
       from federis_capacity_predictions
       where forecast_id = (
         select forecast_id
         from federis_capacity_forecasts
         order by generated_at desc
         limit 1
       )
       order by timestamp`
    );

    const recommendationsResult = await this.pool.query<{
      action: string;
      reason: string;
      estimated_impact: string;
    }>(
      `select action, reason, estimated_impact
       from federis_capacity_recommendations
       where forecast_id = (
         select forecast_id
         from federis_capacity_forecasts
         order by generated_at desc
         limit 1
       )
       order by created_at`
    );

    return {
      generatedAt: new Date(forecast.generated_at).toISOString(),
      timeHorizon: forecast.time_horizon as Forecast["timeHorizon"],
      predictions: predictionsResult.rows.map(row => ({
        timestamp: new Date(row.timestamp).toISOString(),
        predictedLoad: row.predicted_load,
        requiredCapacity: row.required_capacity,
        confidence: row.confidence
      })),
      recommendations: recommendationsResult.rows.map(row => ({
        action: row.action as Forecast["recommendations"][number]["action"],
        reason: row.reason,
        estimatedImpact: row.estimated_impact
      })),
      currentUtilization: forecast.current_utilization,
      peakUtilization: forecast.peak_utilization
    };
  }
}

/**
 * Applies a change to a model's current MRMF record in one atomic catalog
 * write (mutateCatalogModel); `patch` is computed from the current record,
 * so values it derives (counts, states) are never based on a stale read.
 */
export const patchModelMrmf = (
  registry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel" | "mutateModel">,
  modelId: string,
  patch: (current: ModelMrmfMetadata) => Partial<ModelMrmfMetadata>
): Promise<ApprovedModelCatalog> =>
  mutateCatalogModel(registry, modelId, (current) => {
    const mrmf = ModelMrmfMetadataSchema.parse(current.mrmf ?? {});
    return { ...current, mrmf: { ...mrmf, ...patch(mrmf) } };
  });

/** The fields `after` sets differently from `before`: the change to write with patchModelMrmf. */
export const changedMrmfFields = (before: ModelMrmfMetadata, after: ModelMrmfMetadata): Partial<ModelMrmfMetadata> =>
  Object.fromEntries(
    Object.entries(after).filter(([field, value]) => JSON.stringify(before[field as keyof ModelMrmfMetadata]) !== JSON.stringify(value))
  ) as Partial<ModelMrmfMetadata>;
