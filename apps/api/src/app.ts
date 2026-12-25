import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { routePathOf } from "./middleware/route-path.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { loadEmployeeDirectoryUsers } from "./infrastructure/employee-directory.js";
import { K8sClient } from "./infrastructure/k8s-client.js";
import { GpuScheduler, InMemoryGpuModeStore, PgGpuModeStore, type GpuSchedulerApi } from "./infrastructure/gpu-scheduling.js";
import { createLocalGpuScheduler } from "./infrastructure/local-gpu-scheduling.js";
import { loadGpuSite, type GpuSite } from "./infrastructure/gpu-site.js";
import { DEFAULT_SERVING_NAMESPACE } from "./infrastructure/k8s-serving-helpers.js";

import { auditRoutes } from "./routes/audit.js";
import {
  adminRoutes,
  checkRuntimeEngineHealth,
  reconcileRuntimeEngineProviders,
  syncModelCatalogToOpa,
  syncModelCatalogToInferenceGateway
} from "./routes/admin.js";
import { bootstrapRoutes } from "./routes/bootstrap.js";
import { controlCenterRoutes } from "./routes/control-center.js";
import { healthRoutes } from "./routes/health.js";
import { metricsRoutes } from "./routes/metrics.js";
import { openAiCompatibleRoutes } from "./routes/openai-compatible.js";
import { queryRoutes } from "./routes/query.js";
import {
  buildRequestUser,
  resolveEffectivePrincipal,
  verifyRequestPrincipal,
  AccountDeprovisionedError,
  UnverifiedTenantError,
  type RequestUser
} from "./routes/access-control.js";
import { observabilityRoutes } from "./routes/observability.js";
import { embeddingProvidersRoutes } from "./routes/embedding-providers.js";
import { guardrailsRulesRoutes } from "./routes/guardrails-rules.js";
import { sovereigntyOverviewRoutes } from "./routes/sovereignty-overview.js";
import { sovereigntyEnforcementRoutes } from "./routes/sovereignty-enforcement.js";
import modelBuildRoutes from "./routes/model-builds.js";
import { addRealtimeSignals, realtimeRoutes, registerWebsocketSupport } from "./routes/realtime.js";
import { setGovernanceChangeListener } from "./infrastructure/governance-change-signal.js";
import { RealtimeHub } from "./infrastructure/realtime-hub.js";
import {
  InProcessModelBuildNotificationBus,
  PostgresModelBuildNotificationBus,
  RedisModelBuildNotificationBus,
  type ModelBuildNotificationBus
} from "./infrastructure/model-build-notification-bus.js";
import apiKeyRoutes from "./routes/api-keys.js";
import { departmentAdminRoutes } from "./routes/department-admin.js";
import { workspaceAdminRoutes } from "./routes/workspace-admin.js";
import { dataDomainAdminRoutes } from "./routes/data-domain-admin.js";
import { userInvitationRoutes } from "./routes/user-invitations.js";
import { databaseCatalogAdminRoutes } from "./routes/database-catalog-admin.js";
import { knowledgeEmbeddingAdminRoutes } from "./routes/knowledge-embedding-admin.js";
import { modelRegistryAdminRoutes } from "./routes/model-registry-admin.js";
import { gpuSchedulingRoutes } from "./routes/gpu-scheduling.js";
import { registerTenantAdminRoutes } from "./routes/tenant-admin.js";
import { controlPlaneAnalyticsRoutes } from "./routes/control-plane-analytics.js";
import { policySimulationRoutes } from "./routes/policy-simulation.js";
import { chatRoutes } from "./routes/chat.js";
import { quotaAdminRoutes } from "./routes/quota-admin.js";
import { quotaWorkspaceFor } from "./infrastructure/quota-engine.js";
import { egressPolicyRoutes } from "./routes/egress-policy.js";
import { platformSettingsRoutes } from "./routes/platform-settings.js";
import { languageConfigRoutes } from "./routes/language-config.js";
import { promptTemplateRoutes } from "./routes/prompt-templates.js";
import { deployableDefaultEmployeeModel } from "./routes/model-approval.js";
import { PostgresModelFactoryGovernance, type ModelFactoryGovernance } from "./infrastructure/model-factory-governance.js";
import { RouteCapabilities } from "./routes/route-capabilities.js";

import { buildPlatform } from "./infrastructure/platform.js";
import {
  initializeSpireWorkloadClient,
  assertSpireWorkloadApiReachable
} from "./infrastructure/service-trust.js";
import { initKeycloakAdmin } from "./infrastructure/keycloak-admin.js";
import type { ApiKeyPrincipal } from "./infrastructure/admin-registry.js";
import type { AuthPrincipal } from "./domain/ports.js";
import {
  loadApiConfig,
  isPrivateNetworkUrl,
  parsePrivateHostSuffixes,
  parseApiConfig,
  type ApiConfig
} from "./infrastructure/config.js";
import type { EgressPolicyEngine } from "./infrastructure/egress-policy.js";
import { buildServiceHealthChecker } from "./infrastructure/service-health.js";
import type { ServiceHealthChecker } from "./infrastructure/service-health.js";
import { registerFailClosedHandler } from "./middleware/fail-closed.js";
import { RATE_LIMIT_KEYS } from "./middleware/rate-limiter.js";
import { describeServiceTrustPosture } from "./infrastructure/service-trust.js";
import { verifyHardwareGeoLock } from "./infrastructure/hardware-geo-lock.js";
import {
  isLocalhost,
  parseExpectedSubnets,
  validateRequestSubnet
} from "./infrastructure/subnet-validator.js";
import {
  InMemoryChatRepository,
  PostgresChatRepository,
  type ChatRepository
} from "./infrastructure/chat-repository.js";
import {
  InMemoryChatArtifactRepository,
  PostgresChatArtifactRepository,
  buildArtifactObjectStore,
  type ChatArtifactRepository
} from "./infrastructure/chat-artifacts.js";
import {
  buildChatMultimodalProvider,
  PerConversationVisionMultimodalProvider,
  buildChatPublicWebSearchProvider,
  loadChatCapabilityConfig,
  type ChatCapabilityConfig,
  type ChatMultimodalProvider,
  type ChatPublicWebSearchProvider
} from "./infrastructure/chat-capabilities.js";
import { MrmfOutboxWorker } from "./infrastructure/mrmf-outbox-worker.js";
import {
  ActiveControlProfileProvider,
  MrmfRuntimeGate,
  PostgresRuntimeGovernanceSource,
  setMrmfRuntimeGate
} from "./infrastructure/mrmf-runtime-gate.js";
import { DriftMonitor, PostgresDriftTelemetrySource } from "./infrastructure/evaluation/drift-monitor.js";
import { organizationTenantResolver, tenancyFromConfig } from "./infrastructure/organization-tenant.js";
import { LedgerEvidenceRecorder, recordLedgerEvidenceForCatalog } from "./infrastructure/mrmf-ledger-evidence.js";
import { loadAssessmentDataset } from "./infrastructure/assessment/assessment-dataset.js";
import { AssessmentDatasetStore, inMemoryRecords } from "./infrastructure/assessment/assessment-dataset-store.js";
import { InMemoryAnswerRecords, PostgresAnswerRecords } from "./infrastructure/assessment/assessment-checkpoint-store.js";
import { InMemoryAssessmentRunStore, PostgresAssessmentRunStore } from "./infrastructure/assessment/assessment-run-store.js";
import { PostgresDurableRecordRepository } from "./infrastructure/durable-record-repository.js";
import { HumanHandoffRepository } from "./infrastructure/repositories/human-handoff-repository.js";
import { TierReviewRepository } from "./infrastructure/repositories/tier-review-repository.js";
import { EnterpriseOversightRepository } from "./infrastructure/repositories/enterprise-oversight-repository.js";
import { FrameworkReviewReminderRepository } from "./infrastructure/repositories/framework-review-reminder-repository.js";
import { MrmfReviewScheduler } from "./infrastructure/mrmf-review-scheduler.js";
import { assessmentSettingsFromConfig, ModelAssessmentService } from "./infrastructure/assessment/model-assessment-service.js";
import { loadMrmfPolicyData } from "./infrastructure/mrmf-policy-source.js";
import { InProcessRedTeamProvider } from "./infrastructure/evaluation/in-process-red-team-provider.js";
import {
  LogMonitoringResultRecorder,
  PostgresMonitoringResultRecorder
} from "./infrastructure/evaluation/monitoring-result-recorder.js";
import { ScheduledRedTeamRunner } from "./infrastructure/scheduled-red-team.js";
import { createNotificationProvider } from "./infrastructure/notifications/index.js";
import { buildContentModerationProvider, type ContentModerationProvider } from "./infrastructure/content-moderation.js";
import { createPostgresPool, isPostgresPoolTimeout } from "./infrastructure/postgres-pool.js";
import { ApiKeyScanScheduler } from "./infrastructure/api-key-scan.js";
import { myApiKeyRoutes } from "./routes/my-api-keys.js";
import {
  entitlementRequestFrom,
  evaluateApiKeyEntitlements,
  failClosedEntitlementDecision,
  type ApiKeyEntitlementDecision
} from "./middleware/api-key-manager.js";
import { configureDefaultTenantId, systemTenantId } from "./domain/defaults.js";

type CorsOriginCallback = (
  error: Error | null,
  origin: boolean | string | RegExp | Array<boolean | string | RegExp>
) => void;

