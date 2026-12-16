import type { Pool } from "pg";
import type { ApiConfig } from "../config.js";
import type { InferenceProvider, MetricsRegistry, UserDirectory } from "../../domain/ports.js";
import { buildInferenceProvider } from "../inference-provider.js";
import { evaluateModelDeploymentEligibility } from "../model-governance.js";
import type { AdminRegistry } from "../admin-registry.js";
import { ModelRegistryRepository } from "./model-registry-repository.js";
import { ModelRoleAssignmentRepository } from "./model-role-assignment-repository.js";
import { writesText } from "@federis/contracts";
import { hfChatTemplate, isGuardModelTemplate } from "../hf-chat-template.js";
import { ModelRegistryService, type DeployedModelLookup, type GuardModeLookup } from "./model-registry-service.js";
import { LlmReranker } from "./llm-reranker.js";
import { ModelContentRiskJudge } from "../guard-model.js";

export type ModelRegistryModule = {
  service: ModelRegistryService;
  reranker: LlmReranker;
  /** Model-judged content risks for guardrails (answering model as judge; guard model for bias). */
  riskJudge: ModelContentRiskJudge;
  /** The module's governed inference path, shared by internal model calls (e.g. MRMF red-teaming). */
  inference: InferenceProvider;
};

export const buildModelRegistryModule = (deps: {
  pool: Pool;
  config: ApiConfig;
  metricsRegistry: MetricsRegistry;
  userDirectory: UserDirectory;
  integrationFetcher: typeof fetch;
  // adminRegistry isn't constructed yet at the point platform.ts builds this
  // module (same ordering constraint retrievalEngine's source-trust lookup
  // already works around) — a getter closes over whatever platform.ts
  // assigns once it exists, rather than requiring it up front.
  getAdminRegistry: () => AdminRegistry | undefined;
}): ModelRegistryModule => {
  const { pool, config, userDirectory, integrationFetcher } = deps;

  // The platform's real, governed model catalog IS the "deployed models"
  // list the admin UI shows — reuses the exact same eligibility check
  // query-service.ts gates live inference on (status APPROVED + MRMF
  // lifecycleState ACTIVE), so "assignable here" always matches "actually
  // usable for inference," never a looser or stricter notion of "deployed."
  // Capability match comes from the catalog model's own `task` field
  // (vLLM's `--task` at deploy time: "embed" -> embedding, "generate"/unset
  // -> chat_completion) — the same field the admin UI's own dropdown
  // filtering (deployedChatModels vs deployedEmbeddingModels) already keys
  // off, so a model that's offered in a role's dropdown always passes here.
  const deployedModelLookup: DeployedModelLookup = async (_tenantId, modelId, capability) => {
    const registry = deps.getAdminRegistry();
    if (!registry) return false;
    const catalog = await registry.getModelCatalog();
    const model = catalog.models.find((m) => m.id === modelId);
    if (!model || !evaluateModelDeploymentEligibility(model).eligible) return false;
    // chat_completion roles are text tasks: a diffusion model generates,
    // but not text.
    return capability === "embedding" ? model.task === "embed" : writesText(model);
  };

  // A guard model is told apart by its chat template (hf-chat-template.ts).
  // Remembered per source repo once the template has been read; an
  // unreadable one (offline, egress denied) is tried again after a while —
  // Auto asks on every chat turn (routes/model-pairing.ts), and mustn't wait
  // on a fetch that can't succeed each time.
  const templateKinds = new Map<string, "guard" | "judge">();
  const unreadableUntil = new Map<string, number>();
  const guardModeLookup: GuardModeLookup = async (_tenantId, modelId) => {
    const model = (await deps.getAdminRegistry()?.getModelCatalog())?.models.find((m) => m.id === modelId);
    if (!model?.providerModelId || !writesText(model)) return "judge";
    const repo = model.providerModelId;
    const known = templateKinds.get(repo);
    if (known) return known;
    if ((unreadableUntil.get(repo) ?? 0) > Date.now()) return "judge";
    const template = await hfChatTemplate(repo, { fetcher: integrationFetcher });
    if (template === undefined) {
      unreadableUntil.set(repo, Date.now() + 5 * 60_000);
      return "judge";
    }
    const kind = isGuardModelTemplate(template) ? "guard" : "judge";
    templateKinds.set(repo, kind);
    return kind;
  };

  const service = new ModelRegistryService(
    new ModelRegistryRepository(pool, config.FEDERIS_DEPLOYMENT_PROFILE),
    new ModelRoleAssignmentRepository(pool),
    deployedModelLookup,
    guardModeLookup
  );

  // Own InferenceProvider instance for the same reason query-generation.ts/
  // query-router.ts each have one — the "real" one used for user-facing
  // answers isn't constructed until much later in platform.ts, right before
  // `new QueryService(...)`; buildInferenceProvider() is a stateless
  // factory, so a second instance from the same config is safe and cheap.
  const rerankerInferenceProvider = buildInferenceProvider(deps.metricsRegistry, {
    enableDemoFailures: true,
    fabricMode: config.FEDERIS_INFERENCE_FABRIC_MODE,
    ...(config.FEDERIS_INFERENCE_GATEWAY_URL ? { gatewayUrl: config.FEDERIS_INFERENCE_GATEWAY_URL } : {}),
    gatewayTimeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
    ...(config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN
      ? { gatewayAuthToken: config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN }
      : {}),
    externalLlmMode: config.FEDERIS_EXTERNAL_LLM_MODE,
    ...(config.FEDERIS_EXTERNAL_LLM_BASE_URL ? { externalLlmBaseUrl: config.FEDERIS_EXTERNAL_LLM_BASE_URL } : {}),
    ...(config.FEDERIS_EXTERNAL_LLM_API_KEY ? { externalLlmApiKey: config.FEDERIS_EXTERNAL_LLM_API_KEY } : {}),
    externalLlmModelIds: config.FEDERIS_EXTERNAL_LLM_MODELS.split(",").map((id) => id.trim()).filter(Boolean),
    externalLlmTimeoutMs: config.FEDERIS_EXTERNAL_LLM_TIMEOUT_MS,
    bedrockMode: config.FEDERIS_BEDROCK_MODE,
    bedrockRegion: config.FEDERIS_BEDROCK_REGION,
    ...(config.FEDERIS_BEDROCK_ACCESS_KEY_ID ? { bedrockAccessKeyId: config.FEDERIS_BEDROCK_ACCESS_KEY_ID } : {}),
    ...(config.FEDERIS_BEDROCK_SECRET_ACCESS_KEY
      ? { bedrockSecretAccessKey: config.FEDERIS_BEDROCK_SECRET_ACCESS_KEY }
      : {}),
    bedrockModelIds: config.FEDERIS_BEDROCK_MODELS.split(",").map((id) => id.trim()).filter(Boolean),
    bedrockTimeoutMs: config.FEDERIS_BEDROCK_TIMEOUT_MS,
    tritonUrl: config.FEDERIS_TRITON_RUNTIME_URL,
    tritonTimeoutMs: config.FEDERIS_TRITON_RUNTIME_TIMEOUT_MS,
    rayServeUrl: config.FEDERIS_RAY_SERVE_RUNTIME_URL,
    rayServeTimeoutMs: config.FEDERIS_RAY_SERVE_RUNTIME_TIMEOUT_MS,
    fetcher: integrationFetcher,
    deploymentProfile: config.FEDERIS_DEPLOYMENT_PROFILE,
    retryBaseDelayMs: config.FEDERIS_INFERENCE_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: config.FEDERIS_INFERENCE_RETRY_MAX_DELAY_MS,
    retryOnRateLimit: config.FEDERIS_INFERENCE_RETRY_ON_RATE_LIMIT,
    maxConcurrentRequests: config.FEDERIS_INFERENCE_MAX_CONCURRENT_REQUESTS,
    circuitResetMs: config.FEDERIS_INFERENCE_CIRCUIT_RESET_MS
  });

  const reranker = new LlmReranker(rerankerInferenceProvider, userDirectory, service);
  const riskJudge = new ModelContentRiskJudge(rerankerInferenceProvider, service);

  return { service, reranker, riskJudge, inference: rerankerInferenceProvider };
};
