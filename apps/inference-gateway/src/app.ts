import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";

import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import {
  ApprovedModelCatalogSchema,
  isOpenAiCompatibleEngine,
  runtimeSupportsToolCalling,
  EmbeddingsRequestSchema,
  InferenceFabricRequestSchema,
  InferenceFabricResponseSchema,
  resolveTritonInferUrl,
  type ApprovedModelCatalog,
  type InferenceFabricRequest,
  type InferenceFabricResponse,
  type InferenceFabricStreamChunk
} from "@federis/contracts";
import { z } from "zod/v3";

import {
  findApprovedModel,
  loadApprovedModelCatalog
} from "./model-catalog.js";
import {
  InMemoryInferenceQueueBackend,
  type InferenceQueueBackend,
  type InferenceJob,
  RedisInferenceQueueBackend
} from "./queue.js";
import {
  InMemoryPriorityQueueBackend,
  RedisPriorityQueueBackend,
  createPriorityQueueClient
} from "./priority-queue.js";
import {
  buildMockInferenceResponse,
  callAnthropic,
  callBedrock,
  callRayServe,
  callTriton,
  callTritonStream,
  callVllm,
  callVllmEmbedding,
  callVllmStream,
  callNvidiaNim,
  loadTritonModel,
  unloadTritonModel,
  InferenceUpstreamError
} from "./runtime.js";
import {
  InMemoryPrefixCacheRouter,
  type PrefixCacheRouter
} from "./prefix-cache.js";
import { FederiseBatchOptimizer, type BatchOptimizer } from "./batch-optimizer.js";
import { IntelligentModelRouter, type ModelInstance } from "./model-router.js";
import { MfuRecoveryController, VllmMfuMetricsProvider } from "./mfu-recovery.js";
import { CatalogSync, redactCatalogApiKeys } from "./catalog-sync.js";

const optionalUrl = z
  .string()
  .trim()
  .url()
  .optional()
  .transform((value) => value || undefined);
const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined);
const vllmModelUrlMap = z
  .string()
  .trim()
  .optional()
  .transform((value, context) => {
    if (!value) return {};

    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS must be valid JSON."
      });
      return z.NEVER;
    }

    const result = z.record(z.string().url()).safeParse(parsed);
    if (!result.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS must be a JSON object mapping model IDs to OpenAI-compatible chat completion URLs."
      });
      return z.NEVER;
    }

    return result.data;
  });

const GatewayConfigSchema = z
  .object({
    FEDERIS_INFERENCE_GATEWAY_PROBE_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    FEDERIS_INFERENCE_GATEWAY_HOST: z.string().default("0.0.0.0"),
    FEDERIS_INFERENCE_GATEWAY_PORT: z.coerce
      .number()
      .int()
      .positive()
      .default(8081),
    FEDERIS_INFERENCE_GATEWAY_MODE: z
      .enum(["mock", "vllm_openai", "triton_http", "ray_serve", "nvidia_nim"])
      .default("mock"),
    // Largest request the gateway accepts: generation requests carry the
    // current turn's images (base64) for models that read them — above the
    // API's own OpenAI-compatible request limit (36 MiB).
    // Amazon Bedrock (runtimeTarget "bedrock", Converse API, SigV4).
    FEDERIS_INFERENCE_GATEWAY_BEDROCK_REGION: z.string().min(1).default("us-east-1"),
    FEDERIS_INFERENCE_GATEWAY_BEDROCK_ACCESS_KEY_ID: z.string().min(1).optional(),
    FEDERIS_INFERENCE_GATEWAY_BEDROCK_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    FEDERIS_INFERENCE_GATEWAY_BEDROCK_SESSION_TOKEN: z.string().min(1).optional(),
    FEDERIS_INFERENCE_GATEWAY_MAX_REQUEST_BYTES: z.coerce.number().int().min(1_048_576).max(209_715_200).default(41_943_040),
    FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    FEDERIS_INFERENCE_GATEWAY_VLLM_URL: z
      .string()
      .url()
      .default(
        "http://vllm-router.inference-services.svc.cluster.local:8000/v1/chat/completions"
      ),
    FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS: vllmModelUrlMap,
    FEDERIS_INFERENCE_GATEWAY_NIM_URL: z
      .string()
      .url()
      .default(
        "http://nim.inference-services.svc.cluster.local:8000/v1/chat/completions"
      ),
    FEDERIS_INFERENCE_GATEWAY_TRITON_URL: optionalUrl,
    FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL: optionalUrl,
    FEDERIS_INFERENCE_GATEWAY_DEFAULT_MODEL: z
      .string()
      .default("mistralai/Mistral-7B-Instruct-v0.3"),
    FEDERIS_INFERENCE_GATEWAY_API_KEY: optionalString,
    // Sent as `reasoning_effort` to OpenAI-compatible self-hosted engines
    // (vLLM, Ollama) when set; unset leaves each model's own default.
    // "none" turns a thinking model's hidden reasoning off — on a small
    // local GPU that reasoning is most of each answer's latency.
    FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT: z.enum(["none", "low", "medium", "high"]).optional(),
    // Diagnosing only, off unless set: a folder where the exact request body
    // of a call whose reply came back empty is saved (it holds the
    // conversation, so set it only on a machine where that may be kept).
    FEDERIS_INFERENCE_GATEWAY_EMPTY_REPLY_DUMP_DIR: optionalString,
    FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: z
      .enum(["disabled", "bearer"])
      .default("disabled"),
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: optionalString,
    FEDERIS_INFERENCE_GATEWAY_ALLOWED_ORIGINS: z.string().default("*"),
    FEDERIS_INFERENCE_GATEWAY_ROLE: z
      .enum(["api", "worker", "hybrid"])
      .default("api"),
    // Direct queue state is process-local and loses jobs/results on restart.
    // Keep it available only when explicitly selected by isolated tests.
    FEDERIS_INFERENCE_QUEUE_MODE: z.enum(["direct", "redis"]).default("redis"),
    FEDERIS_INFERENCE_QUEUE_REDIS_URL: optionalUrl,
    FEDERIS_INFERENCE_QUEUE_NAME: z.string().default("federis-inference-jobs"),
    FEDERIS_INFERENCE_QUEUE_RESULT_TTL_SEC: z.coerce
      .number()
      .int()
      .positive()
      .default(300),
    FEDERIS_INFERENCE_QUEUE_WAIT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    FEDERIS_INFERENCE_QUEUE_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(250),
    FEDERIS_INFERENCE_WORKER_CONCURRENCY: z.coerce
      .number()
      .int()
      .positive()
      .default(1),
    // Bootstrap catalog only. In authoritative mode (CATALOG_SOURCE_URL set)
    // it is installed as revision 0 and never served — see catalog-sync.ts.
    FEDERIS_MODEL_CATALOG_PATH: optionalString,
    // Authoritative catalog source: federis-api's
    // GET /internal/inference-gateway/model-catalog (full URL, e.g.
    // http://federis-api.federis-system.svc.cluster.local:4000/internal/inference-gateway/model-catalog).
    // Every replica of every role pulls it itself (startup + ETag
    // revalidation every POLL_INTERVAL_MS), so no replica depends on a push
    // reaching it — the push-only design left any replica the Service didn't
    // route the push to (other api replicas, every worker, every restarted
    // pod) on a stale catalog indefinitely. Authenticated with
    // FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN. Unset = legacy static mode.
    FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL: optionalUrl,
    FEDERIS_INFERENCE_GATEWAY_CATALOG_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    // Longest time since the last successful contact with the catalog
    // source during which the last-known-good catalog is still served.
    // Beyond it the replica fails closed (not ready, admission 503).
    // Required with CATALOG_SOURCE_URL — deliberately no default: the
    // production value is a governance decision per environment.
    FEDERIS_INFERENCE_GATEWAY_CATALOG_MAX_AGE_MS: z.coerce
      .number()
      .int()
      .positive()
      .optional(),
    FEDERIS_INFERENCE_PRIORITY_QUEUE_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    FEDERIS_INFERENCE_MODEL_INSTANCES: z
      .string()
      .optional()
      .transform((value) => {
        if (!value) return [];
        try {
          return JSON.parse(value) as Array<{ id: string; url: string; modelId: string }>;
        } catch {
          return [];
        }
      }),
    FEDERIS_MFU_RECOVERY_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    FEDERIS_MFU_RECOVERY_SAMPLING_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(2000),
    FEDERIS_MFU_RECOVERY_TARGET_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(5000),
    FEDERIS_MFU_RECOVERY_FLOOR: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(0.3),
    FEDERIS_MFU_RECOVERY_DROP_THRESHOLD: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(0.2),
    FEDERIS_MFU_THEORETICAL_PEAK_TPS: z
      .string()
      .optional()
      .transform((value) => {
        if (!value) return {};
        try {
          return JSON.parse(value) as Record<string, number>;
        } catch {
          return {};
        }
      })
  })
  .superRefine((config, context) => {
    if (
      config.FEDERIS_INFERENCE_QUEUE_MODE === "redis" &&
      !config.FEDERIS_INFERENCE_QUEUE_REDIS_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Redis queue mode requires FEDERIS_INFERENCE_QUEUE_REDIS_URL."
      });
    }

    if (
      config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE === "bearer" &&
      !config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Bearer-protected inference gateway mode requires FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN."
      });
    }

    if (config.FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL) {
      if (!config.FEDERIS_INFERENCE_GATEWAY_CATALOG_MAX_AGE_MS) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL requires FEDERIS_INFERENCE_GATEWAY_CATALOG_MAX_AGE_MS."
        });
      }
      if (!config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL requires FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN."
        });
      }
    }

    if (
      config.FEDERIS_INFERENCE_GATEWAY_MODE === "triton_http" &&
      !config.FEDERIS_INFERENCE_GATEWAY_TRITON_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Triton gateway mode requires FEDERIS_INFERENCE_GATEWAY_TRITON_URL."
      });
    }

    if (
      config.FEDERIS_INFERENCE_GATEWAY_MODE === "nvidia_nim" &&
      !config.FEDERIS_INFERENCE_GATEWAY_NIM_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Nvidia NIM gateway mode requires FEDERIS_INFERENCE_GATEWAY_NIM_URL."
      });
    }

    if (
      config.FEDERIS_INFERENCE_GATEWAY_MODE === "ray_serve" &&
      !config.FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Ray Serve gateway mode requires FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL."
      });
    }
  });