const buildCorsOriginResolver = (
  allowedOriginsConfig: string
): ((origin: string | undefined, callback: CorsOriginCallback) => void) => {
  const trimmedConfig = allowedOriginsConfig.trim();
  if (trimmedConfig === "*") {
    return (origin, callback) => {
      callback(null, origin || true);
    };
  }

  const allowedOrigins = new Set(
    trimmedConfig
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  );

  return (origin, callback) => {
    callback(null, origin ? allowedOrigins.has(origin) && origin : false);
  };
};

const assertSecureBootstrap = (
  config: ApiConfig,
  platform: ReturnType<typeof buildPlatform>
): void => {
  if (config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
    const serviceTrust = describeServiceTrustPosture(config);
    const serviceTrustReady =
      serviceTrust.liveCertificateVerified &&
      (serviceTrust.workloadIdentityDocumentSource !== "workload-api" ||
        serviceTrust.workloadApiSvidLifecycleVerified);

    if (!serviceTrustReady) {
      throw new Error(
        [
          "Federis AI startup validation failed: production service trust is not live-verified.",
          ...serviceTrust.reasons
        ].join(" ")
      );
    }

    // Hardware geo-lock: verify this node is authorised for the configured region.
    // The config system resolves _FILE / _PATH variants at load time, so tokenRaw
    // and signingKey are already plain strings here.
    const geoLockMode = config.FEDERIS_HARDWARE_GEO_LOCK_MODE;
    if (geoLockMode !== "disabled") {
      const geoResult = verifyHardwareGeoLock({
        mode: geoLockMode,
        tokenRaw: config.FEDERIS_HARDWARE_GEO_LOCK_TOKEN,
        signingKey: config.FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY,
        expectedRegion: config.FEDERIS_TARGET_REGION ?? "IN",
        tpmPcrIndex: config.FEDERIS_HARDWARE_GEO_LOCK_TPM_PCR_INDEX
      });
      if (!geoResult.verified) {
        throw new Error(
          `Federis AI startup validation failed: hardware geo-lock rejected. ${geoResult.reason}`
        );
      }
      console.info(
        `[geo-lock] ✓ Hardware geo-lock verified — region: ${geoResult.region}, mode: ${geoResult.mode}, hardware-rooted: ${geoResult.hardwareRooted}, expires: ${geoResult.expiresAt}`
      );
    }
  }

  if (!config.FEDERIS_REQUIRE_SECURE_BOOTSTRAP) {
    return;
  }

  if (
    config.FEDERIS_BOOTSTRAP_DATA_MODE !== "external" &&
    platform.bootstrap.documents.length === 0
  ) {
    throw new Error(
      "Federis AI startup validation failed: no retrieval documents loaded."
    );
  }

  if (platform.bootstrap.providers.length === 0) {
    throw new Error(
      "Federis AI startup validation failed: no inference providers configured."
    );
  }
};

declare module "fastify" {
  interface FastifyInstance {
    config: ApiConfig;
    routeCapabilities?: RouteCapabilities;
    platform: ReturnType<typeof buildPlatform>;
    egressPolicyEngine: EgressPolicyEngine;
    serviceHealth: ServiceHealthChecker;
    chatRepository: ChatRepository;
    chatArtifactRepository: ChatArtifactRepository;
    chatMultimodalProvider: ChatMultimodalProvider;
    chatPublicWebSearchProvider: ChatPublicWebSearchProvider;
    contentModerationProvider: ContentModerationProvider;
    chatCapabilityConfig: ChatCapabilityConfig;
    pg?: {
      pool: Pool;
    };
    modelBuildNotificationBus: ModelBuildNotificationBus;
    /** The scheduled API key scan (expiry, disuse); absent without PostgreSQL. */
    apiKeyScan?: ApiKeyScanScheduler;
    modelAssessment: ModelAssessmentService;
    /** RBI MRMF §59(iii) customer handoff queue; absent without PostgreSQL. */
    humanHandoffs: HumanHandoffRepository | undefined;
    /** The ledger side of Model Factory (business case, attestations, release manifests); absent without PostgreSQL. */
    modelFactoryGovernance: ModelFactoryGovernance | undefined;
    /** GPU scheduling (shared / exclusive per GPU node): the cluster's, or the local stack's; absent otherwise. */
    gpuScheduler?: GpuSchedulerApi;
    /** The GPU site GPU deploys and GPU scheduling go to (gpu-site.ts); absent unless configured. */
    gpuSite?: GpuSite;
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply
    ) => Promise<void>;
  }

  interface FastifyRequest {
    apiKeyPrincipal?: ApiKeyPrincipal;
    authPrincipal?: AuthPrincipal;
    user: RequestUser;
  }
}

const isFederisQueryRoute = (method: string, url: string): boolean =>
  method === "POST" &&
  (url === "/api/query" ||
    url === "/v1/chat/completions" ||
    url === "/v1/responses" ||
    url === "/v1/detections" ||
    url === "/v1/audio/transcriptions" ||
    url === "/v1/audio/translations" ||
    url === "/v1/moderations" ||
    url === "/v1/images/generations" ||
    url === "/v1/embeddings");

const isOpenAiModelsRoute = (method: string, url: string): boolean =>
  method === "GET" && url === "/v1/models";

const isOpenAiEmbeddingsRoute = (method: string, url: string): boolean =>
  method === "POST" && url === "/v1/embeddings";

// /v1/files and stored /v1/responses/<id> — parameterized resources.
const isOpenAiResourceRoute = (url: string): boolean => {
  const path = url.split("?")[0]!;
  return path === "/v1/files" || path.startsWith("/v1/files/") || path.startsWith("/v1/responses/");
};

const isOpenAiCompatibleRoute = (method: string, url: string): boolean =>
  isOpenAiResourceRoute(url) ||
  isOpenAiModelsRoute(method, url) ||
  (method === "POST" &&
    ["/v1/chat/completions", "/v1/responses", "/v1/detections", "/v1/audio/transcriptions", "/v1/audio/translations", "/v1/moderations", "/v1/images/generations"].includes(url)) ||
  isOpenAiEmbeddingsRoute(method, url);

const hasDetailedQueryAudit = (method: string, url: string): boolean =>
  method === "POST" && (url === "/api/query" || url === "/v1/chat/completions" || url === "/v1/responses");

const isPublicRoute = (method: string, url: string): boolean =>
  url === "/health" ||
  url === "/health/live" ||
  url === "/health/ready" ||
  (method === "POST" && url === "/api/auth/login");

const isProtectedControlPlaneRoute = (method: string, url: string): boolean =>
  !isPublicRoute(method, url) &&
  (url.startsWith("/api/") || url.startsWith("/v1/") || url === "/api/metrics");

const isAuditableUserMutation = (method: string, url: string): boolean => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return false;
  }

  if (
    hasDetailedQueryAudit(method, url) ||
    url.startsWith("/api/admin/ui-settings/audit") ||
    url.startsWith("/api/audit") ||
    url.startsWith("/api/metrics") ||
    url.startsWith("/health")
  ) {
    return false;
  }

  return isProtectedControlPlaneRoute(method, url);
};

const appendHttpMutationAudit = (
  request: FastifyRequest,
  reply: FastifyReply
): void => {
  if (!isAuditableUserMutation(request.method, routePathOf(request))) {
    return;
  }

  const actorUserId =
    request.authPrincipal?.userId ??
    request.apiKeyPrincipal?.actorId ??
    "unauthenticated";
  const requestId = request.id || `http_${randomUUID()}`;
  const path = request.url.split("?")[0] || request.url;
  const body = request.body;
  const bodyRecord =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const bodyKeys = Object.keys(bodyRecord).sort();
  const targetId =
    typeof request.params === "object" && request.params !== null
      ? Object.entries(request.params as Record<string, unknown>).find(
          ([key]) => /id$/iu.test(key)
        )?.[1]
      : undefined;
  const reason =
    typeof bodyRecord.reason === "string"
      ? bodyRecord.reason
      : typeof bodyRecord.changeReason === "string"
        ? bodyRecord.changeReason
        : undefined;
  const actorId =
    typeof bodyRecord.actorId === "string" ? bodyRecord.actorId : actorUserId;
  const mutationClass = path.startsWith("/api/admin/")
    ? "admin_control_plane"
    : path.startsWith("/api/chat/")
      ? "chat_workspace"
      : path.startsWith("/v1/")
        ? "openai_compatible_api"
        : "platform_api";

  request.server.platform.auditVault.append({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId: requestId,
    sequence: request.server.platform.auditVault.listAll().length + 1,
    type: "request_received",
    actorUserId,
    tenantId: request.authPrincipal?.tenantId ?? systemTenantId(),
    occurredAt: new Date().toISOString(),
    summary:
      mutationClass === "admin_control_plane"
        ? `Admin/control setting changed through ${request.method} ${path} with status ${reply.statusCode}.`
        : `${request.method} ${path} completed with status ${reply.statusCode}.`,
    detail: {
      method: request.method,
      path,
      // The route template ("/api/chat/conversations/:id/messages"): ids out,
      // so analytics groups the same operation together.
      ...(request.routeOptions?.url ? { route: request.routeOptions.url } : {}),
      statusCode: reply.statusCode,
      mutationClass,
      authenticated: actorUserId !== "unauthenticated",
      actorId,
      apiKeyId: request.apiKeyPrincipal?.keyId,
      roles: request.authPrincipal?.roles ?? [],
      tenantId: request.authPrincipal?.tenantId ?? systemTenantId(),
      targetId: targetId === undefined ? undefined : String(targetId),
      reason,
      bodyKeys
    }
  });
};