export type InferenceGatewayConfig = z.infer<typeof GatewayConfigSchema>;

export const loadInferenceGatewayConfig = (
  source: NodeJS.ProcessEnv = process.env
): InferenceGatewayConfig => GatewayConfigSchema.parse(source);

type WorkerController = {
  stop(): Promise<void>;
};

type GatewayMetrics = {
  requestsTotal: number;
  admissionDeniedTotal: number;
  queueEnqueuedTotal: number;
  queueTimeoutTotal: number;
  workerFailuresTotal: number;
  requestDurationMsTotal: number;
  securityAlertsTotal: number;
  affinityRouteHitsTotal: number;
  affinityRouteMissesTotal: number;
  overflowRoutedTotal: number;
  latencyRingBuffer: number[];
  latencyRingIndex: number;
};

/**
 * Returns true when the given string is an RFC-1918 / loopback address.
 * Handles IPv4, IPv4-mapped IPv6 (::ffff:x.x.x.x), and plain IPv6 loopback.
 */
const isInternalIp = (ip: string): boolean => {
  // Strip IPv4-mapped IPv6 prefix so we can test the IPv4 part uniformly.
  const addr = ip.startsWith("::ffff:") ? ip.slice(7) : ip;

  if (addr === "::1" || addr === "localhost") return true;

  const parts = addr.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => isNaN(p))) return false;

  const [a, b] = parts;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 127.0.0.0/8
  if (a === 127) return true;

  return false;
};

const buildAdmissionError = (requestedModel: string): string =>
  `Requested model ${requestedModel} is not in the approved Federis AI model catalog.`;

const vllmUrlForModel = (
  config: InferenceGatewayConfig,
  approvedModel: ApprovedModelCatalog["models"][number]
): string => {
  // Every caller of this function (line ~504 below) uses the return value
  // directly as the POST target — no further path is appended. The two
  // config-based fallbacks are documented and always configured as
  // complete, ready-to-POST OpenAI-compatible chat-completion URLs (see
  // FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS's own validation message:
  // "...URLs mapping model IDs to OpenAI-compatible chat completion
  // URLs", and every real config value across ops/ ends in
  // "/chat/completions"). But approvedModel.endpointUrl follows a
  // DIFFERENT, base-URL convention — model-deployment-provider.ts sets it
  // to "http://<service>.<ns>.svc.cluster.local:<port>/v1" (an SDK-style
  // base_url, matching how it's used everywhere else this field is read),
  // not a complete completions URL. Using it verbatim here posted to
  // ".../v1" instead of ".../v1/chat/completions" — confirmed live via a
  // real deploy: the vLLM pod itself returned a clean 404 (it only serves
  // the full path), which this gateway's ResilientInferenceProvider then
  // treated as a hard failure and fell through to a mock fallback model
  // the requesting user wasn't entitled to either, surfacing as an
  // unrelated 500 instead of the real cause.
  if (approvedModel.endpointUrl) {
    // endpointUrl is admin-editable and genuinely comes in both shapes: a
    // per-model vLLM deploy's bare base URL (needs /chat/completions
    // appended, the bug this comment block describes), and an
    // already-complete completions URL someone pasted directly (e.g. a
    // real Azure AI Foundry deployment URL, confirmed by an existing test
    // fixture using exactly that shape) — appending unconditionally would
    // have produced ".../chat/completions/chat/completions" for the
    // latter. Only append when it isn't already there.
    const trimmed = approvedModel.endpointUrl.replace(/\/+$/, "");
    return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
  }
  return (
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS[approvedModel.providerModelId] ??
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS[approvedModel.id] ??
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_URL
  );
};

// Embeddings twin of vllmUrlForModel above — same per-model endpointUrl vs.
// gateway-wide-config fallback chain, but targeting POST /v1/embeddings
// instead of /v1/chat/completions, since an embedding deployment (task:
// "embed") serves that route, not chat completions, and posting there
// would just 404. The static-config fallback (FEDERIS_INFERENCE_GATEWAY_
// VLLM_URL / VLLM_MODEL_URLS) is documented and always configured as a
// complete chat-completions URL — swap the known suffix rather than assume
// callers reconfigure a second env var per embedding deployment; a model
// with its own endpointUrl (the Model Factory per-model deploy path this
// feature actually targets) never depends on that fallback at all.
const vllmEmbeddingsUrlForModel = (
  config: InferenceGatewayConfig,
  approvedModel: ApprovedModelCatalog["models"][number]
): string => {
  if (approvedModel.endpointUrl) {
    const trimmed = approvedModel.endpointUrl.replace(/\/+$/, "");
    return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
  }
  const chatUrl =
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS[approvedModel.providerModelId] ??
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS[approvedModel.id] ??
    config.FEDERIS_INFERENCE_GATEWAY_VLLM_URL;
  return chatUrl.replace(/\/chat\/completions\/?$/u, "/embeddings");
};

// Triton twin of vllmUrlForModel above — same per-model endpointUrl vs.
// gateway-wide-config fallback chain, but resolving a real Triton v2
// `/v2/models/<name>/infer` URL instead of an OpenAI-compatible
// `/chat/completions` one. Previously callTriton always used
// config.FEDERIS_INFERENCE_GATEWAY_TRITON_URL verbatim regardless of
// whether approvedModel.endpointUrl was set — meaning a real per-model
// Triton deploy (TritonModelDeploymentProvider.deployTritonModel, whose
// returned endpointUrl already IS the model's own
// `.../v2/models/<modelId>` resource URL) was silently ignored in favor of
// one shared static config value, the same class of bug vllmUrlForModel's
// own doc comment describes and fixes for vLLM. See
// @federis/contracts's triton-protocol.ts (resolveTritonInferUrl) for the
// URL-shape handling shared with apps/api's TritonInferenceAdapter.
const tritonUrlForModel = (
  config: InferenceGatewayConfig,
  approvedModel: ApprovedModelCatalog["models"][number]
): string => resolveTritonInferUrl(approvedModel.endpointUrl ?? config.FEDERIS_INFERENCE_GATEWAY_TRITON_URL ?? "", approvedModel.providerModelId);

const LATENCY_RING_SIZE = 1024;

const ringPercentile = (ring: number[], _size: number, p: number): number => {
  const values = ring.filter((v) => v > 0);
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const idx = Math.min(Math.ceil(p * values.length) - 1, values.length - 1);
  return values[Math.max(0, idx)] ?? 0;
};

const recordLatency = (metrics: GatewayMetrics, latencyMs: number): void => {
  metrics.latencyRingBuffer[metrics.latencyRingIndex % LATENCY_RING_SIZE] = latencyMs;
  metrics.latencyRingIndex++;
};

type PriorityQueueLike = InferenceQueueBackend & {
  getDepthByTier?: () => Promise<Record<string, number>>;
};