const requiredApiKeyScopeForRoute = (
  method: string,
  url: string
): string | undefined => {
  if (
    method === "POST" &&
    (url === "/api/governed-actions/requests" ||
      /^\/api\/governed-actions\/requests\/[^/]+\/execute$/u.test(url))
  ) {
    return "action:execute";
  }

  if (isOpenAiEmbeddingsRoute(method, url)) {
    return "embedding:create";
  }

  if (isFederisQueryRoute(method, url) || isOpenAiResourceRoute(url)) {
    return "query:run";
  }

  if (isOpenAiModelsRoute(method, url)) {
    return "model:invoke";
  }

  return undefined;
};

const extractApiKeyCredential = (
  headers: Record<string, string | string[] | undefined>
): string | undefined => {
  const explicitHeader = headers["x-federis-api-key"];
  const explicitValue = Array.isArray(explicitHeader)
    ? explicitHeader[0]
    : explicitHeader;

  if (explicitValue?.trim()) {
    return explicitValue.trim();
  }

  const authorizationHeader = Array.isArray(headers.authorization)
    ? headers.authorization[0]
    : headers.authorization;
  const apiKeyMatch = authorizationHeader?.match(
    /^(?:ApiKey|FederisKey)\s+(.+)$/i
  );

  if (apiKeyMatch?.[1]?.trim()) {
    return apiKeyMatch[1].trim();
  }

  const bearerMatch = authorizationHeader?.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch?.[1]?.trim();

  if (/^federis_(?:platform|developer)_/.test(bearerToken ?? "")) {
    return bearerToken;
  }

  return undefined;
};

// Every denial the key checks themselves raise names Federis AI; anything else
// (the key store unreachable, a query failing) means the check could not
// complete — the request is denied as unavailable, never let through.
const isApiKeyDenial = (error: unknown): boolean =>
  error instanceof Error && /Federis AI/u.test(error.message);

const apiKeyErrorStatus = (error: unknown): number => {
  const message = error instanceof Error ? error.message : "";

  if (!isApiKeyDenial(error)) {
    return 503;
  }

  if (/quota/i.test(message)) {
    return 429;
  }

  if (/scope|required/i.test(message)) {
    return 403;
  }

  return 401;
};

const openAiErrorTypeForStatus = (
  statusCode: number
): "authentication_error" | "permission_error" | "rate_limit_error" | "api_error" => {
  if (statusCode === 503) {
    return "api_error";
  }

  if (statusCode === 429) {
    return "rate_limit_error";
  }

  if (statusCode === 403) {
    return "permission_error";
  }

  return "authentication_error";
};

const sendOpenAiRouteError = (
  reply: FastifyReply,
  statusCode: number,
  message: string,
  code: string
) =>
  reply.status(statusCode).send({
    error: {
      message,
      type: openAiErrorTypeForStatus(statusCode),
      param: null,
      code
    }
  });

const buildPostgresPool = (config: ApiConfig): Pool | undefined => {
  if (!config.FEDERIS_POSTGRES_URL) {
    return undefined;
  }

  return createPostgresPool({
    connectionString: config.FEDERIS_POSTGRES_URL,
    max: config.FEDERIS_POSTGRES_POOL_SIZE,
    connectionTimeoutMillis: config.FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS,
    ssl:
      config.FEDERIS_POSTGRES_SSL_MODE === "disable"
        ? false
        : {
            rejectUnauthorized:
              config.FEDERIS_POSTGRES_SSL_MODE === "verify-full"
          }
  });
};