const renderMetrics = async (
  metrics: GatewayMetrics,
  queueBackend: InferenceQueueBackend,
  prefixCache: PrefixCacheRouter,
  batchOpt: BatchOptimizer,
  catalogSync: CatalogSync
): Promise<string> => {
  const queueDepth = await queueBackend.getDepth();
  const tierDepth = (queueBackend as PriorityQueueLike).getDepthByTier
    ? await (queueBackend as PriorityQueueLike).getDepthByTier!()
    : null;
  const affinityStats = prefixCache.getStats();
  const affinityTotal = affinityStats.hits + affinityStats.misses;
  const affinityHitRate = affinityTotal > 0 ? affinityStats.hits / affinityTotal : 0;
  const optMetrics = batchOpt.getMetrics();
  const p50 = ringPercentile(metrics.latencyRingBuffer, LATENCY_RING_SIZE, 0.5);
  const p95 = ringPercentile(metrics.latencyRingBuffer, LATENCY_RING_SIZE, 0.95);
  const p99 = ringPercentile(metrics.latencyRingBuffer, LATENCY_RING_SIZE, 0.99);
  const catalogStatus = catalogSync.status();
  const catalogMetrics = catalogSync.metrics;

  return [
    "# HELP federis_inference_gateway_catalog_revision Installed authoritative catalog revision (0 = bootstrap/static).",
    "# TYPE federis_inference_gateway_catalog_revision gauge",
    `federis_inference_gateway_catalog_revision ${catalogStatus.revision}`,
    "# HELP federis_inference_gateway_catalog_age_seconds Seconds since last successful contact with the catalog source (-1 = never).",
    "# TYPE federis_inference_gateway_catalog_age_seconds gauge",
    `federis_inference_gateway_catalog_age_seconds ${catalogStatus.ageMs === null ? -1 : (catalogStatus.ageMs / 1000).toFixed(3)}`,
    "# HELP federis_inference_gateway_catalog_servable Whether admission may use the installed catalog (1/0).",
    "# TYPE federis_inference_gateway_catalog_servable gauge",
    `federis_inference_gateway_catalog_servable ${catalogSync.servable() ? 1 : 0}`,
    "# HELP federis_inference_gateway_catalog_refresh_total Catalog refresh attempts by outcome.",
    "# TYPE federis_inference_gateway_catalog_refresh_total counter",
    `federis_inference_gateway_catalog_refresh_total{outcome="installed"} ${catalogMetrics.installedTotal}`,
    `federis_inference_gateway_catalog_refresh_total{outcome="not_modified"} ${catalogMetrics.notModifiedTotal}`,
    `federis_inference_gateway_catalog_refresh_total{outcome="rejected"} ${catalogMetrics.rejectedTotal}`,
    `federis_inference_gateway_catalog_refresh_total{outcome="failed"} ${catalogMetrics.failedTotal}`,
    "# HELP federis_inference_gateway_requests_total Total inference gateway requests handled.",
    "# TYPE federis_inference_gateway_requests_total counter",
    `federis_inference_gateway_requests_total ${metrics.requestsTotal}`,
    "# HELP federis_inference_gateway_admission_denied_total Total model admission denials.",
    "# TYPE federis_inference_gateway_admission_denied_total counter",
    `federis_inference_gateway_admission_denied_total ${metrics.admissionDeniedTotal}`,
    "# HELP federis_inference_gateway_queue_enqueued_total Total queued inference jobs.",
    "# TYPE federis_inference_gateway_queue_enqueued_total counter",
    `federis_inference_gateway_queue_enqueued_total ${metrics.queueEnqueuedTotal}`,
    "# HELP federis_inference_gateway_queue_timeout_total Total queue wait timeouts.",
    "# TYPE federis_inference_gateway_queue_timeout_total counter",
    `federis_inference_gateway_queue_timeout_total ${metrics.queueTimeoutTotal}`,
    "# HELP federis_inference_gateway_worker_failures_total Total worker-side inference failures.",
    "# TYPE federis_inference_gateway_worker_failures_total counter",
    `federis_inference_gateway_worker_failures_total ${metrics.workerFailuresTotal}`,
    "# HELP federis_inference_gateway_request_latency_ms_total Cumulative request latency in milliseconds (gateway-measured, not TTFT).",
    "# TYPE federis_inference_gateway_request_latency_ms_total counter",
    `federis_inference_gateway_request_latency_ms_total ${metrics.requestDurationMsTotal.toFixed(2)}`,
    "# HELP federis_inference_gateway_queue_depth Current queue depth.",
    "# TYPE federis_inference_gateway_queue_depth gauge",
    `federis_inference_gateway_queue_depth ${queueDepth}`,
    "# HELP federis_inference_gateway_security_alerts_total Total unauthenticated internal access attempts blocked.",
    "# TYPE federis_inference_gateway_security_alerts_total counter",
    `federis_inference_gateway_security_alerts_total ${metrics.securityAlertsTotal}`,
    "# HELP federis_inference_gateway_affinity_route_hits_total Gateway-side prefix affinity hits (not vLLM KV cache hits).",
    "# TYPE federis_inference_gateway_affinity_route_hits_total counter",
    `federis_inference_gateway_affinity_route_hits_total ${metrics.affinityRouteHitsTotal}`,
    "# HELP federis_inference_gateway_affinity_route_misses_total Gateway-side prefix affinity misses.",
    "# TYPE federis_inference_gateway_affinity_route_misses_total counter",
    `federis_inference_gateway_affinity_route_misses_total ${metrics.affinityRouteMissesTotal}`,
    "# HELP federis_inference_gateway_affinity_hit_rate Gateway affinity routing hit rate (0-1).",
    "# TYPE federis_inference_gateway_affinity_hit_rate gauge",
    `federis_inference_gateway_affinity_hit_rate ${affinityHitRate.toFixed(4)}`,
    "# HELP federis_inference_gateway_overflow_routed_total Total requests overflow-routed to least-loaded instance.",
    "# TYPE federis_inference_gateway_overflow_routed_total counter",
    `federis_inference_gateway_overflow_routed_total ${metrics.overflowRoutedTotal}`,
    "# HELP federis_inference_gateway_request_latency_seconds Gateway-measured request latency (not TTFT).",
    "# TYPE federis_inference_gateway_request_latency_seconds summary",
    `federis_inference_gateway_request_latency_seconds{quantile="0.5"} ${(p50 / 1000).toFixed(4)}`,
    `federis_inference_gateway_request_latency_seconds{quantile="0.95"} ${(p95 / 1000).toFixed(4)}`,
    `federis_inference_gateway_request_latency_seconds{quantile="0.99"} ${(p99 / 1000).toFixed(4)}`,
    "# HELP federis_inference_batch_optimizer_overflow_total Total overflow events detected by batch optimizer.",
    "# TYPE federis_inference_batch_optimizer_overflow_total counter",
    `federis_inference_batch_optimizer_overflow_total ${optMetrics.overflowRoutedTotal}`,
    "# HELP federis_inference_batch_optimizer_scaling_signal Last scaling signal from batch optimizer.",
    "# TYPE federis_inference_batch_optimizer_scaling_signal gauge",
    `federis_inference_batch_optimizer_scaling_signal{action="${optMetrics.lastScalingSignal}"} 1`,
    ...(tierDepth ? [
      "# HELP federis_inference_priority_queue_depth Queue depth by priority tier.",
      "# TYPE federis_inference_priority_queue_depth gauge",
      `federis_inference_priority_queue_depth{tier="critical"} ${tierDepth.critical ?? 0}`,
      `federis_inference_priority_queue_depth{tier="high"} ${tierDepth.high ?? 0}`,
      `federis_inference_priority_queue_depth{tier="normal"} ${tierDepth.normal ?? 0}`,
      `federis_inference_priority_queue_depth{tier="batch"} ${tierDepth.batch ?? 0}`
    ] : [])
  ].join("\n");
};

const buildInferenceProcessor =
  (
    config: InferenceGatewayConfig,
    getCatalog: () => ApprovedModelCatalog,
    fetcher: typeof fetch
  ) =>
  async (input: InferenceFabricRequest, routedInstanceUrl?: string): Promise<InferenceFabricResponse> => {
    const catalog = getCatalog();
    const approvedModel = findApprovedModel(catalog, input.requestedModel);

    if (!approvedModel) {
      throw new Error(buildAdmissionError(input.requestedModel));
    }

    if (config.FEDERIS_INFERENCE_GATEWAY_MODE === "mock") {
      return InferenceFabricResponseSchema.parse(
        buildMockInferenceResponse(input, approvedModel)
      );
    }

    if (input.task === "tools" && !runtimeSupportsToolCalling(approvedModel.runtimeTarget)) {
      throw new Error(
        `Tool calling is not available on ${approvedModel.id}: its ${approvedModel.runtimeTarget} runtime takes no tools.`
      );
    }

    if (approvedModel.runtimeTarget === "mock") {
      throw new Error(
        `Approved model ${approvedModel.id} targets mock runtime, but gateway mode is ${config.FEDERIS_INFERENCE_GATEWAY_MODE}. Mock model routes are only allowed when FEDERIS_INFERENCE_GATEWAY_MODE=mock.`
      );
    }

    const sharedOptions = {
      timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
      ...(config.FEDERIS_INFERENCE_GATEWAY_API_KEY
        ? { apiKey: config.FEDERIS_INFERENCE_GATEWAY_API_KEY }
        : {}),
      fetcher
    };

    // A per-model endpoint (a Model Factory deploy, an Ollama model) is
    // authoritative on its own, whatever the gateway-wide mode — the same
    // rule Triton below and the external targets already follow. Only a
    // model relying on the shared static URLs needs the matching mode.
    if (
      isOpenAiCompatibleEngine(approvedModel.runtimeTarget) &&
      (approvedModel.endpointUrl || config.FEDERIS_INFERENCE_GATEWAY_MODE === "vllm_openai")
    ) {
      const targetUrl = routedInstanceUrl
        ? `${routedInstanceUrl}/v1/chat/completions`
        : vllmUrlForModel(config, approvedModel);
      // callVllm sends approvedModel.providerModelId as the request body's
      // "model" field — correct for the shared vllm-router / static
      // FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS path, where
      // providerModelId is deliberately set to match that instance's own
      // --served-model-name (e.g. "qwen2.5-0.5b-instruct", see
      // VLLM_SERVED_MODEL_NAME across ops/). But a per-model dynamic
      // deploy (approvedModel.endpointUrl set — Model Factory's "Pull &
      // Deploy", model-deployment-provider.ts) starts vLLM with
      // `--served-model-name <catalog id>`, NOT providerModelId, which
      // there holds the raw Hugging Face source repo id instead (e.g.
      // "meta-llama/Llama-3.2-1B-Instruct"). Sending that raw id as
      // "model" made every such deploy 404 instantly — confirmed live:
      // `{"message":"The model \`meta-llama/Llama-3.2-1B-Instruct\` does
      // not exist.","code":404}` — with a fast (~12ms) rejection from
      // vLLM's own model-name lookup, not a real connectivity failure.
      const servedModel = approvedModel.endpointUrl
        ? { ...approvedModel, providerModelId: approvedModel.id }
        : approvedModel;
      return await callVllm(input, servedModel, {
        ...sharedOptions,
        ...(config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT
          ? { reasoningEffort: config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT }
          : {}),
        ...(config.FEDERIS_INFERENCE_GATEWAY_EMPTY_REPLY_DUMP_DIR
          ? { emptyReplyDumpDir: config.FEDERIS_INFERENCE_GATEWAY_EMPTY_REPLY_DUMP_DIR }
          : {}),
        url: targetUrl
      });
    }

    if (
      approvedModel.runtimeTarget === "triton" &&
      // A per-model dynamic deploy's own endpointUrl makes the static
      // gateway-wide mode/config unnecessary — same relationship
      // vllmUrlForModel already has with FEDERIS_INFERENCE_GATEWAY_VLLM_URL
      // (that one just always has a real default, so its guard never needed
      // this check), and the same treatment external_openai/
      // external_anthropic already get above (never gated on
      // FEDERIS_INFERENCE_GATEWAY_MODE at all, since a per-model endpoint is
      // authoritative on its own). Real, confirmed-live bug this fixes: a
      // genuine per-model Triton deploy (Model Factory "Pull & Deploy",
      // approvedModel.endpointUrl set, tritonUrlForModel already resolves it
      // correctly) was unreachable on this cluster because
      // FEDERIS_INFERENCE_GATEWAY_MODE is (correctly) "vllm_openai" for the
      // vllm branch above — this AND'd mode check meant Triton could only
      // ever work if the whole gateway were reconfigured to "triton_http",
      // which would break every vllm-targeted model instead. Only a model
      // with no endpointUrl of its own (relying on the shared static
      // FEDERIS_INFERENCE_GATEWAY_TRITON_URL) still needs the gateway
      // actually running in triton_http mode.
      (approvedModel.endpointUrl || config.FEDERIS_INFERENCE_GATEWAY_MODE === "triton_http")
    ) {
      return await callTriton(input, approvedModel, {
        ...sharedOptions,
        url: tritonUrlForModel(config, approvedModel)
      });
    }

    if (
      approvedModel.runtimeTarget === "nvidia_nim" &&
      (approvedModel.endpointUrl || config.FEDERIS_INFERENCE_GATEWAY_MODE === "nvidia_nim")
    ) {
      return await callNvidiaNim(input, approvedModel, {
        ...sharedOptions,
        // NIM serves the OpenAI API; a per-model endpoint follows the same
        // base-URL-or-complete-URL convention as vLLM's.
        url: approvedModel.endpointUrl ? vllmUrlForModel(config, approvedModel) : config.FEDERIS_INFERENCE_GATEWAY_NIM_URL
      });
    }

    if (
      approvedModel.runtimeTarget === "ray_serve" &&
      (approvedModel.endpointUrl ||
        (config.FEDERIS_INFERENCE_GATEWAY_MODE === "ray_serve" && config.FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL))
    ) {
      return await callRayServe(input, approvedModel, {
        ...sharedOptions,
        url: (approvedModel.endpointUrl ?? config.FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL)!
      });
    }

    // external_openai: a per-model absolute endpoint (an Azure AI Foundry
    // deployment, or any other OpenAI-compatible chat-completions proxy)
    // set directly on the catalog record at deploy time — unlike
    // vllm/triton/ray_serve above, this doesn't depend on
    // FEDERIS_INFERENCE_GATEWAY_MODE matching a shared gateway-wide base
    // URL, since the model itself already carries its own full endpoint.
    // callVllm is misleadingly named but is a genuinely generic OpenAI-
    // compatible chat-completions caller (model/messages/temperature body,
    // Bearer auth) — exactly the shape an external_openai endpoint speaks.
    //
    // This was a real gap: "external_openai" has been a valid catalog
    // runtimeTarget (settable via the Register Model form's "External API
    // Wrapper" option) with no corresponding case here at all — any such
    // model would 100% fail at inference time with the fallthrough error
    // below, regardless of gateway mode. Discovered while wiring the
    // Model Factory deploy flow's own "External API Wrapper" option
    // (model-builds.ts) to the same catalog value.
    if (approvedModel.runtimeTarget === "external_openai") {
      if (!approvedModel.endpointUrl) {
        throw new Error(
          `Approved model ${approvedModel.id} targets external_openai but has no endpointUrl configured.`
        );
      }
      return await callVllm(input, approvedModel, {
        ...sharedOptions,
        // Per-model credential, not the shared gateway-wide
        // FEDERIS_INFERENCE_GATEWAY_API_KEY from sharedOptions — an
        // external_openai target's own registered apiKey (e.g. an Azure AI
        // Foundry deployment key) overrides it here, sent as the `api-key`
        // header Azure expects rather than Bearer. Falls back to
        // sharedOptions' Bearer-style shared key when the model has none
        // (e.g. an unauthenticated OpenAI-compatible proxy).
        ...(approvedModel.apiKey
          ? { apiKey: approvedModel.apiKey, apiKeyHeaderStyle: "api-key" as const }
          : {}),
        url: approvedModel.endpointUrl
      });
    }

    // external_anthropic: a Claude model reached through Anthropic's own
    // Messages API — most concretely, an Azure AI Foundry "Models from
    // Partners and Community" serverless deployment of a Claude model,
    // which (unlike Azure's own gpt-* deployments) is not OpenAI-compatible
    // at all. Genuinely distinct request/response shape and auth header
    // from every branch above, hence a dedicated caller (callAnthropic)
    // rather than reusing callVllm — see that function's own comment for
    // exactly how the two wire formats differ.
    if (approvedModel.runtimeTarget === "external_anthropic") {
      if (!approvedModel.endpointUrl) {
        throw new Error(
          `Approved model ${approvedModel.id} targets external_anthropic but has no endpointUrl configured.`
        );
      }
      return await callAnthropic(input, approvedModel, {
        timeoutMs: sharedOptions.timeoutMs,
        fetcher: sharedOptions.fetcher,
        // Anthropic requires its own credential (an API key issued for
        // that specific deployment) sent as `x-api-key` — the shared
        // gateway-wide FEDERIS_INFERENCE_GATEWAY_API_KEY from
        // sharedOptions has no meaning to Anthropic's API and must never
        // be sent here.
        ...(approvedModel.apiKey ? { apiKey: approvedModel.apiKey } : {}),
        url: approvedModel.endpointUrl
      });
    }

    if (approvedModel.runtimeTarget === "bedrock") {
      if (!config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_ACCESS_KEY_ID || !config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_SECRET_ACCESS_KEY) {
        throw new Error(
          `Approved model ${approvedModel.id} targets bedrock, but the gateway has no Bedrock credentials (FEDERIS_INFERENCE_GATEWAY_BEDROCK_ACCESS_KEY_ID / _SECRET_ACCESS_KEY).`
        );
      }
      return await callBedrock(input, approvedModel, {
        region: config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_REGION,
        credentials: {
          accessKeyId: config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_ACCESS_KEY_ID,
          secretAccessKey: config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_SECRET_ACCESS_KEY,
          ...(config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_SESSION_TOKEN ? { sessionToken: config.FEDERIS_INFERENCE_GATEWAY_BEDROCK_SESSION_TOKEN } : {})
        },
        timeoutMs: sharedOptions.timeoutMs,
        fetcher: sharedOptions.fetcher
      });
    }

    throw new Error(
      `Approved model ${approvedModel.id} targets ${approvedModel.runtimeTarget}, but gateway mode is ${config.FEDERIS_INFERENCE_GATEWAY_MODE}.`
    );
  };