export const createApp = (options?: {
  config?: ApiConfig | Record<string, unknown>;
  platform?: ReturnType<typeof buildPlatform>;
  chatRepository?: ChatRepository;
  chatArtifactRepository?: ChatArtifactRepository;
  chatMultimodalProvider?: ChatMultimodalProvider;
  chatPublicWebSearchProvider?: ChatPublicWebSearchProvider;
  contentModerationProvider?: ContentModerationProvider;
  chatCapabilityConfig?: Record<string, unknown>;
  gpuScheduler?: GpuSchedulerApi;
  /** The ledger side of Model Factory; PostgreSQL's when configured (tests inject one). */
  modelFactoryGovernance?: ModelFactoryGovernance;
}) => {
  const config = options?.config
    ? parseApiConfig(options.config)
    : loadApiConfig();
  // The organisation every record without a tenant of its own belongs to.
  configureDefaultTenantId(config.FEDERIS_ORGANIZATION_TENANT_ID);
  const postgresPool = buildPostgresPool(config);
  if (
    config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
    (!postgresPool || config.FEDERIS_CONTROL_PLANE_STORE_MODE !== "postgres")
  ) {
    throw new Error(
      "Durable control-plane storage is required outside local-demo. Configure PostgreSQL before creating the API application."
    );
  }
  const platform =
    options?.platform ??
    buildPlatform({
      enableDemoFailures: config.FEDERIS_ENABLE_FAILURE_INJECTION,
      config,
      ...(postgresPool ? { postgresPool } : {})
    });
  assertSecureBootstrap(config, platform);
  let chatCapabilityConfig = loadChatCapabilityConfig(
    options?.chatCapabilityConfig ?? process.env
  );
  if (
    config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped" ||
    config.FEDERIS_DEPLOYMENT_PROFILE === "on-prem"
  ) {
    const allowedHostSuffixes = parsePrivateHostSuffixes(
      config.FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES
    );
    for (const [name, endpoint] of [
      [
        "FEDERIS_CHAT_MULTIMODAL_ENDPOINT",
        chatCapabilityConfig.FEDERIS_CHAT_MULTIMODAL_ENDPOINT
      ],
      [
        "FEDERIS_CHAT_ARTIFACT_S3_ENDPOINT",
        chatCapabilityConfig.FEDERIS_CHAT_ARTIFACT_S3_ENDPOINT
      ]
    ] as const) {
      if (endpoint && !isPrivateNetworkUrl(endpoint, allowedHostSuffixes)) {
        throw new Error(
          `${name} must use a private-network endpoint for sovereign deployment profiles.`
        );
      }
    }
  }
  if (
    config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
    chatCapabilityConfig.FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE === "demo"
  ) {
    throw new Error(
      "The chat demonstration multimodal adapter is forbidden outside local-demo."
    );
  }
  if (
    config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
    chatCapabilityConfig.FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE === "demo"
  ) {
    throw new Error(
      "The chat demonstration public-web search adapter is forbidden outside local-demo."
    );
  }
  if (
    (config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped" ||
      config.FEDERIS_DEPLOYMENT_PROFILE === "on-prem") &&
    chatCapabilityConfig.FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE === "native"
  ) {
    // Silently disable native web search for sovereign profiles — egress is not permitted.
    chatCapabilityConfig = {
      ...chatCapabilityConfig,
      FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "disabled"
    };
  }
  if (
    config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
    chatCapabilityConfig.FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE !== "disabled" &&
    (chatCapabilityConfig.FEDERIS_CHAT_ARTIFACT_STORE_MODE !== "s3" ||
      config.FEDERIS_CONTROL_PLANE_STORE_MODE !== "postgres")
  ) {
    throw new Error(
      "Production multimodal chat requires PostgreSQL metadata and an external S3-compatible artifact store."
    );
  }
  const artifactObjectStore = buildArtifactObjectStore(chatCapabilityConfig);

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers['x-api-key']"
      ]
    }
  });

  // Register fail-closed error handler FIRST — before any routes or hooks
  registerFailClosedHandler(app);
  // Before any route: records each route's role gates (route-capabilities.ts).
  const routeCapabilities = new RouteCapabilities();
  app.addHook("onRoute", routeCapabilities.observe);
  app.decorate("routeCapabilities", routeCapabilities);

  app.decorate("config", config);
  app.decorate("platform", platform);
  app.decorate("egressPolicyEngine", platform.egressPolicyEngine);

  // Service health checker — probes infrastructure dependencies, enables fail-closed routing

  const serviceHealth = buildServiceHealthChecker({
    pool: postgresPool ?? null,
    opaUrl: config.FEDERIS_OPA_URL,
    retrievalUrl:
      config.FEDERIS_RETRIEVAL_PROVIDER_MODE !== "memory"
        ? (config.FEDERIS_OPENSEARCH_URL ??
          config.FEDERIS_QDRANT_URL ??
          config.FEDERIS_MILVUS_URL)
        : undefined,
    retrievalProvider: config.FEDERIS_RETRIEVAL_PROVIDER_MODE,
    retrievalAuth: config.FEDERIS_OPENSEARCH_API_KEY
      ? { apiKey: config.FEDERIS_OPENSEARCH_API_KEY }
      : config.FEDERIS_OPENSEARCH_USERNAME && config.FEDERIS_OPENSEARCH_PASSWORD
        ? {
            username: config.FEDERIS_OPENSEARCH_USERNAME,
            password: config.FEDERIS_OPENSEARCH_PASSWORD
          }
        : undefined,
    inferenceGatewayUrl:
      config.FEDERIS_INFERENCE_FABRIC_MODE === "gateway"
        ? config.FEDERIS_INFERENCE_GATEWAY_URL
        : undefined,
    inferenceGatewayAuthToken:
      config.FEDERIS_INFERENCE_FABRIC_MODE === "gateway"
        ? config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN
        : undefined,
    keycloakJwksUrl:
      config.FEDERIS_AUTH_MODE === "keycloak"
        ? config.FEDERIS_KEYCLOAK_JWKS_URL
        : undefined,
    fetcher: platform.integrationFetcher
  });
  serviceHealth.start();
  app.decorate("serviceHealth", serviceHealth);
  app.addHook("onClose", async () => serviceHealth.stop());
  // Inject health checker into QueryService for fail-closed infrastructure gates
  platform.queryService.serviceHealth = serviceHealth;
  app.decorate("chatCapabilityConfig", chatCapabilityConfig);
  const baseChatMultimodalProvider =
    options?.chatMultimodalProvider ??
    buildChatMultimodalProvider(
      chatCapabilityConfig,
      platform.integrationFetcher
    );
  // Wraps the configured provider so an image upload is analyzed by the
  // conversation's own selected model (when it can see images), and image
  // generation is served by it (when it generates images in its runtime),
  // before the external/demo/disabled provider above — vision models are deployed and selected
  // exactly like any other chat model, with no separate role/assignment
  // surface. See PerConversationVisionMultimodalProvider's doc comment in
  // chat-capabilities.ts.
  const chatMultimodalProvider = new PerConversationVisionMultimodalProvider(
    baseChatMultimodalProvider,
    async (modelId) => {
      const catalog = await platform.adminRegistry.getModelCatalog();
      const model = catalog.models.find((m) => m.id === modelId);
      if (!model?.endpointUrl) return undefined;
      return {
        id: model.id,
        endpointUrl: model.endpointUrl,
        providerModelId: model.providerModelId,
        runtimeTarget: model.runtimeTarget,
        ...(model.tritonBackend ? { tritonBackend: model.tritonBackend } : {}),
        ...(model.inputModalities ? { inputModalities: model.inputModalities } : {}),
        ...(model.outputModalities ? { outputModalities: model.outputModalities } : {}),
        ...(model.apiKey ? { apiKey: model.apiKey } : {})
      };
    },
    platform.integrationFetcher
  );
  app.decorate("chatMultimodalProvider", chatMultimodalProvider);
  // An external gateway reports what it serves (GET /v1/capabilities); read
  // it now and every minute, so chat offers only that.
  if (baseChatMultimodalProvider.refreshCapabilities) {
    void chatMultimodalProvider.refreshCapabilities();
    const capabilityRefresh = setInterval(() => void chatMultimodalProvider.refreshCapabilities(), 60_000);
    capabilityRefresh.unref();
    app.addHook("onClose", async () => clearInterval(capabilityRefresh));
  }
  app.decorate(
    "contentModerationProvider",
    options?.contentModerationProvider ?? buildContentModerationProvider(config, platform.integrationFetcher)
  );
  app.decorate(
    "chatPublicWebSearchProvider",
    options?.chatPublicWebSearchProvider ??
      buildChatPublicWebSearchProvider(
        chatCapabilityConfig,
        chatMultimodalProvider,
        platform.integrationFetcher
      )
  );
  app.decorate(
    "chatRepository",
    options?.chatRepository ??
      (postgresPool && config.FEDERIS_CONTROL_PLANE_STORE_MODE === "postgres"
        ? new PostgresChatRepository(postgresPool)
        : (() => {
            if (config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
              throw new Error(
                "Chat persistence requires a durable PostgreSQL store outside local-demo."
              );
            }
            return new InMemoryChatRepository();
          })())
  );
  app.decorate(
    "chatArtifactRepository",
    options?.chatArtifactRepository ??
      (postgresPool && config.FEDERIS_CONTROL_PLANE_STORE_MODE === "postgres"
        ? new PostgresChatArtifactRepository(postgresPool, artifactObjectStore)
        : (() => {
            if (config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
              throw new Error(
                "Chat artifact persistence requires PostgreSQL outside local-demo."
              );
            }
            return new InMemoryChatArtifactRepository(artifactObjectStore);
          })())
  );
  const chatRetentionInterval = setInterval(
    async () => {
      try {
        const purgedArtifacts = await app.chatArtifactRepository.purgeExpired(
          config.FEDERIS_CHAT_RETENTION_DAYS
        );
        const purged = await app.chatRepository.purgeExpired(
          config.FEDERIS_CHAT_RETENTION_DAYS
        );
        if (purged > 0) {
          app.log.info({ purged }, "Expired chat conversations purged");
        }
        if (purgedArtifacts > 0) {
          app.log.info({ purgedArtifacts }, "Expired chat artifacts purged");
        }
      } catch (error) {
        app.log.error({ error }, "Chat retention purge failed");
      }
    },
    24 * 60 * 60 * 1000
  );
  chatRetentionInterval.unref();
  app.addHook("onClose", async () => clearInterval(chatRetentionInterval));
  app.addHook("onClose", async () => platform.rateLimiter.close());
  app.addHook("onClose", async () => platform.semanticCache.close());
  // A configured GPU site holds the GPUs: scheduling reads and acts there.
  const gpuSite = loadGpuSite(config);
  if (gpuSite) app.decorate("gpuSite", gpuSite);
  const gpuScheduler =
    options?.gpuScheduler ??
    (config.FEDERIS_MODEL_DEPLOYMENT_MODE === "kubernetes"
      ? new GpuScheduler({
          client: gpuSite?.client ?? new K8sClient(),
          store: postgresPool ? new PgGpuModeStore(postgresPool) : new InMemoryGpuModeStore(),
          defaultMode: config.FEDERIS_GPU_DEFAULT_MODE,
          namespaces: [DEFAULT_SERVING_NAMESPACE],
          ...(postgresPool ? { pool: postgresPool } : {}),
          // Residents deployed before the model-id annotation: the catalog
          // model whose endpoint is that Deployment's Service.
          modelIdForDeployment: async (deployment) =>
            (await platform.adminRegistry.getModelCatalog()).models.find((model) => {
              try {
                if (!model.endpointUrl) return false;
                const onSite = gpuSite?.servedResource(model.endpointUrl);
                return (onSite ? onSite.name : new URL(model.endpointUrl).hostname.split(".")[0]) === deployment;
              } catch {
                return false;
              }
            })?.id
        })
      : config.FEDERIS_LOCAL_GPU_SCHEDULING_ENABLED
        ? createLocalGpuScheduler(app, config, {
            catalog: async () => (await platform.adminRegistry.getModelCatalog()).models,
            store: postgresPool ? new PgGpuModeStore(postgresPool) : new InMemoryGpuModeStore()
          })
        : undefined);
  if (gpuScheduler) app.decorate("gpuScheduler", gpuScheduler);
  // RBI MRMF runtime eligibility inputs (F06): each tenant's published
  // control profile and active assurance exceptions, loaded before the server
  // is ready and refreshed every 60 s, so eligibility never does I/O per
  // request. Without PostgreSQL the baseline profile applies.
  // RBI MRMF policy data (bundled, or the deployment's own files); invalid
  // data stops startup here.
  const mrmfPolicyData = loadMrmfPolicyData(config);
  const mrmfRuntimeGate = new MrmfRuntimeGate({
    mode: config.FEDERIS_MRMF_GATE_MODE,
    policy: mrmfPolicyData.policy,
    logging: { logger: app.log, shadowLogIntervalMs: config.FEDERIS_MRMF_GATE_SHADOW_LOG_INTERVAL_MS },
    streamRecheckIntervalMs: config.FEDERIS_MRMF_STREAM_RECHECK_INTERVAL_MS,
    ...(postgresPool
      ? {
          provider: new ActiveControlProfileProvider(
            new PostgresRuntimeGovernanceSource(postgresPool, config.FEDERIS_MRMF_DB_STATEMENT_TIMEOUT_MS),
            app.log,
            config.FEDERIS_MRMF_GATE_REFRESH_INTERVAL_MS,
            mrmfPolicyData.policy
          )
        }
      : {})
  });
  const restoreMrmfRuntimeGate = setMrmfRuntimeGate(mrmfRuntimeGate);
  app.addHook("onReady", async () => mrmfRuntimeGate.start());
  app.addHook("onClose", async () => {
    mrmfRuntimeGate.stop();
    restoreMrmfRuntimeGate();
  });
  let governanceOutboxWorker: MrmfOutboxWorker | undefined;
  if (postgresPool) {
    app.decorate("pg", { pool: postgresPool });
    app.addHook("onClose", async () => {
      await postgresPool.end();
    });

    // Every installation with a database delivers governance notifications
    // (a local stack included, so it behaves as production does).
    {
      const outboxWorker = new MrmfOutboxWorker({
        pool: postgresPool,
        provider: createNotificationProvider(config, app.log),
        logger: app.log,
        deliveryTimeoutMs: config.FEDERIS_GOVERNANCE_NOTIFY_TIMEOUT_MS,
        batchSize: config.FEDERIS_GOVERNANCE_OUTBOX_BATCH_SIZE,
        retry: {
          backoffBaseSeconds: config.FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS,
          backoffMaxSeconds: config.FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_MAX_SECONDS,
          maxAttempts: config.FEDERIS_GOVERNANCE_OUTBOX_MAX_ATTEMPTS
        },
        routing: mrmfPolicyData.routing,
        // Recipients' inboxes changed: their consoles re-read them now.
        onDelivered: (tenantId) => app.modelBuildNotificationBus.publish(tenantId, "governance-notifications")
      });
      governanceOutboxWorker = outboxWorker;
      // The interval retries failed deliveries; new events are delivered
      // as soon as the change that queued them completes (realtime signals).
      outboxWorker.schedulePeriodicProcessing(config.FEDERIS_GOVERNANCE_OUTBOX_POLL_INTERVAL_MS);
      // Registered after the pool's onClose hook, so (LIFO) it runs first:
      // clears the interval, aborts in-flight deliveries and waits for the
      // batch to unwind before the pool ends.
      app.addHook("onClose", async () => outboxWorker.stop());
    }

    // Scheduled scan: API keys near expiry or unused raise an alert.
    const apiKeyScan = new ApiKeyScanScheduler({
      pool: postgresPool,
      logger: app.log,
      metrics: platform.metricsRegistry,
      intervalMs: config.FEDERIS_API_KEY_SCAN_INTERVAL_MS,
      thresholds: {
        expiringWithinDays: config.FEDERIS_API_KEY_EXPIRY_WARNING_DAYS,
        unusedForDays: config.FEDERIS_API_KEY_UNUSED_DAYS
      }
    });
    app.decorate("apiKeyScan", apiKeyScan);
    app.addHook("onReady", async () => apiKeyScan.start());
    app.addHook("onClose", async () => apiKeyScan.stop());
  }

  // RBI MRMF §§37, 55 (F08): scheduled red-teaming of every active chat
  // model, judged by the governing tenant's guard model, and §54(7) drift
  // measured on each tenant's recorded traffic. Results are filed in the v2
  // ledger (structured log lines without PostgreSQL) and update the catalog
  // fields runtime eligibility reads. Registered after the pool's onClose
  // hook, so (LIFO) both stop before the pool ends.
  const monitoringRecorder = postgresPool
    ? new PostgresMonitoringResultRecorder(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE, app.log, config.FEDERIS_MRMF_MONITORING_ACTOR_ID)
    : new LogMonitoringResultRecorder(app.log);
  const governanceTenantOf = organizationTenantResolver(tenancyFromConfig(config).organizationTenantId);
  const registryModule = platform.modelRegistryModule;
  const mrmfServicePrincipal = {
    id: config.FEDERIS_MRMF_SERVICE_PRINCIPAL_ID,
    displayName: config.FEDERIS_MRMF_SERVICE_PRINCIPAL_NAME,
    role: config.FEDERIS_MRMF_SERVICE_PRINCIPAL_ROLE,
    department: config.FEDERIS_MRMF_SERVICE_PRINCIPAL_DEPARTMENT,
    region: config.FEDERIS_TARGET_REGION
  };
  app.decorate(
    "humanHandoffs",
    postgresPool ? new HumanHandoffRepository(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE) : undefined
  );
  // RBI MRMF §54(3)/(4): fairness and hallucination assessment of deployed
  // models and of staging deployments (pre-production validation).
  app.decorate(
    "modelAssessment",
    new ModelAssessmentService({
      datasets: new AssessmentDatasetStore(
        postgresPool ? new PostgresDurableRecordRepository(postgresPool) : inMemoryRecords(),
        loadAssessmentDataset(config.FEDERIS_ASSESSMENT_DATASET_PATH)
      ),
      answers: postgresPool ? new PostgresAnswerRecords(postgresPool) : new InMemoryAnswerRecords(),
      runs: postgresPool ? new PostgresAssessmentRunStore(postgresPool) : new InMemoryAssessmentRunStore(),
      onCacheWriteError: (error) => app.log.warn({ err: error, event: "mrmf.assessment.store_failed" }, "MRMF assessment answers or run could not be saved"),
      settings: assessmentSettingsFromConfig(config),
      inference: platform.inferenceProvider,
      principal: mrmfServicePrincipal,
      controlsFor: (tenantId, model) => mrmfRuntimeGate.tierControlsFor(tenantId, model.mrmf?.riskTier),
      ...(registryModule
        ? { guardModelIds: (tenantId: string, candidates: string[]) => registryModule.service.listGuardModels(tenantId, candidates) }
        : {}),
      fetcher: platform.integrationFetcher
    })
  );
  if (registryModule) {
    const redTeamRunner = new ScheduledRedTeamRunner({
      adminRegistry: platform.adminRegistry,
      metricsRegistry: platform.metricsRegistry,
      provider: new InProcessRedTeamProvider(platform.inferenceProvider, {
        timeoutMs: config.FEDERIS_MRMF_RED_TEAM_CALL_TIMEOUT_MS,
        concurrency: config.FEDERIS_MRMF_RED_TEAM_CONCURRENCY
      }),
      recorder: monitoringRecorder,
      attackSet: mrmfPolicyData.attackSet,
      governanceTenantOf,
      guardModelFor: async (tenantId) => (await registryModule.service.getRoleAssignment(tenantId))?.guardModelId,
      controlsFor: (tenantId, model) => mrmfRuntimeGate.tierControlsFor(tenantId, model.mrmf?.riskTier),
      principal: mrmfServicePrincipal,
      logger: app.log,
      intervalMs: config.FEDERIS_MRMF_RED_TEAM_INTERVAL_MS,
      initialDelayMs: config.FEDERIS_MRMF_RED_TEAM_INITIAL_DELAY_MS
    });
    app.addHook("onReady", async () => redTeamRunner.start());
    app.addHook("onClose", async () => redTeamRunner.stop());
  } else {
    app.log.info(
      { event: "mrmf.red_team.disabled" },
      "MRMF scheduled red-teaming is off: it needs the model registry (FEDERIS_MODEL_REGISTRY_ENABLED with PostgreSQL) for the tenant's guard model"
    );
  }
  if (postgresPool) {
    const statementTimeoutMs = config.FEDERIS_MRMF_DB_STATEMENT_TIMEOUT_MS;
    const tenantSource = new PostgresRuntimeGovernanceSource(postgresPool, statementTimeoutMs);
    const driftMonitor = new DriftMonitor({
      adminRegistry: platform.adminRegistry,
      source: new PostgresDriftTelemetrySource(postgresPool, () => tenantSource.listTenantIds(), statementTimeoutMs),
      recorder: monitoringRecorder,
      controlsFor: (tenantId, model) => mrmfRuntimeGate.tierControlsFor(tenantId, model.mrmf?.riskTier),
      logger: app.log,
      governanceTenantOf,
      maxSamplesPerWindow: config.FEDERIS_MRMF_DRIFT_MAX_SAMPLES_PER_WINDOW,
      trafficLookbackHours: config.FEDERIS_MRMF_DRIFT_TRAFFIC_LOOKBACK_HOURS
    });
    app.addHook("onReady", async () => driftMonitor.start(config.FEDERIS_MRMF_DRIFT_SWEEP_INTERVAL_MS));
    app.addHook("onClose", async () => driftMonitor.stop());
    // RBI MRMF §§19-20, 33: tier reviews that fall due (or are triggered
    // early by breaches and material changes) and committee-submission SLAs.
    const reviewScheduler = new MrmfReviewScheduler({
      adminRegistry: platform.adminRegistry,
      repository: new TierReviewRepository(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE),
      enterpriseRisk: new EnterpriseOversightRepository(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE),
      frameworkReminders: new FrameworkReviewReminderRepository(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE),
      listTenants: () => tenantSource.listTenantIds(),
      profileFor: (tenantId) => mrmfRuntimeGate.viewsFor(tenantId)[0]!.profile,
      governanceTenantOf,
      actorId: config.FEDERIS_MRMF_SERVICE_PRINCIPAL_ID,
      logger: app.log
    });
    app.addHook("onReady", async () => reviewScheduler.start(config.FEDERIS_MRMF_REVIEW_SWEEP_INTERVAL_MS));
    app.addHook("onClose", async () => reviewScheduler.stop());
  }
  app.decorate(
    "authenticate",
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const principal =
          request.authPrincipal ??
          (await resolveEffectivePrincipal(
            request,
            await verifyRequestPrincipal(request)
          ));
        request.authPrincipal = principal;
        request.user = buildRequestUser(principal);
      } catch (error) {
        if (isPostgresPoolTimeout(error)) throw error;
        request.server.platform.metricsRegistry.incrementCounter(
          "auth_rejections_total"
        );
        if (error instanceof UnverifiedTenantError) {
          return reply.status(403).send({
            productName: "Federis AI",
            errorCode: "FEDERIS-4030",
            message: "Your organization's tenant is not active. Contact your administrator."
          });
        }
        if (error instanceof AccountDeprovisionedError) {
          return reply.status(403).send({
            productName: "Federis AI",
            errorCode: "FEDERIS-4031",
            message: "Your account has been blocked. Contact your administrator."
          });
        }
        return reply.status(401).send({
          productName: "Federis AI",
          error:
            error instanceof Error ? error.message : "Authentication required."
        });
      }
    }
  );

  app.register(cors, {
    origin: buildCorsOriginResolver(config.FEDERIS_ALLOWED_ORIGINS)
  });

  // Keep the shared query and management budgets below. Give the remaining
  // registered routes (including internal catalog reads) their own budgets.
  app.register(rateLimit, {
    max: config.FEDERIS_MANAGEMENT_RATE_LIMIT_MAX,
    timeWindow: config.FEDERIS_RATE_LIMIT_WINDOW_MS,
    allowList: (request) =>
      routePathOf(request).startsWith("/api/") || isFederisQueryRoute(request.method, routePathOf(request)),
    keyGenerator: (request) => `${routePathOf(request)}:${request.ip}`
  });

  app.addHook("onRequest", async (request, reply) => {
    // story-027: subnet mismatch detection
    if (config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
      const sourceIp = request.ip;

      if (sourceIp && !isLocalhost(sourceIp)) {
        const expectedSubnets = parseExpectedSubnets(
          config.FEDERIS_EXPECTED_INTERNAL_SUBNETS
        );
        const { mismatch } = validateRequestSubnet(sourceIp, expectedSubnets);

        if (mismatch) {
          app.log.warn({
            event: "SUBNET_MISMATCH_ALERT",
            sourceIp,
            expectedSubnets,
            path: request.url
          });

          if (config.FEDERIS_SUBNET_MISMATCH_MODE === "block") {
            return reply.status(403).send({
              productName: "Federis AI",
              error:
                "Request source IP is outside the expected internal subnet."
            });
          }
        }
      }
    }

    if (!isFederisQueryRoute(request.method, routePathOf(request))) {
      // Management API: admin, quota, guardrails, keys, … Not the query lane
      // (limited below) and not health/metrics probes.
      if (routePathOf(request).startsWith("/api/")) {
        const managementResult = await app.platform.rateLimiter.check(
          RATE_LIMIT_KEYS.ipManagement(request.ip),
          config.FEDERIS_MANAGEMENT_RATE_LIMIT_MAX,
          config.FEDERIS_RATE_LIMIT_WINDOW_MS
        );
        if (!managementResult.allowed) {
          app.platform.metricsRegistry.incrementCounter("rate_limit_rejections_total");
          reply.header("retry-after", String(managementResult.retryAfter));
          return reply.status(429).send({
            productName: "Federis AI",
            error: "Rate limit exceeded for the management API."
          });
        }
      }
      return;
    }

    const ipRouteResult = await app.platform.rateLimiter.check(
      RATE_LIMIT_KEYS.ipRoute(request.ip, routePathOf(request)),
      config.FEDERIS_RATE_LIMIT_MAX,
      config.FEDERIS_RATE_LIMIT_WINDOW_MS
    );

    if (!ipRouteResult.allowed) {
      app.platform.metricsRegistry.incrementCounter(
        "rate_limit_rejections_total"
      );
      if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
        return sendOpenAiRouteError(
          reply,
          429,
          "Rate limit exceeded for the sovereign control plane query lane.",
          "rate_limit_exceeded"
        );
      }

      return reply.status(429).send({
        productName: "Federis AI",
        error: "Rate limit exceeded for the sovereign control plane query lane."
      });
    }
  });

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header(
      "permissions-policy",
      "camera=(), microphone=(), geolocation=(), interest-cohort=()"
    );
    reply.header("cache-control", "no-store");

    // Model catalog records can now carry a per-model `apiKey` (the
    // credential external_openai/Azure endpoints need — see
    // ApprovedModelRecordSchema.apiKey). Dozens of admin/model-risk-
    // governance routes read the catalog and echo full records back to the
    // admin UI as JSON; rather than auditing and patching every one of
    // those response sites individually (and re-auditing every new one
    // added later), redact it once here, at the one place every outgoing
    // response body actually passes through. String-level regex rather
    // than a full JSON parse/walk — cheap on the common case (no match at
    // all) and avoids needing to know the response shape. Real, in-process
    // callers that actually need the raw key (assessment-transport.ts,
    // inference-gateway's external_openai call) read it straight from
    // adminRegistry, never through this HTTP layer, so this can't break them.
    //
    // One exemption: the inference gateway's authoritative catalog pull
    // (GET /internal/inference-gateway/model-catalog) is the gateway's only
    // source of the upstream credentials it must present to external
    // endpoints. That route answers 200 only after its own constant-time
    // bearer check (every other outcome is a 401/503/304 with no catalog),
    // so the exemption is limited to exactly that authenticated response.
    const isAuthenticatedGatewayCatalogPull =
      request.routeOptions.url === "/internal/inference-gateway/model-catalog" &&
      reply.statusCode === 200;
    if (
      !isAuthenticatedGatewayCatalogPull &&
      typeof payload === "string" &&
      payload.includes('"apiKey"')
    ) {
      return payload.replace(
        /"apiKey"\s*:\s*"(?:[^"\\]|\\.)*"/g,
        '"apiKey":"***redacted***"'
      );
    }

    return payload;
  });

  app.addHook("preHandler", async (request, reply) => {
    const requiredApiKeyScope = requiredApiKeyScopeForRoute(
      request.method,
      routePathOf(request)
    );

    if (requiredApiKeyScope) {
      const rawApiKey = extractApiKeyCredential(request.headers);

      if (rawApiKey) {
        try {
          request.apiKeyPrincipal =
            await app.platform.adminRegistry.authenticateApiKey(
              rawApiKey,
              requiredApiKeyScope
            );
          app.platform.metricsRegistry.incrementCounter(
            "api_key_authentications_total"
          );

          const keyPrincipal = request.apiKeyPrincipal;

          // Entitlements: every key-authenticated request is checked against
          // the models and workspaces the key may reach (and a personal key
          // against its owner's own access). A check that cannot complete
          // denies (503); it never lets the request through.
          let entitlement: ApiKeyEntitlementDecision;
          try {
            const asked = entitlementRequestFrom({
              body: request.body,
              headers: request.headers,
              invokesModel: requiredApiKeyScope !== "action:execute",
              path: routePathOf(request)
            });
            const owner = keyPrincipal.ownerUserId
              ? (() => {
                  const ownerUser = app.platform.userDirectory.getUserById(keyPrincipal.ownerUserId);
                  return { exists: Boolean(ownerUser), workspaceIds: ownerUser?.workspaceIds ?? [] };
                })()
              : undefined;
            entitlement = evaluateApiKeyEntitlements(keyPrincipal, { ...asked, owner });
          } catch (error) {
            app.log.error({ err: error, keyId: keyPrincipal.keyId }, "api_key.entitlement_check_failed");
            entitlement = failClosedEntitlementDecision();
          }
          if (!entitlement.allowed) {
            app.platform.metricsRegistry.incrementCounter("api_key_entitlement_denials_total");
            request.log.warn(
              { keyId: keyPrincipal.keyId, code: entitlement.code },
              "api_key.entitlement_denied"
            );
            if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
              return sendOpenAiRouteError(reply, entitlement.status, entitlement.reason, entitlement.code.toLowerCase());
            }
            return reply.status(entitlement.status).send({
              productName: "Federis AI",
              errorCode: entitlement.code,
              error: entitlement.reason
            });
          }

          // Quota enforcement for API keys (agents, workflows, service accounts).
          // The key's rate limits travel on its principal — no extra DB query.
          const isInferenceApiKeyRoute =
            request.method === "POST" &&
            (routePathOf(request).startsWith("/api/query") ||
              routePathOf(request).includes("/messages") ||
              routePathOf(request).startsWith("/v1/chat/completions") ||
              routePathOf(request).startsWith("/v1/responses") ||
              routePathOf(request).startsWith("/v1/detections") ||
              routePathOf(request).startsWith("/v1/audio/") ||
              routePathOf(request).startsWith("/v1/images/") ||
              routePathOf(request).startsWith("/api/workflows/") ||
              routePathOf(request).startsWith("/api/agents/") ||
              routePathOf(request).startsWith("/api/governed-actions/"));

          if (isInferenceApiKeyRoute) {
            const keyRecord = keyPrincipal;

            if (
              keyRecord.rateLimitRpm != null ||
                keyRecord.rateLimitTokensPerMin != null ||
                keyRecord.maxConcurrentRequests != null
            ) {
              const tenantId = keyPrincipal.tenantId ?? systemTenantId();
              let quotaResult: Awaited<ReturnType<typeof app.platform.quotaEngine.checkApiKey>>;
              try {
                quotaResult = await app.platform.quotaEngine.checkApiKey({
                  keyId: keyPrincipal.keyId,
                  keyPrefix: keyPrincipal.keyPrefix,
                  tenantId,
                  rateLimitRpm: keyRecord.rateLimitRpm ?? null,
                  rateLimitTokensPerMin: keyRecord.rateLimitTokensPerMin ?? null,
                  maxConcurrentRequests: keyRecord.maxConcurrentRequests ?? null,
                  workflowLabel: keyRecord.workflowLabel ?? null
                });
              } catch (error) {
                if (isPostgresPoolTimeout(error)) throw error;
                // The quota could not be checked: deny, never skip it.
                app.log.error({ err: error, keyId: keyPrincipal.keyId }, "api_key.quota_check_failed");
                const denied = failClosedEntitlementDecision();
                if (denied.allowed) throw error;
                if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
                  return sendOpenAiRouteError(reply, 503, denied.reason, "api_key_entitlement_unavailable");
                }
                return reply.status(503).send({ productName: "Federis AI", errorCode: denied.code, error: denied.reason });
              }

              if (!quotaResult.allowed) {
                app.platform.metricsRegistry.incrementCounter(
                  "rate_limit_rejections_total"
                );
                for (const [h, v] of Object.entries(quotaResult.headers)) {
                  if (v !== undefined) reply.header(h, v);
                }
                if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
                  return sendOpenAiRouteError(
                    reply,
                    429,
                    quotaResult.reason ?? "Rate limit exceeded.",
                    "rate_limit_exceeded"
                  );
                }
                return reply.status(429).send({
                  productName: "Federis AI",
                  error: quotaResult.reason ?? "API key rate limit exceeded.",
                  limitType: quotaResult.limitType
                });
              }

              app.platform.quotaEngine.recordApiKey({
                keyId: keyPrincipal.keyId,
                tenantId
              });
              for (const [h, v] of Object.entries(quotaResult.headers)) {
                if (v !== undefined) reply.header(h, v);
              }
              reply.raw.once("finish", () => {
                void Promise.resolve(
                  app.platform.quotaEngine.releaseApiKey(tenantId, keyPrincipal.keyId)
                ).catch((err: unknown) =>
                  app.log.error({ err, keyId: keyPrincipal.keyId }, "Could not release the API key's concurrent request slot")
                );
              });
            }
          }

          return;
        } catch (error) {
          if (isPostgresPoolTimeout(error)) throw error;
          app.platform.metricsRegistry.incrementCounter(
            "api_key_auth_rejections_total"
          );
          const statusCode = apiKeyErrorStatus(error);
          if (statusCode === 503) {
            app.log.error({ err: error }, "api_key.authentication_unavailable");
          }
          const message =
            statusCode === 503
              ? "The API key could not be checked; the request is denied. Try again shortly."
              : error instanceof Error
                ? error.message
                : "Federis AI API key authentication failed.";

          if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
            return sendOpenAiRouteError(
              reply,
              statusCode,
              message,
              "api_key_authentication_failed"
            );
          }

          return reply.status(statusCode).send({
            productName: "Federis AI",
            error: message
          });
        }
      }
    }

    // User account status & rate limit checks
    const authHeader = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;

    if (authHeader) {
      try {
        const principal = await resolveEffectivePrincipal(
          request,
          await verifyRequestPrincipal(request)
        );
        const effectivePrincipal = {
          userId: principal.userId,
          roles: principal.roles,
          subject: principal.subject,
          ...(principal.tenantId ? { tenantId: principal.tenantId } : {}),
          ...(principal.claims ? { claims: principal.claims } : {})
        };

        if (postgresPool && config.FEDERIS_BOOTSTRAP_DATA_MODE === "external") {
          app.platform.userDirectory.replaceAll(
            await loadEmployeeDirectoryUsers(
              postgresPool,
              await deployableDefaultEmployeeModel(app)
            )
          );
        }
        request.authPrincipal = effectivePrincipal;
        request.user = buildRequestUser(effectivePrincipal);

        const operations = await app.platform.adminRegistry.getOperations();
        const user = operations.users.find((u) => u.id === principal.userId);

        if (user) {
          // 1. Suspension Check
          if (user.status === "SUSPENDED") {
            app.platform.metricsRegistry.incrementCounter(
              "auth_rejections_total"
            );
            if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
              return sendOpenAiRouteError(
                reply,
                403,
                "This user account is suspended. Access denied.",
                "account_suspended"
              );
            }
            return reply.status(403).send({
              productName: "Federis AI",
              error: "This user account is suspended. Access denied."
            });
          }

          // 2. Quota Engine check (department + user-level RPM, TPM, concurrency)
          // Only applied to inference routes to avoid overhead on health/metrics endpoints.
          const isInferenceRoute =
            request.method === "POST" &&
            (routePathOf(request).startsWith("/api/query") ||
              routePathOf(request).includes("/messages") ||
              routePathOf(request).startsWith("/v1/chat/completions") ||
              routePathOf(request).startsWith("/v1/responses") ||
              routePathOf(request).startsWith("/v1/detections") ||
              routePathOf(request).startsWith("/v1/audio/") ||
              routePathOf(request).startsWith("/v1/images/"));
          if (isInferenceRoute) {
            const tenantId = principal.tenantId ?? systemTenantId();
            const department =
              (user as { department?: string }).department ?? "default";
            // Department → workspace → user: the request also counts against
            // the workspace it is made in (one the user is a member of).
            const workspaceHeader = request.headers["x-federis-workspace-id"];
            const workspaceId = quotaWorkspaceFor({
              requested:
                (request.body as { workspaceId?: unknown } | undefined)?.workspaceId ??
                (Array.isArray(workspaceHeader) ? workspaceHeader[0] : workspaceHeader),
              memberships:
                app.platform.userDirectory.getUserById(user.id)?.workspaceIds ??
                (user as { workspaceIds?: string[] }).workspaceIds
            });
            let quotaResult;
            try {
              quotaResult = await app.platform.quotaEngine.acquire({
                tenantId,
                userId: user.id,
                department,
                workspaceId,
                requestId: request.id
              });
            } catch (error) {
              if (
                error instanceof Error &&
                error.message.startsWith("DURABLE_QUOTA_STORE_UNAVAILABLE:")
              ) {
                app.platform.metricsRegistry.incrementCounter(
                  "quota_store_unavailable_total"
                );
                if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
                  return sendOpenAiRouteError(
                    reply,
                    503,
                    "Quota policy storage is unavailable; request denied.",
                    "quota_store_unavailable"
                  );
                }
                return reply.status(503).send({
                  productName: "Federis AI",
                  error: "Quota policy storage is unavailable; request denied.",
                  errorCode: "QUOTA_STORE_UNAVAILABLE"
                });
              }
              throw error;
            }
            if (!quotaResult.allowed) {
              app.platform.metricsRegistry.incrementCounter(
                "rate_limit_rejections_total"
              );
              // Attach quota headers to 429 so clients can back off intelligently
              for (const [header, value] of Object.entries(
                quotaResult.headers
              )) {
                if (value !== undefined) reply.header(header, value);
              }
              if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
                return sendOpenAiRouteError(
                  reply,
                  429,
                  quotaResult.reason ?? "Rate limit exceeded.",
                  "rate_limit_exceeded"
                );
              }
              return reply.status(429).send({
                productName: "Federis AI",
                error: quotaResult.reason ?? "Rate limit exceeded.",
                limitType: quotaResult.limitType
              });
            }
            // acquire() already reserved the request in every scope; attach
            // informational headers.
            for (const [header, value] of Object.entries(quotaResult.headers)) {
              if (value !== undefined) reply.header(header, value);
            }
            // Release every slot it took (department, workspace and user)
            // when the response is sent, or when the connection closes first.
            const releaseQuota = () => {
              void quotaResult.release().catch((err: unknown) =>
                app.log.error({ err, tenantId, department }, "Could not release the request's concurrent quota slots")
              );
            };
            reply.raw.once("finish", releaseQuota);
            reply.raw.once("close", releaseQuota);
          }

          // Legacy per-user RPM fallback (for users with rateLimit set directly, no department)
          if (
            !isInferenceRoute &&
            user.rateLimit !== undefined &&
            user.rateLimit > 0
          ) {
            const userRouteResult = await app.platform.rateLimiter.check(
              RATE_LIMIT_KEYS.userRoute(user.id, routePathOf(request)),
              user.rateLimit,
              60000
            );

            if (!userRouteResult.allowed) {
              app.platform.metricsRegistry.incrementCounter(
                "rate_limit_rejections_total"
              );
              if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
                return sendOpenAiRouteError(
                  reply,
                  429,
                  "User rate limit exceeded.",
                  "rate_limit_exceeded"
                );
              }
              return reply.status(429).send({
                productName: "Federis AI",
                error: "User rate limit exceeded."
              });
            }
          }
        }
      } catch (error) {
        // The suspension and quota checks above did not run: never skip them.
        if (isPostgresPoolTimeout(error)) throw error;
        // Fall through; let normal auth checker reject if bypass is not allowed
      }
    }

    if (
      config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo" &&
      config.FEDERIS_AUTH_MODE === "disabled" &&
      config.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS
    ) {
      return;
    }

    if (
      config.FEDERIS_AUTH_MODE !== "keycloak" ||
      !isProtectedControlPlaneRoute(request.method, routePathOf(request))
    ) {
      return;
    }

    try {
      const principal =
        request.authPrincipal ??
        (await resolveEffectivePrincipal(
          request,
          await verifyRequestPrincipal(request)
        ));
      request.authPrincipal = {
        userId: principal.userId,
        roles: principal.roles,
        subject: principal.subject,
        ...(principal.tenantId ? { tenantId: principal.tenantId } : {}),
        ...(principal.claims ? { claims: principal.claims } : {})
      };
      request.user = buildRequestUser(principal);
      const body = request.body;
      const requestedUserId =
        routePathOf(request) === "/api/query"
          ? typeof body === "object" &&
            body !== null &&
            "userId" in body &&
            typeof body.userId === "string"
            ? body.userId
            : undefined
          : routePathOf(request) === "/v1/chat/completions" || routePathOf(request) === "/v1/responses"
            ? typeof body === "object" &&
              body !== null &&
              "user" in body &&
              typeof body.user === "string"
              ? body.user
              : undefined
            : undefined;

      if (requestedUserId && requestedUserId !== principal.userId) {
        app.platform.metricsRegistry.incrementCounter(
          "auth_subject_mismatch_total"
        );
        if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
          return sendOpenAiRouteError(
            reply,
            403,
            "Authenticated subject is not allowed to submit for this user.",
            "subject_mismatch"
          );
        }

        return reply.status(403).send({
          productName: "Federis AI",
          error: "Authenticated subject is not allowed to submit for this user."
        });
      }
    } catch (authErr) {
      if (isPostgresPoolTimeout(authErr)) throw authErr;
      app.platform.metricsRegistry.incrementCounter("auth_rejections_total");
      app.log.warn(
        {
          err: authErr,
          url: request.url,
          hasAuthHeader: !!request.headers.authorization
        },
        "preHandler auth rejection"
      );
      if (authErr instanceof UnverifiedTenantError) {
        return reply.status(403).send({
          productName: "Federis AI",
          errorCode: "FEDERIS-4030",
          message: "Your organization's tenant is not active. Contact your administrator."
        });
      }
      if (authErr instanceof AccountDeprovisionedError) {
        return reply.status(403).send({
          productName: "Federis AI",
          errorCode: "FEDERIS-4031",
          message: "Your account has been blocked. Contact your administrator."
        });
      }
      if (isOpenAiCompatibleRoute(request.method, routePathOf(request))) {
        return sendOpenAiRouteError(
          reply,
          401,
          "Valid Keycloak bearer token or scoped Federis AI API key required for OpenAI-compatible access.",
          "authentication_required"
        );
      }

      return reply.status(401).send({
        productName: "Federis AI",
        error:
          "Valid Keycloak bearer token required for Federis AI query access."
      });
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    try {
      appendHttpMutationAudit(request, reply);
    } catch (error) {
      app.log.error(
        { error, method: request.method, url: request.url },
        "HTTP mutation audit append failed"
      );
    }
  });

  let engineHealthTimer: ReturnType<typeof setInterval> | undefined;
  app.addHook("onClose", async () => {
    if (engineHealthTimer) clearInterval(engineHealthTimer);
  });
  app.addHook("onReady", async () => {
    if (app.platform.adminRegistry.initialize) {
      await app.platform.adminRegistry.initialize();
    }

    // Seed OPA's model_catalog data document at boot so the fallback in
    // federis-control-plane.rego (requested_model_policy) has something to
    // read on day one, rather than staying empty until the next admin
    // catalog mutation triggers a sync (see syncModelCatalogToOpa).
    await syncModelCatalogToOpa(app);

    // Same idea, but pushing the live catalog to the inference gateway so a
    // freshly (re)started gateway pod picks up admin-added models
    // immediately instead of staying pinned to its static bootstrap file
    // until the next catalog mutation (see syncModelCatalogToInferenceGateway).
    await syncModelCatalogToInferenceGateway(app);

    // One inference provider per self-hosted runtime engine (see
    // reconcileRuntimeEngineProviders) — also folds older per-model cards.
    await reconcileRuntimeEngineProviders(app).catch((err: unknown) =>
      app.log.warn({ err }, "Could not reconcile runtime engine providers at startup")
    );
    // Engine provider status is measured, not typed: re-checked every minute
    // where the platform runs the model servers (kubernetes deployment
    // mode); elsewhere only on request (GET /api/admin/llm-providers).
    if (config.FEDERIS_MODEL_DEPLOYMENT_MODE === "kubernetes") {
      const runEngineHealth = () =>
        void checkRuntimeEngineHealth(app).catch((err: unknown) => app.log.warn({ err }, "Runtime engine health check failed"));
      runEngineHealth();
      engineHealthTimer = setInterval(runEngineHealth, 60_000);
      engineHealthTimer.unref();
    }

    if (config.FEDERIS_BOOTSTRAP_DATA_MODE === "external" && postgresPool) {
      // A configured default that's no longer deployable (retired or
      // purged) is skipped, not fatal: the platform runs without a default
      // until one is deployed.
      const defaultModelId = await deployableDefaultEmployeeModel(app);
      if (config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID && !defaultModelId) {
        app.log.warn(
          { defaultModelId: config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID },
          "Configured default employee model is not deployable under the governance catalog; no default model is granted."
        );
      }

      const users = await loadEmployeeDirectoryUsers(
        postgresPool,
        defaultModelId
      );
      app.platform.userDirectory.replaceAll(users);
      app.log.info(
        { activeEmployeeCount: users.length, defaultModelId },
        "Loaded external Federis AI employee directory."
      );
    }

    // story-020: fail-closed check — refuse to start if SPIRE socket is unreachable.
    // Throws a fatal error when FEDERIS_WORKLOAD_IDENTITY_MODE=spiffe and
    // FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE=workload-api but the agent
    // socket is not reachable, preventing the server from accepting requests
    // without a valid workload identity.
    await assertSpireWorkloadApiReachable(config);

    // Initialize dynamic SPIRE Workload API client
    initializeSpireWorkloadClient(config);

    // Initialize Keycloak Admin API client (for SSO session/stats queries)
    const kcAdmin = initKeycloakAdmin(config);
    if (kcAdmin) {
      app.log.info("Keycloak Admin API client initialized");
    }

    app.log.debug({ routes: app.printRoutes() }, "Registered routes");
  });

  // RBI MRMF §§17-20, 29-35: the governance evidence already on the catalog
  // records (Model Factory approvals, Final Validation Reports, RMCB
  // oversight approvals) recorded once in the ledger, after the registry and
  // the MRMF gate are ready. Idempotent; in the background, so a slow or
  // failing pass never holds up the start.
  if (postgresPool) {
    const ledgerEvidence = new LedgerEvidenceRecorder(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE);
    app.addHook("onReady", async () => {
      void Promise.resolve(app.platform.adminRegistry.getModelCatalog())
        .then((catalog) => recordLedgerEvidenceForCatalog(ledgerEvidence, catalog.models, governanceTenantOf, app.log))
        .catch((err: unknown) => app.log.warn({ err, event: "mrmf.ledger_evidence.failed" }, "mrmf.ledger_evidence.failed"));
    });
  }

  app.register(healthRoutes);
  app.register(bootstrapRoutes);
  // The state-changing actions the signed-in person may take, from the same
  // role gates the routes enforce (route-capabilities.ts). The console shows
  // an action only when its route is listed here.
  app.get("/api/admin/capabilities", { preValidation: [app.authenticate] }, async (request) => ({
    operations: routeCapabilities.allowed(request.authPrincipal?.roles ?? [])
  }));
  app.register(chatRoutes);
  app.register(controlCenterRoutes);
  app.register(queryRoutes);
  app.register(openAiCompatibleRoutes);
  app.register(auditRoutes);
  app.register(adminRoutes);
  app.register(controlPlaneAnalyticsRoutes);
  app.register(observabilityRoutes);
  app.register(embeddingProvidersRoutes);
  app.register(guardrailsRulesRoutes);
  app.register(sovereigntyEnforcementRoutes);
  app.register(sovereigntyOverviewRoutes);
  app.register(metricsRoutes);

  // Shared model-catalog-change notification bus — decorated here (not
  // constructed inside model-builds.ts's own plugin scope, which is where
  // this used to live) so validation endpoints can publish on the exact same
  // bus the admin UI's SSE stream subscribes to.
  const modelBuildNotificationBus: ModelBuildNotificationBus = config.FEDERIS_NOTIFICATIONS_REDIS_URL
    ? new RedisModelBuildNotificationBus(config.FEDERIS_NOTIFICATIONS_REDIS_URL, app.log)
    : postgresPool
    ? new PostgresModelBuildNotificationBus(postgresPool, app.log)
    : new InProcessModelBuildNotificationBus();
  app.decorate("modelBuildNotificationBus", modelBuildNotificationBus);
  app.addHook("onClose", async () => {
    await modelBuildNotificationBus.close();
  });

  // Realtime signals: every successful change tells its tenant's open
  // consoles what kind of thing changed (routes/realtime.ts).
  addRealtimeSignals(app, {
    bus: modelBuildNotificationBus,
    onGovernanceChange: () => governanceOutboxWorker?.kick()
  });
  const restoreGovernanceChangeListener = setGovernanceChangeListener((tenantId, topic, userId) => {
    modelBuildNotificationBus.publish(tenantId, topic, userId);
    if (!userId) governanceOutboxWorker?.kick();
  });
  app.addHook("onClose", async () => restoreGovernanceChangeListener());
  const realtimeHub = new RealtimeHub(modelBuildNotificationBus, {
    heartbeatMs: config.FEDERIS_REALTIME_HEARTBEAT_MS,
    coalesceMs: config.FEDERIS_REALTIME_COALESCE_MS,
    maxConnections: config.FEDERIS_REALTIME_MAX_CONNECTIONS,
    maxConnectionsPerUser: config.FEDERIS_REALTIME_MAX_CONNECTIONS_PER_USER,
    maxMessagesPerInterval: config.FEDERIS_REALTIME_MAX_MESSAGES_PER_HEARTBEAT,
    maxBufferedBytes: config.FEDERIS_REALTIME_MAX_BUFFERED_BYTES
  }, (size) => app.platform.metricsRegistry.setGauge("realtime_connections", size));
  // Before the bus closes (hooks run in reverse): clients are told to reconnect.
  app.addHook("onClose", async () => realtimeHub.close());
  registerWebsocketSupport(app);
  app.register(realtimeRoutes({ hub: realtimeHub }));

  // Without a ledger there is none: Model Factory then refuses approval and
  // deploy (fail closed) rather than skip the business case and attestations.
  app.decorate(
    "modelFactoryGovernance",
    options?.modelFactoryGovernance ??
      (postgresPool ? new PostgresModelFactoryGovernance(postgresPool, config.FEDERIS_DEPLOYMENT_PROFILE) : undefined)
  );
  app.register(modelBuildRoutes);

  // Community Edition API keys, identity resources, GPU scheduling, and policy simulation
  app.register(apiKeyRoutes);
  app.register(departmentAdminRoutes);
  app.register(workspaceAdminRoutes);
  app.register(dataDomainAdminRoutes);
  app.register(userInvitationRoutes, {});
  app.register(myApiKeyRoutes);
  app.register(databaseCatalogAdminRoutes);
  app.register(modelRegistryAdminRoutes);
  app.register(knowledgeEmbeddingAdminRoutes);
  app.register(gpuSchedulingRoutes);
  app.register(registerTenantAdminRoutes);
  app.register(policySimulationRoutes);
  app.register(quotaAdminRoutes);
  app.register(egressPolicyRoutes);
  app.register(platformSettingsRoutes);
  app.register(languageConfigRoutes);
  app.register(promptTemplateRoutes);

  return app;
};