// Streaming twin of buildInferenceProcessor. Only the vLLM/OpenAI-compatible
// runtime target has a real token-by-token path (callVllmStream); every
// other runtime target (Triton, Ray Serve, NVIDIA NIM, mock) has no
// streaming wire format defined anywhere in this codebase, so those fall
// back to running the normal buffered call and replaying its answer as one
// "token" chunk immediately followed by "done" — a caller can't tell the
// difference between "streamed slowly" and "streamed as a single chunk"
// except by timing, but it never sees a stale/incomplete answer either way.
const buildInferenceStreamProcessor =
  (
    config: InferenceGatewayConfig,
    getCatalog: () => ApprovedModelCatalog,
    fetcher: typeof fetch
  ) =>
  async function* (
    input: InferenceFabricRequest,
    routedInstanceUrl?: string,
    signal?: AbortSignal
  ): AsyncGenerator<InferenceFabricStreamChunk> {
    const catalog = getCatalog();
    const approvedModel = findApprovedModel(catalog, input.requestedModel);

    if (!approvedModel) {
      yield { type: "error", message: buildAdmissionError(input.requestedModel) };
      return;
    }

    const canStreamVllm =
      isOpenAiCompatibleEngine(approvedModel.runtimeTarget) &&
      (Boolean(approvedModel.endpointUrl) || config.FEDERIS_INFERENCE_GATEWAY_MODE === "vllm_openai");

    const canStreamTriton =
      approvedModel.runtimeTarget === "triton" ||
      config.FEDERIS_INFERENCE_GATEWAY_MODE === "triton_http";

    if (canStreamTriton) {
      const targetUrl = tritonUrlForModel(config, approvedModel);
      try {
        for await (const chunk of callTritonStream(input, approvedModel, {
          url: targetUrl,
          timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
          ...(approvedModel.apiKey ? { apiKey: approvedModel.apiKey } : {}),
          ...(signal ? { signal } : {}),
          fetcher
        })) {
          yield chunk;
        }
      } catch (error) {
        yield { type: "error", message: error instanceof Error ? error.message : "unknown error" };
      }
      return;
    }

    if (!canStreamVllm) {
      try {
        const result = await buildInferenceProcessor(config, getCatalog, fetcher)(
          input,
          routedInstanceUrl
        );
        if (result.answer) {
          yield { type: "token", token: result.answer };
        }
        yield { type: "done", result };
      } catch (error) {
        yield { type: "error", message: error instanceof Error ? error.message : "unknown error" };
      }
      return;
    }

    const targetUrl = routedInstanceUrl
      ? `${routedInstanceUrl}/v1/chat/completions`
      : vllmUrlForModel(config, approvedModel);
    // See the matching comment on the non-streaming callVllm call above.
    const servedModel = approvedModel.endpointUrl
      ? { ...approvedModel, providerModelId: approvedModel.id }
      : approvedModel;

    let tokensSent = 0;
    try {
      for await (const chunk of callVllmStream(input, servedModel, {
        url: targetUrl,
        timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
        ...(config.FEDERIS_INFERENCE_GATEWAY_API_KEY ? { apiKey: config.FEDERIS_INFERENCE_GATEWAY_API_KEY } : {}),
        ...(config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT
          ? { reasoningEffort: config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT }
          : {}),
        ...(signal ? { signal } : {}),
        fetcher
      })) {
        if (chunk.type === "token") tokensSent += 1;
        yield chunk;
      }
    } catch (error) {
      // If nothing was streamed to the caller yet, this attempt never
      // actually diverged from the buffered path from the client's point
      // of view — fall back to the proven-working callVllm (same upstream,
      // no `stream: true`) instead of surfacing a streaming-specific
      // failure (e.g. an upstream that doesn't support/handle stream:true
      // the way expected) for a request the non-streaming path could
      // still serve correctly. Once a token has actually been sent, the
      // client may already be rendering it — there's no way to retract
      // that transparently, so a genuine error is the honest outcome.
      // A rate limit is not a streaming-specific quirk the buffered path
      // might dodge — it's the same throttled upstream deployment either
      // way. Falling back here would just resend the identical prompt a
      // second time against a resource that just said "not now",
      // effectively doubling the token cost of one user question. Surface
      // the rate limit directly instead.
      const isRateLimited = error instanceof InferenceUpstreamError && error.rateLimited;
      if (tokensSent === 0 && !isRateLimited) {
        try {
          const result = await buildInferenceProcessor(config, getCatalog, fetcher)(
            input,
            routedInstanceUrl
          );
          yield { type: "done", result };
          return;
        } catch (fallbackError) {
          yield {
            type: "error",
            message: fallbackError instanceof Error ? fallbackError.message : "unknown error"
          };
          return;
        }
      }
      yield { type: "error", message: error instanceof Error ? error.message : "unknown error" };
    }
  };

const startWorkers = (options: {
  concurrency: number;
  queueBackend: InferenceQueueBackend;
  processInference: (
    input: InferenceFabricRequest,
    routedInstanceUrl?: string
  ) => Promise<InferenceFabricResponse>;
  resultTtlSeconds: number;
  metrics: GatewayMetrics;
}): WorkerController => {
  let stopping = false;

  const loops = Array.from({ length: options.concurrency }, async () => {
    while (!stopping) {
      let job: InferenceJob | null = null;
      try {
        job = await options.queueBackend.reserveJob(1);
      } catch (error) {
        console.error(
          "[inference-gateway][worker] reserveJob failed:",
          error instanceof Error ? error.message : error
        );
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      if (!job) {
        continue;
      }

      try {
        const result = await options.processInference(job.input, job.routedInstanceUrl);
        await options.queueBackend.storeResult(
          job.jobId,
          result,
          options.resultTtlSeconds
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "unexpected inference worker failure";
        const upstreamError = error instanceof InferenceUpstreamError ? error : undefined;
        options.metrics.workerFailuresTotal += 1;
        // This catch previously logged nothing at all — an upstream
        // failure (rate limit, timeout, outage) silently turned into a
        // "successful" queued result with the error text as the answer
        // (see below), so `kubectl logs` showed no trace of what actually
        // failed. A real production incident (Azure AI Foundry's
        // kimi-k2-7-code deployment returning 429) was only diagnosable
        // after the fact from the client-visible error text, not from the
        // worker's own logs.
        console.error(
          JSON.stringify({
            event: "inference_worker_job_failed",
            jobId: job.jobId,
            model: job.input.requestedModel,
            message,
            httpStatus: upstreamError?.status,
            rateLimited: upstreamError?.rateLimited ?? false,
            retryAfterMs: upstreamError?.retryAfterMs,
            remainingRequests: upstreamError?.remainingRequests,
            remainingTokens: upstreamError?.remainingTokens
          })
        );

        await options.queueBackend.storeResult(
          job.jobId,
          InferenceFabricResponseSchema.parse({
            provider: "inference-gateway-worker-error",
            model: job.input.requestedModel,
            answer: `Federis AI inference worker refused the request: ${message}`,
            confidence: 0,
            citations: [],
            notes: [message],
            latencyMs: 0,
            degraded: true,
            // Carries the real upstream status (429, 503, ...) through to
            // /v1/generate so it can reply with that status instead of a
            // blanket 200 — without this, a rate-limited or outaged
            // upstream call looked identical to a genuinely successful,
            // if unhelpful, answer to every caller downstream.
            ...(upstreamError ? { errorStatus: upstreamError.status } : {}),
            ...(upstreamError?.retryAfterMs !== undefined
              ? { retryAfterMs: upstreamError.retryAfterMs }
              : {})
          }),
          options.resultTtlSeconds
        );
      }
    }
  });

  return {
    async stop() {
      stopping = true;
      await Promise.all(loops);
    }
  };
};

declare module "fastify" {
  interface FastifyInstance {
    gatewayConfig: InferenceGatewayConfig;
  }
}

export const createInferenceGatewayApp = (options?: {
  config?: InferenceGatewayConfig;
  fetcher?: typeof fetch;
  queueBackend?: InferenceQueueBackend;
  catalog?: ApprovedModelCatalog;
}) => {
  const config = options?.config ?? loadInferenceGatewayConfig();
  const fetcher = options?.fetcher ?? fetch;
  const catalogSync = new CatalogSync({
    bootstrap:
      options?.catalog ??
      loadApprovedModelCatalog(config.FEDERIS_MODEL_CATALOG_PATH),
    sourceUrl: config.FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL,
    authToken: config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN,
    pollIntervalMs: config.FEDERIS_INFERENCE_GATEWAY_CATALOG_POLL_INTERVAL_MS,
    maxAgeMs: config.FEDERIS_INFERENCE_GATEWAY_CATALOG_MAX_AGE_MS,
    fetcher
  });
  const catalogUnavailableMessage = (): string =>
    `Federis AI inference gateway catalog is unavailable (state=${catalogSync.state()}); refusing to admit requests against an unverified catalog.`;
  // Admission-time accessor for the processors (direct and worker paths):
  // fails closed with a 503 instead of admitting against an
  // uninitialized/expired catalog.
  const getServableCatalog = (): ApprovedModelCatalog => {
    if (!catalogSync.servable()) {
      throw new InferenceUpstreamError(catalogUnavailableMessage(), { status: 503 });
    }
    return catalogSync.current();
  };
  const usePriorityQueue = config.FEDERIS_INFERENCE_PRIORITY_QUEUE_ENABLED;
  const queueBackend: InferenceQueueBackend =
    options?.queueBackend ??
    (config.FEDERIS_INFERENCE_QUEUE_MODE === "redis"
      ? (usePriorityQueue
          ? new RedisPriorityQueueBackend(
              config.FEDERIS_INFERENCE_QUEUE_NAME,
              createPriorityQueueClient(config.FEDERIS_INFERENCE_QUEUE_REDIS_URL!)
            )
          : new RedisInferenceQueueBackend(
              config.FEDERIS_INFERENCE_QUEUE_NAME,
              config.FEDERIS_INFERENCE_QUEUE_REDIS_URL!
            ))
      : (usePriorityQueue
          ? new InMemoryPriorityQueueBackend()
          : new InMemoryInferenceQueueBackend()));
  const processInference = buildInferenceProcessor(
    config,
    getServableCatalog,
    fetcher
  );
  const processInferenceStream = buildInferenceStreamProcessor(
    config,
    getServableCatalog,
    fetcher
  );
  const metrics: GatewayMetrics = {
    requestsTotal: 0,
    admissionDeniedTotal: 0,
    queueEnqueuedTotal: 0,
    queueTimeoutTotal: 0,
    workerFailuresTotal: 0,
    requestDurationMsTotal: 0,
    securityAlertsTotal: 0,
    affinityRouteHitsTotal: 0,
    affinityRouteMissesTotal: 0,
    overflowRoutedTotal: 0,
    latencyRingBuffer: new Array(LATENCY_RING_SIZE).fill(0),
    latencyRingIndex: 0
  };
  const prefixCacheRouter: PrefixCacheRouter = new InMemoryPrefixCacheRouter();
  const batchOptimizer: BatchOptimizer = new FederiseBatchOptimizer(fetcher);

  // Deliberately no synthetic single-instance fallback here. A prior version
  // synthesized one from `new URL(FEDERIS_INFERENCE_GATEWAY_VLLM_URL).origin`,
  // which strips the path and query string. That's harmless for a bare
  // self-hosted vLLM base URL (e.g. http://host:port), but for a fully-formed
  // provider URL like Azure AI Foundry's
  // `.../openai/deployments/<id>/chat/completions?api-version=...`, stripping
  // to just the origin and then appending the generic `/v1/chat/completions`
  // suffix in buildInferenceProcessor produces a broken URL that 404s upstream.
  // With no configured instances, IntelligentModelRouter.route() legitimately
  // throws "no instances registered", which app.ts already catches, leaving
  // routedInstanceUrl undefined so callVllm falls through to the correct,
  // fully-configured FEDERIS_INFERENCE_GATEWAY_VLLM_URL via vllmUrlForModel.
  const modelInstances: ModelInstance[] = config.FEDERIS_INFERENCE_MODEL_INSTANCES;

  const modelRouter = config.FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED
    ? new IntelligentModelRouter({
        instances: modelInstances,
        prefixCacheRouter,
        batchOptimizer
      })
    : null;

  const mfuRecovery = config.FEDERIS_MFU_RECOVERY_ENABLED
    ? new MfuRecoveryController(
        new VllmMfuMetricsProvider(fetcher, 2000),
        batchOptimizer,
        () => modelInstances.map((i) => i.url),
        {
          sla: {
            targetRecoveryMs: config.FEDERIS_MFU_RECOVERY_TARGET_MS,
            mfuFloor: config.FEDERIS_MFU_RECOVERY_FLOOR,
          },
          samplingIntervalMs: config.FEDERIS_MFU_RECOVERY_SAMPLING_INTERVAL_MS,
          mfuDropThreshold: config.FEDERIS_MFU_RECOVERY_DROP_THRESHOLD,
          warmStandbyCapacity: 1,
          prefillBatchSize: 8,
          theoreticalPeakTps: config.FEDERIS_MFU_THEORETICAL_PEAK_TPS,
        }
      )
    : null;

  if (mfuRecovery && config.FEDERIS_INFERENCE_GATEWAY_MODE !== "mock") {
    mfuRecovery.start();
  }

  const workerController =
    config.FEDERIS_INFERENCE_QUEUE_MODE === "redis" &&
    (config.FEDERIS_INFERENCE_GATEWAY_ROLE === "worker" ||
      config.FEDERIS_INFERENCE_GATEWAY_ROLE === "hybrid")
      ? startWorkers({
          concurrency: config.FEDERIS_INFERENCE_WORKER_CONCURRENCY,
          queueBackend,
          processInference,
          resultTtlSeconds: config.FEDERIS_INFERENCE_QUEUE_RESULT_TTL_SEC,
          metrics
        })
      : undefined;

  // Every replica (any role, any runtime engine) reconciles its own catalog
  // against the authoritative source — no gateway-to-gateway sync. No-op in
  // legacy static mode. See catalog-sync.ts.
  catalogSync.start();

  const app = Fastify({
    logger: true,
    // Requests carry the current turn's images for models that read them.
    bodyLimit: config.FEDERIS_INFERENCE_GATEWAY_MAX_REQUEST_BYTES
  });

  app.decorate("gatewayConfig", config);
  if (
    config.FEDERIS_INFERENCE_GATEWAY_ALLOWED_ORIGINS === "*" &&
    config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE === "bearer"
  ) {
    app.log.warn("CORS wildcard (*) with bearer auth enabled — restricting to same-origin only");
  }
  app.register(cors, {
    origin:
      config.FEDERIS_INFERENCE_GATEWAY_ALLOWED_ORIGINS === "*"
        ? (config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE === "bearer" ? false : true)
        : config.FEDERIS_INFERENCE_GATEWAY_ALLOWED_ORIGINS.split(",").map(
            (origin) => origin.trim()
          ),
    credentials: config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE === "bearer"
  });

  const isValidBearerToken = (authorizationHeader: string | undefined): boolean => {
    if (!authorizationHeader) {
      return false;
    }
    const expected = `Bearer ${config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN}`;
    const actualBuf = Buffer.from(authorizationHeader, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (actualBuf.length !== expectedBuf.length) {
      return false;
    }
    return timingSafeEqual(actualBuf, expectedBuf);
  };

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: "invalid_request",
        details: error.flatten()
      });
    }
    throw error;
  });

  const requireGatewayBearer = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> => {
    if (config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE !== "bearer") {
      return;
    }

    const authorizationHeader = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;

    if (!isValidBearerToken(authorizationHeader)) {
      return reply.status(401).send({
        error: "Valid Federis AI inference gateway bearer token required."
      });
    }
  };

  /**
   * Global onRequest hook — Story 006: alert when an unauthenticated request
   * arrives from a private/internal IP address.
   *
   * Only active when auth_mode=bearer.  In disabled mode (local-demo) the
   * alert is skipped so that development traffic is not flagged.
   */
  app.addHook("onRequest", async (request, reply) => {
    // Skip entirely when auth is not enforced (local-demo / disabled mode).
    if (config.FEDERIS_INFERENCE_GATEWAY_AUTH_MODE !== "bearer") {
      return;
    }

    // Exempt Kubernetes liveness/readiness probes from bearer enforcement.
    const routeUrl = request.routeOptions?.url ?? request.url.split("?")[0];
    if (routeUrl === "/health/live" || routeUrl === "/health/ready") {
      return;
    }

    const authHeader = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;

    // Only suppress alert when the Authorization header is a valid bearer token.
    if (isValidBearerToken(authHeader)) {
      return;
    }

    // Use direct socket peer address (do not trust spoofable X-Forwarded-For
    // unless Fastify trustProxy is explicitly configured).
    const sourceIp = request.ip || request.socket?.remoteAddress || "unknown";

    if (!isInternalIp(sourceIp)) {
      // Not internal — let requireGatewayBearer handle auth enforcement for
      // external callers; no special alert needed here.
      return;
    }

    // Internal IP with no bearer token — emit security alert.
    metrics.securityAlertsTotal += 1;

    request.log.warn({
      event: "UNAUTHENTICATED_INTERNAL_ACCESS",
      sourceIp,
      path: request.url,
      timestamp: new Date().toISOString()
    });

    return reply.status(401).send({
      error: "unauthenticated_internal_access",
      message:
        "Internal requests to the inference pool require workload identity tokens"
    });
  });

  // Shutdown cleanup, not a request handler: it runs once when the server closes.
  async function releaseGatewayResources(): Promise<void> {
    mfuRecovery?.stop();
    catalogSync.stop();
    await workerController?.stop();
    await queueBackend.close();
  }
  app.addHook("onClose", releaseGatewayResources);

  // Health and metrics probe handlers inspect queues or upstream state.
  // Each probe has its own per-source budget and never consumes inference capacity.
  app.register(rateLimit, {
    global: false,
    max: config.FEDERIS_INFERENCE_GATEWAY_PROBE_RATE_LIMIT_MAX,
    timeWindow: 60_000,
    keyGenerator: (request) => `${request.routeOptions.url}:${request.ip}`
  });

  const liveness = async () => ({
    productName: "Federis AI",
    status: "ok",
    service: "inference-gateway",
    role: config.FEDERIS_INFERENCE_GATEWAY_ROLE,
    queueMode: config.FEDERIS_INFERENCE_QUEUE_MODE,
    queueDepth: await queueBackend.getDepth(),
    runtimeMode: config.FEDERIS_INFERENCE_GATEWAY_MODE,
    catalog: catalogSync.status()
  });

  const readiness = async (_request: FastifyRequest, reply: FastifyReply) => {
    // Catalog first: a replica that cannot admit requests (uninitialized or
    // past max age) must leave the Service endpoints regardless of upstream
    // health.
    if (!catalogSync.servable()) {
      return reply.status(503).send({
        productName: "Federis AI",
        status: "not_ready",
        service: "inference-gateway",
        reason: "catalog_unavailable",
        catalog: catalogSync.status()
      });
    }

    const healthCheckUrls = modelInstances.length > 0
      ? [...new Set(modelInstances.map((i) => i.url))]
      : [new URL(config.FEDERIS_INFERENCE_GATEWAY_VLLM_URL).origin];

    let anyHealthy = false;
    for (const baseUrl of healthCheckUrls) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        const resp = await fetcher(`${baseUrl}/health`, { signal: controller.signal });
        clearTimeout(timeout);
        if (resp.ok) { anyHealthy = true; break; }
      } catch { /* try next */ }
    }

    if (!anyHealthy && config.FEDERIS_INFERENCE_GATEWAY_MODE !== "mock") {
      return reply.status(503).send({
        productName: "Federis AI",
        status: "not_ready",
        service: "inference-gateway",
        reason: "no_healthy_vllm_upstream",
        checkedInstances: healthCheckUrls.length
      });
    }

    const affinityStats = prefixCacheRouter.getStats();
    const optMetrics = batchOptimizer.getMetrics();
    return {
      productName: "Federis AI",
      status: "ready",
      service: "inference-gateway",
      catalog: catalogSync.status(),
      features: {
        priorityQueue: { enabled: usePriorityQueue },
        modelRouter: { enabled: config.FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED, instances: modelInstances.length },
        affinityRouting: {
          enabled: true,
          hitRate: affinityStats.hitRate,
          totalHits: affinityStats.hits,
          totalMisses: affinityStats.misses
        },
        batchOptimizer: {
          overflowRoutedTotal: optMetrics.overflowRoutedTotal,
          healthChecksTotal: optMetrics.instanceHealthChecksTotal,
          lastScalingSignal: optMetrics.lastScalingSignal
        },
        mfuRecovery: mfuRecovery ? {
          enabled: true,
          averageMfu: mfuRecovery.getMetrics().averageMfu,
          preemptionEvents: mfuRecovery.getMetrics().preemptionEventsTotal,
          recoveriesSucceeded: mfuRecovery.getMetrics().recoveriesSucceeded,
          slaBreaches: mfuRecovery.getMetrics().slaBreaches,
          warmStandbyCount: mfuRecovery.getMetrics().warmStandbyPool.length
        } : { enabled: false }
      }
    };
  };

  // Register after the rate-limit plugin installs its onRoute hook.
  app.after(() => {
    app.get("/health/live", { config: { rateLimit: {} } }, liveness);
    app.get("/health/ready", { config: { rateLimit: {} } }, readiness);
    app.get("/metrics", { config: { rateLimit: {} }, preHandler: requireGatewayBearer }, async (_request, reply) => {
      reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
      return renderMetrics(metrics, queueBackend, prefixCacheRouter, batchOptimizer, catalogSync);
    });
  });

  app.get(
    "/v1/catalog",
    { preHandler: requireGatewayBearer },
    // Credentials never leave the gateway.
    async () => redactCatalogApiKeys(catalogSync.current())
  );

  app.post(
    "/v1/catalog/reload",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      if (catalogSync.authoritative) {
        // Push is only a "revalidate now" trigger — the body is ignored and
        // the replica pulls from the authoritative source itself.
        const outcome = await catalogSync.refresh("push");
        const status = catalogSync.status();
        const ok = outcome === "installed" || outcome === "not_modified" || outcome === "unchanged";
        return reply.status(ok ? 200 : 502).send({
          productName: "Federis AI",
          status: ok ? "reloaded" : "refresh_failed",
          outcome,
          revision: status.revision,
          modelCount: status.modelCount,
          catalogVersion: catalogSync.current().catalogVersion,
          updatedAt: catalogSync.current().updatedAt
        });
      }

      // Legacy static mode — unchanged behaviour.
      const suppliedCatalog = (request.body as { catalog?: unknown } | null)
        ?.catalog;
      const nextCatalog = suppliedCatalog
        ? ApprovedModelCatalogSchema.parse(suppliedCatalog)
        : loadApprovedModelCatalog(config.FEDERIS_MODEL_CATALOG_PATH);

      catalogSync.installStatic(nextCatalog);

      return {
        productName: "Federis AI",
        status: "reloaded",
        catalogVersion: nextCatalog.catalogVersion,
        modelCount: nextCatalog.models.length,
        updatedAt: nextCatalog.updatedAt
      };
    }
  );

  const ModelControlRequestSchema = z.object({
    modelName: z.string().min(1)
  });

  app.post(
    "/v1/models/load",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      const { modelName } = ModelControlRequestSchema.parse(request.body);
      const tritonUrl = config.FEDERIS_INFERENCE_GATEWAY_TRITON_URL;
      if (!tritonUrl) {
        return reply.status(400).send({
          error: "Triton Model Control requires FEDERIS_INFERENCE_GATEWAY_TRITON_URL configuration."
        });
      }
      try {
        await loadTritonModel(modelName, {
          baseUrl: new URL(tritonUrl).origin,
          timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
          apiKey: config.FEDERIS_INFERENCE_GATEWAY_API_KEY,
          fetcher
        });
        return { status: "success", message: `Model ${modelName} loaded successfully on Triton.` };
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown error";
        return reply.status(500).send({
          error: `Failed to load model ${modelName}: ${message}`
        });
      }
    }
  );

  app.post(
    "/v1/models/unload",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      const { modelName } = ModelControlRequestSchema.parse(request.body);
      const tritonUrl = config.FEDERIS_INFERENCE_GATEWAY_TRITON_URL;
      if (!tritonUrl) {
        return reply.status(400).send({
          error: "Triton Model Control requires FEDERIS_INFERENCE_GATEWAY_TRITON_URL configuration."
        });
      }
      try {
        await unloadTritonModel(modelName, {
          baseUrl: new URL(tritonUrl).origin,
          timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
          apiKey: config.FEDERIS_INFERENCE_GATEWAY_API_KEY,
          fetcher
        });
        return { status: "success", message: `Model ${modelName} unloaded successfully from Triton.` };
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown error";
        return reply.status(500).send({
          error: `Failed to unload model ${modelName}: ${message}`
        });
      }
    }
  );

  app.post(
    "/v1/generate",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      const startedAt = performance.now();
      metrics.requestsTotal += 1;

      if (config.FEDERIS_INFERENCE_GATEWAY_ROLE === "worker") {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(503).send({
          error:
            "This Federis AI inference gateway instance is configured as worker-only."
        });
      }

      const input = InferenceFabricRequestSchema.parse(request.body);
      if (!catalogSync.servable()) {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(503).send({ error: catalogUnavailableMessage() });
      }
      const approvedModel = findApprovedModel(
        catalogSync.current(),
        input.requestedModel
      );

      if (!approvedModel) {
        metrics.admissionDeniedTotal += 1;
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(403).send({
          error: buildAdmissionError(input.requestedModel)
        });
      }

      let routedInstanceUrl: string | undefined;
      if (modelRouter) {
        try {
          const decision = await modelRouter.route(input, approvedModel.providerModelId);
          routedInstanceUrl = decision.instanceUrl;
          if (decision.affinityHit) {
            metrics.affinityRouteHitsTotal += 1;
          } else {
            metrics.affinityRouteMissesTotal += 1;
          }
          if (decision.reason === "overflow") {
            metrics.overflowRoutedTotal += 1;
          }
        } catch {
          metrics.affinityRouteMissesTotal += 1;
        }
      }

      // Streaming requests always take the direct path, never the Redis
      // job queue — the queue is a request/result key-value handoff with
      // no per-token channel between the worker process that calls the
      // model and the api process that answers the caller, so queueing a
      // streaming request would just buffer it exactly like the non-
      // streaming path anyway. This api-role pod calls the model runtime
      // itself for the duration of the stream instead.
      if (input.stream) {
        reply.hijack();
        const streamAbort = new AbortController();
        request.raw.on("close", () => {
          if (!reply.raw.writableEnded) {
            streamAbort.abort();
          }
        });
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
          "x-accel-buffering": "no"
        });
        const writeSSE = async (chunk: InferenceFabricStreamChunk): Promise<void> => {
          if (reply.raw.writableEnded || streamAbort.signal.aborted) return;
          const canContinue = reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
          if (!canContinue && !reply.raw.writableEnded) {
            // Bound the wait by the disconnect signal: a client that goes away
            // never emits "drain", so an unbounded wait would hang forever.
            try {
              await once(reply.raw, "drain", { signal: streamAbort.signal });
            } catch (error) {
              // Client disconnected while we waited; the caller stops on the abort.
              if (!streamAbort.signal.aborted) throw error;
            }
          }
        };
        try {
          for await (const chunk of processInferenceStream(input, routedInstanceUrl, streamAbort.signal)) {
            if (chunk.type === "error") {
              // This used to be silently swallowed into the SSE payload
              // with no server-side trace at all — a real production
              // failure here was invisible in logs, only visible to the
              // end user as a generic "processing service encountered an
              // error" message with no way to diagnose it after the fact.
              request.log.error(
                { model: input.requestedModel, message: chunk.message },
                "Streaming inference failed"
              );
            }
            await writeSSE(chunk);
            // Client went away: stop pulling chunks. Leaving the loop calls the
            // generator's return(), which runs its cleanup and closes the
            // upstream response instead of generating tokens nobody reads.
            if (streamAbort.signal.aborted) break;
            if (chunk.type === "done" || chunk.type === "error") break;
          }
        } catch (error) {
          request.log.error({ err: error, model: input.requestedModel }, "Streaming inference pipeline threw");
          await writeSSE({ type: "error", message: error instanceof Error ? error.message : "unknown error" }).catch(() => undefined);
        } finally {
          if (!reply.raw.writableEnded) reply.raw.end();
          metrics.requestDurationMsTotal += performance.now() - startedAt;
        }
        return;
      }

      // Requests carrying images also take the direct path: the queue
      // would hold their bytes in Redis for the request's lifetime.
      if (config.FEDERIS_INFERENCE_QUEUE_MODE === "redis" && !input.images?.length) {
        const job: InferenceJob = {
          jobId: `job_${randomUUID()}`,
          input,
          routedInstanceUrl
        };

        await queueBackend.enqueue(job);
        metrics.queueEnqueuedTotal += 1;
        const result = await queueBackend.awaitResult(
          job.jobId,
          config.FEDERIS_INFERENCE_QUEUE_WAIT_TIMEOUT_MS,
          config.FEDERIS_INFERENCE_QUEUE_POLL_INTERVAL_MS
        );

        if (!result) {
          metrics.queueTimeoutTotal += 1;
          metrics.requestDurationMsTotal += performance.now() - startedAt;
          return reply.status(504).send({
            error:
              "Federis AI inference queue timed out while waiting for worker completion."
          });
        }

        const latency = performance.now() - startedAt;
        recordLatency(metrics, latency);
        metrics.requestDurationMsTotal += latency;
        const parsedResult = InferenceFabricResponseSchema.parse(result);
        // The worker converts an upstream failure into a schema-valid
        // "degraded" answer so a lost/crashed worker can never leave a job
        // silently unresolvable — but that must not also mean a rate limit
        // or outage looks like HTTP 200 success to this route's caller
        // (apps/api's ResilientInferenceProvider), which needs the real
        // status to decide whether/how to retry.
        if (parsedResult.errorStatus) {
          if (parsedResult.retryAfterMs !== undefined) {
            reply.header("retry-after-ms", String(parsedResult.retryAfterMs));
          }
          return reply.status(parsedResult.errorStatus).send(parsedResult);
        }
        return parsedResult;
      }

      try {
        const result = InferenceFabricResponseSchema.parse(
          await processInference(input, routedInstanceUrl)
        );
        const latency = performance.now() - startedAt;
        recordLatency(metrics, latency);
        metrics.requestDurationMsTotal += latency;
        return result;
      } catch (error) {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        if (error instanceof InferenceUpstreamError) {
          if (error.retryAfterMs !== undefined) {
            reply.header("retry-after-ms", String(error.retryAfterMs));
          }
          return reply.status(error.status).send({ error: error.message });
        }
        return reply.status(502).send({
          error: error instanceof Error ? error.message : "unexpected inference failure"
        });
      }
    }
  );

  // Deliberately separate from /v1/generate above rather than a shared
  // branch inside it — an embeddings call carries no chat "question",
  // retrieval evidence, or streaming option (EmbeddingsRequestSchema is a
  // genuinely different contract from InferenceFabricRequestSchema), so
  // reusing that route's queue/streaming plumbing would mean threading a
  // second request shape through all of it for no benefit: an embedding
  // call is a single fast upstream round trip with no per-token stream to
  // buffer or queue-wait on.
  app.post(
    "/v1/embeddings",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      const startedAt = performance.now();
      metrics.requestsTotal += 1;

      const parsed = EmbeddingsRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(400).send({
          error: parsed.error.issues[0]?.message ?? "Invalid embeddings request."
        });
      }
      const input = parsed.data;

      if (!catalogSync.servable()) {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(503).send({ error: catalogUnavailableMessage() });
      }
      const approvedModel = findApprovedModel(catalogSync.current(), input.requestedModel);
      if (!approvedModel) {
        metrics.admissionDeniedTotal += 1;
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(403).send({ error: buildAdmissionError(input.requestedModel) });
      }

      if (approvedModel.task !== "embed") {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(400).send({
          error: `Approved model ${approvedModel.id} is not an embedding model (task=${approvedModel.task ?? "generate"}). Use /v1/generate for chat/completion models.`
        });
      }

      if (config.FEDERIS_INFERENCE_GATEWAY_MODE !== "vllm_openai") {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        return reply.status(400).send({
          error: `Embeddings require gateway mode vllm_openai (current: ${config.FEDERIS_INFERENCE_GATEWAY_MODE}).`
        });
      }

      try {
        const result = await callVllmEmbedding(input, approvedModel, {
          url: vllmEmbeddingsUrlForModel(config, approvedModel),
          timeoutMs: config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS,
          // Per-model credential (e.g. an Azure AI Foundry deployment key)
          // takes precedence over the shared gateway-wide
          // FEDERIS_INFERENCE_GATEWAY_API_KEY — same precedence and same
          // api-key-header-style override the external_openai chat path
          // already applies above; see callVllmEmbedding's apiKeyHeaderStyle
          // doc comment for why Bearer alone was never correct for these.
          ...(approvedModel.apiKey
            ? { apiKey: approvedModel.apiKey, apiKeyHeaderStyle: "api-key" as const }
            : config.FEDERIS_INFERENCE_GATEWAY_API_KEY
              ? { apiKey: config.FEDERIS_INFERENCE_GATEWAY_API_KEY }
              : {}),
          fetcher
        });
        const latency = performance.now() - startedAt;
        recordLatency(metrics, latency);
        metrics.requestDurationMsTotal += latency;
        return result;
      } catch (error) {
        metrics.requestDurationMsTotal += performance.now() - startedAt;
        if (error instanceof InferenceUpstreamError) {
          if (error.retryAfterMs !== undefined) {
            reply.header("retry-after-ms", String(error.retryAfterMs));
          }
          return reply.status(error.status).send({ error: error.message });
        }
        return reply.status(502).send({
          error: error instanceof Error ? error.message : "unexpected embeddings failure"
        });
      }
    }
  );

  app.get(
    "/v1/mfu-recovery",
    { preHandler: requireGatewayBearer },
    async (_request, reply) => {
      if (!mfuRecovery) {
        return reply.status(404).send({
          error: "MFU Recovery is not enabled. Set FEDERIS_MFU_RECOVERY_ENABLED=true."
        });
      }
      const mfuMetrics = mfuRecovery.getMetrics();
      return {
        productName: "Federis AI",
        service: "inference-gateway",
        mfuRecovery: {
          enabled: true,
          sla: mfuRecovery.getSla(),
          ...mfuMetrics,
          activeRecoveries: mfuRecovery.getActiveRecoveries(),
          recentEvents: mfuRecovery.getEvents().slice(-20),
        }
      };
    }
  );

  app.post(
    "/v1/mfu-recovery/warm-standby",
    { preHandler: requireGatewayBearer },
    async (request, reply) => {
      if (!mfuRecovery) {
        return reply.status(404).send({
          error: "MFU Recovery is not enabled."
        });
      }
      const body = request.body as { instanceUrl?: string; action?: string } | null;
      if (!body?.instanceUrl) {
        return reply.status(400).send({ error: "instanceUrl is required." });
      }
      if (body.action === "remove") {
        mfuRecovery.removeWarmStandby(body.instanceUrl);
        return { status: "removed", instanceUrl: body.instanceUrl };
      }
      mfuRecovery.registerWarmStandby(body.instanceUrl);
      return { status: "registered", instanceUrl: body.instanceUrl };
    }
  );

  return app;
};
