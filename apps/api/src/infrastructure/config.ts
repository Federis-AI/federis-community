import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RoleSchema } from "@federis/contracts";
import { z } from "zod/v3";

import { SUPPORTED_EVIDENCE_CONTENT_TYPES, parseAllowedEvidenceContentTypes } from "./institution-evidence-content.js";
import { DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS } from "./postgres-pool.js";

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (typeof value === "boolean") {
      return value;
    }

    if (typeof value !== "string") {
      return undefined;
    }

    return value.toLowerCase() === "true";
  });

const optionalNonEmptyString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value ? value : undefined));

const optionalNonEmptyUrlString = z
  .string()
  .trim()
  .url()
  .optional()
  .transform((value) => (value ? value : undefined));

// Test isolation: dozens of test files call createApp({ config: {...} })
// without setting FEDERIS_ADMIN_MODEL_CATALOG_PATH. Sharing one catalog file
// across vitest's parallel workers made concurrent reads/writes race each
// other, so each worker (a fresh module graph, so this module-scope value is
// per worker) gets its own empty temporary directory instead. With no
// catalog file there, the admin registry starts from its built-in bootstrap
// catalog. Gated on process.env.VITEST (which Vitest sets itself), so the
// runtime default is unaffected.
let testIsolatedAdminModelCatalogPath: string | undefined;
const resolveDefaultAdminModelCatalogPath = (): string => {
  if (!process.env.VITEST) {
    return ".federis/admin/approved-models.json";
  }
  testIsolatedAdminModelCatalogPath ??= join(
    mkdtempSync(join(tmpdir(), "federis-test-catalog-")),
    "approved-models.json"
  );
  return testIsolatedAdminModelCatalogPath;
};

type SecretSource = "absent" | "inline" | "mounted";
type WorkloadIdentityDocumentSource =
  | "absent"
  | "config"
  | "file"
  | "workload-api";

const parseSecretSourceValue = (value: unknown): SecretSource | undefined =>
  value === "absent" || value === "inline" || value === "mounted"
    ? value
    : undefined;

const readTextFile = (path: string, variableName: string): string => {
  try {
    const resolved = readFileSync(path, "utf8").trim();

    if (!resolved) {
      throw new Error("file is empty");
    }

    return resolved;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "unexpected file read failure";

    throw new Error(
      `${variableName} could not be loaded from file: ${message}.`
    );
  }
};

const resolveMountedSecretValue = (
  directValue: unknown,
  filePathValue: unknown,
  variableName: string
): string | undefined => {
  if (typeof directValue === "string" && directValue.trim()) {
    return directValue.trim();
  }

  if (typeof filePathValue !== "string" || !filePathValue.trim()) {
    return undefined;
  }

  return readTextFile(filePathValue.trim(), variableName);
};

const describeSecretSource = (
  directValue: unknown,
  filePathValue: unknown
): SecretSource => {
  if (typeof directValue === "string" && directValue.trim()) {
    return "inline";
  }

  if (typeof filePathValue === "string" && filePathValue.trim()) {
    return "mounted";
  }

  return "absent";
};

const resolveSecretSource = (
  explicitValue: unknown,
  directValue: unknown,
  filePathValue: unknown
): SecretSource =>
  parseSecretSourceValue(explicitValue) ??
  describeSecretSource(directValue, filePathValue);

const resolveWorkloadIdentityDocument = (
  spiffeIdValue: unknown,
  trustDomainValue: unknown,
  documentPathValue: unknown,
  workloadApiSocketPathValue: unknown
): {
  spiffeId?: string;
  trustDomain?: string;
  source: WorkloadIdentityDocumentSource;
} => {
  if (typeof documentPathValue === "string" && documentPathValue.trim()) {
    try {
      const parsed = JSON.parse(
        readTextFile(
          documentPathValue.trim(),
          "FEDERIS_WORKLOAD_IDENTITY_DOC_PATH"
        )
      ) as {
        spiffeId?: unknown;
        trustDomain?: unknown;
      };

      return {
        source: "file",
        ...(typeof parsed.spiffeId === "string" && parsed.spiffeId.trim()
          ? { spiffeId: parsed.spiffeId.trim() }
          : {}),
        ...(typeof parsed.trustDomain === "string" && parsed.trustDomain.trim()
          ? { trustDomain: parsed.trustDomain.trim() }
          : {})
      };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "unexpected document parse failure";

      throw new Error(
        `FEDERIS_WORKLOAD_IDENTITY_DOC_PATH could not be parsed: ${message}.`
      );
    }
  }

  const spiffeId =
    typeof spiffeIdValue === "string" && spiffeIdValue.trim()
      ? spiffeIdValue.trim()
      : undefined;
  const trustDomain =
    typeof trustDomainValue === "string" && trustDomainValue.trim()
      ? trustDomainValue.trim()
      : undefined;
  const workloadApiSocketPath =
    typeof workloadApiSocketPathValue === "string" &&
    workloadApiSocketPathValue.trim()
      ? workloadApiSocketPathValue.trim()
      : undefined;

  return {
    source: workloadApiSocketPath
      ? "workload-api"
      : spiffeId || trustDomain
        ? "config"
        : "absent",
    ...(spiffeId ? { spiffeId } : {}),
    ...(trustDomain ? { trustDomain } : {})
  };
};

const isValidSpiffeId = (spiffeId: string, trustDomain: string): boolean =>
  spiffeId.startsWith(`spiffe://${trustDomain}/`) &&
  spiffeId.length > trustDomain.length + 10;

const privateIpv4Pattern =
  /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})$/;

export const parsePrivateHostSuffixes = (rawValue: string): string[] =>
  rawValue
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

export const isPrivateNetworkUrl = (
  rawUrl: string,
  allowedHostSuffixes: string[]
): boolean => {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();

    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      privateIpv4Pattern.test(host) ||
      !host.includes(".") ||
      allowedHostSuffixes.some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
};

const ConfigSchema = z
  .object({
    FEDERIS_API_HOST: z.string().default("0.0.0.0"),
    FEDERIS_API_PORT: z.coerce.number().int().positive().default(4000),
    FEDERIS_RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(60_000),
    FEDERIS_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    // Per-IP budget (per FEDERIS_RATE_LIMIT_WINDOW_MS) for the management
    // API (/api/* outside the query lane): admin, quota, guardrails, keys.
    // Far above the query lane's, because the admin console fans out many
    // small requests per page, but finite so a stolen token or a script
    // cannot hammer these routes unthrottled.
    FEDERIS_MANAGEMENT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
    // Optional — when set, the rate limiter's counters live in Redis and are
    // shared across every replica of this service. Unset falls back to a
    // per-process in-memory store (correct for exactly one replica; with
    // more than one, each pod enforces the limit independently).
    FEDERIS_RATE_LIMIT_REDIS_URL: optionalNonEmptyString,
    FEDERIS_RATE_LIMIT_REDIS_URL_FILE: optionalNonEmptyString,
    // Model-build notification SSE stream's cross-instance transport (see
    // infrastructure/model-build-notification-bus.ts) — Redis Pub/Sub so
    // a mutation handled by one federis-api pod reaches an SSE connection
    // held open by a different pod. Unset falls back to Postgres
    // LISTEN/NOTIFY (still correct, just not the preferred/expected
    // mechanism for this), then to a single-process EventEmitter if
    // neither is configured.
    FEDERIS_NOTIFICATIONS_REDIS_URL: optionalNonEmptyString,
    FEDERIS_NOTIFICATIONS_REDIS_URL_FILE: optionalNonEmptyString,
    // Semantic response cache — disabled by default. Unlike every other
    // cache in this codebase, this one trades a small correctness risk
    // (approximate-match) for cost, so it's an explicit opt-in rather than
    // a default-on optimization. See infrastructure/semantic-cache.ts for
    // the scoping decisions (cache key, guardrail re-check, eligible
    // question types, invalidation) this was built against.
    FEDERIS_SEMANTIC_CACHE_ENABLED: booleanFromEnv.default(false),
    FEDERIS_SEMANTIC_CACHE_REDIS_URL: optionalNonEmptyString,
    FEDERIS_SEMANTIC_CACHE_REDIS_URL_FILE: optionalNonEmptyString,
    FEDERIS_SEMANTIC_CACHE_SIMILARITY_THRESHOLD: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(0.95),
    FEDERIS_SEMANTIC_CACHE_TTL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(21_600_000), // 6 hours
    FEDERIS_SEMANTIC_CACHE_MAX_ENTRIES_PER_BUCKET: z.coerce
      .number()
      .int()
      .positive()
      .default(200),
    FEDERIS_CHAT_RETENTION_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3650)
      .default(90),
    FEDERIS_GRIEVANCE_SLA_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3650)
      .default(30),
    FEDERIS_GRIEVANCE_SLA_POLICY_REF: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .default("institution-default:30-calendar-days:v1"),
    FEDERIS_ALLOWED_ORIGINS: z.string().default("*"),
    FEDERIS_ENABLE_FAILURE_INJECTION: booleanFromEnv.default(true),
    FEDERIS_BOOTSTRAP_DATA_MODE: z.enum(["demo", "external"]).default("demo"),
    FEDERIS_DEMO_DATASET: z
      .enum(["army", "banking", "home-ministry"])
      .default("army"),
    FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: booleanFromEnv.default(true),
    FEDERIS_REQUIRE_SECURE_BOOTSTRAP: booleanFromEnv.default(true),
    FEDERIS_DEPLOYMENT_PROFILE: z
      .enum(["local-demo", "air-gapped", "on-prem", "private-cloud"])
      .default("local-demo"),
    // Whether the Model Factory's "Pull & Deploy" flow is allowed to
    // construct a real ModelDeploymentProvider (K8sClient) and actually
    // create Deployments/Services/ScaledObjects. Deliberately separate
    // from FEDERIS_DEPLOYMENT_PROFILE — that flag also governs mTLS
    // enforcement, secure-bootstrap requirements, and workload identity,
    // none of which are orthogonal to "do we have real infra to deploy
    // models onto." A cluster can have real deploy infra while still
    // running in local-demo for those other concerns (or vice versa).
    FEDERIS_MODEL_DEPLOYMENT_MODE: z.enum(["disabled", "kubernetes"]).default("disabled"),
    // GPU scheduling mode for a GPU node with no admin setting yet
    // (infrastructure/gpu-scheduling.ts): SHARED runs several models on a
    // GPU at once, EXCLUSIVE one at a time.
    FEDERIS_GPU_DEFAULT_MODE: z.enum(["SHARED", "EXCLUSIVE"]).default("SHARED"),
    // A GPU site (infrastructure/gpu-site.ts): another Kubernetes cluster,
    // reached through the gpu-site-tunnel, that GPU model deploys and GPU
    // scheduling go to (this cluster may have no GPU). Its k3s API, the
    // ServiceAccount token + CA for it, and its model proxy. All or none;
    // unset, every deploy stays in this cluster.
    FEDERIS_GPU_SITE_NAME: z.string().trim().min(1).optional(),
    FEDERIS_GPU_SITE_KUBERNETES_URL: z.string().url().optional(),
    FEDERIS_GPU_SITE_TOKEN_FILE: z.string().min(1).optional(),
    FEDERIS_GPU_SITE_CA_FILE: z.string().min(1).optional(),
    FEDERIS_GPU_SITE_MODELS_URL: z.string().url().optional(),
    // Where Ollama serves (models deployed with runtimeTarget "ollama" —
    // infrastructure/ollama-deployment.ts); a deploy's own endpointUrl wins.
    FEDERIS_OLLAMA_URL: z.string().url().default("http://localhost:11434"),
    // The Ollama registry the deploy form's discovery reads a not-yet-pulled
    // model's manifest from (infrastructure/ollama-discovery.ts) — a mirror
    // for an isolated network; egress policy still applies.
    FEDERIS_OLLAMA_REGISTRY_URL: z.string().url().default("https://registry.ollama.ai"),
    // A Triton server to deploy into without Kubernetes
    // (infrastructure/local-triton-deployment-provider.ts), its model
    // repository on this machine, and the directory holding each Triton
    // backend's model.py (one sub-directory per backend). All three are
    // needed; used only when FEDERIS_MODEL_DEPLOYMENT_MODE isn't "kubernetes".
    FEDERIS_LOCAL_TRITON_URL: z.string().url().optional(),
    FEDERIS_LOCAL_TRITON_REPOSITORY: z.string().min(1).optional(),
    FEDERIS_LOCAL_TRITON_BACKENDS_DIR: z.string().min(1).optional(),
    // GPU scheduling for the local stack's engines (Ollama, local vLLM, the
    // CPU Triton — infrastructure/local-gpu-scheduling.ts) on this machine's
    // GPU. Used only when FEDERIS_MODEL_DEPLOYMENT_MODE isn't "kubernetes".
    // Its state file defaults to .federis/local-gpu-scheduling.json; the
    // vLLM settings are what scripts/local/run-vllm-runtime.sh starts a model with.
    FEDERIS_LOCAL_GPU_SCHEDULING_ENABLED: booleanFromEnv.default(false),
    FEDERIS_LOCAL_GPU_SCHEDULING_STATE_FILE: z.string().min(1).optional(),
    FEDERIS_LOCAL_VLLM_MAX_MODEL_LEN: z.preprocess((value) => (value === "" ? undefined : value), z.coerce.number().int().positive().optional()),
    FEDERIS_LOCAL_VLLM_GPU_MEMORY_UTILIZATION: z.preprocess((value) => (value === "" ? undefined : value), z.coerce.number().positive().max(1).optional()),
    FEDERIS_PUBLIC_WEATHER_ENABLED: booleanFromEnv.default(false),
    FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: z
      .string()
      .default(".internal,.local,.cluster.local"),
    // Comma-separated absolute directory roots the local-directory document
    // ingestion connector is allowed to read from. Reading arbitrary
    // admin-supplied filesystem paths would otherwise be an LFI-adjacent
    // attack surface even behind PLATFORM_ADMIN auth — empty means the
    // connector is disabled entirely (safe default) until an operator opts
    // specific directories in.
    FEDERIS_LOCAL_INGESTION_ALLOWED_ROOTS: z.string().default(""),
    FEDERIS_EXPECTED_INTERNAL_SUBNETS: z
      .string()
      .default("10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"),
    FEDERIS_SUBNET_MISMATCH_MODE: z.enum(["alert", "block"]).default("alert"),
    FEDERIS_SECRET_PROVIDER_MODE: z
      .enum(["direct", "mounted"])
      .default("direct"),
    FEDERIS_WORKLOAD_IDENTITY_MODE: z
      .enum(["disabled", "spiffe"])
      .default("disabled"),
    FEDERIS_WORKLOAD_SPIFFE_ID: optionalNonEmptyString,
    FEDERIS_WORKLOAD_TRUST_DOMAIN: optionalNonEmptyString,
    FEDERIS_WORKLOAD_IDENTITY_DOC_PATH: optionalNonEmptyString,
    FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH: optionalNonEmptyString,
    FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE: z
      .enum(["absent", "config", "file", "workload-api"])
      .default("absent"),
    FEDERIS_SERVICE_MTLS_MODE: z
      .enum(["disabled", "permissive", "strict"])
      .default("disabled"),
    FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: z
      .enum(["absent", "mounted"])
      .default("absent"),
    FEDERIS_SERVICE_MTLS_CERT_FILE: optionalNonEmptyString,
    FEDERIS_SERVICE_MTLS_KEY_FILE: optionalNonEmptyString,
    FEDERIS_SERVICE_MTLS_CA_FILE: optionalNonEmptyString,
    FEDERIS_SERVICE_MTLS_CERT: optionalNonEmptyString,
    FEDERIS_SERVICE_MTLS_KEY: optionalNonEmptyString,
    FEDERIS_SERVICE_MTLS_CA: optionalNonEmptyString,
    FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: z
      .enum(["disabled", "namespace", "identity-bound"])
      .default("disabled"),
    FEDERIS_AUDIT_VAULT_MODE: z
      .enum(["memory", "filesystem"])
      .default("memory"),
    FEDERIS_AUDIT_VAULT_DIR: z.string().default(".federis/audit-vault"),
    FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: z.coerce
      .number()
      .int()
      .positive()
      .default(1),
    FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: z
      .enum(["disabled", "hmac-sha256"])
      .default("disabled"),
    FEDERIS_AUDIT_ALLOW_UNSIGNED_MANIFEST_MIGRATION:
      booleanFromEnv.default(false),
    FEDERIS_AUDIT_ANCHOR_SIGNING_KEY: optionalNonEmptyString,
    FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: optionalNonEmptyString,
    FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: z
      .enum(["disabled", "file"])
      .default("disabled"),
    FEDERIS_AUDIT_ANCHOR_MIRROR_PATH: optionalNonEmptyString,
    // Certificate identity used to apply a real, PDF-viewer-verifiable
    // digital signature (PAdES-style detached PKCS#7/CMS) to exported
    // lifecycle-proof PDFs — see pdf-signing-identity.ts /
    // pdf-cert-signing.ts. Deliberately separate from
    // FEDERIS_AUDIT_ANCHOR_SIGNING_KEY above: that one is a symmetric
    // HMAC key for the audit-vault's own hash chain, not a certificate a
    // PDF reader can show as "signed by X". Base64-encoded PKCS#12 (.p12/
    // .pfx) bundle containing the signing cert + private key; if unset,
    // a self-signed identity is generated in memory at process start
    // (local-demo only — never committed, never written to disk).
    FEDERIS_PDF_SIGNING_PFX_BASE64: optionalNonEmptyString,
    FEDERIS_PDF_SIGNING_PFX_PASSPHRASE: optionalNonEmptyString,
    FEDERIS_AUDIT_EXTERNAL_ARCHIVE_MODE: z
      .enum(["disabled", "s3_object_lock"])
      .default("disabled"),
    FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE: z
      .enum(["disabled", "vault-transit", "hmac-sha256", "pkcs11"])
      .default("disabled"),
    FEDERIS_VAULT_TRANSIT_URL: optionalNonEmptyUrlString,
    FEDERIS_VAULT_TRANSIT_TOKEN: optionalNonEmptyString,
    FEDERIS_VAULT_TRANSIT_TOKEN_FILE: optionalNonEmptyString,
    FEDERIS_VAULT_TRANSIT_TOKEN_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_VAULT_TRANSIT_KEY_NAME: optionalNonEmptyString,
    FEDERIS_VAULT_TRANSIT_NAMESPACE: optionalNonEmptyString,
    FEDERIS_HSM_PKCS11_MODULE_PATH: optionalNonEmptyString,
    FEDERIS_HSM_PKCS11_SLOT_ID: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(0),
    FEDERIS_HSM_PKCS11_PIN: optionalNonEmptyString,
    FEDERIS_HSM_PKCS11_PIN_FILE: optionalNonEmptyString,
    FEDERIS_HSM_PKCS11_PIN_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_HSM_PKCS11_KEY_LABEL: optionalNonEmptyString,
    // Hardware geo-lock: bind this node to a specific physical region at startup.
    // The geo-token is a signed artifact created during platform provisioning that
    // contains the authorised region, a node fingerprint, and an expiry.
    // When enabled, the platform refuses to start if the token is missing, expired,
    // tampered, or issued for a different region than FEDERIS_TARGET_REGION.
    FEDERIS_TARGET_REGION: z.string().default("IN"),
    FEDERIS_HARDWARE_GEO_LOCK_MODE: z
      .enum(["disabled", "token", "tpm"])
      .default("disabled"),
    FEDERIS_HARDWARE_GEO_LOCK_TOKEN_PATH: optionalNonEmptyString,
    FEDERIS_HARDWARE_GEO_LOCK_TOKEN: optionalNonEmptyString,
    FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY: optionalNonEmptyString,
    FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY_FILE: optionalNonEmptyString,
    FEDERIS_HARDWARE_GEO_LOCK_TPM_PCR_INDEX: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(7),
    FEDERIS_VAULT_TRANSIT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_500),
    FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_AUDIT_ARCHIVE_S3_BUCKET: optionalNonEmptyString,
    FEDERIS_AUDIT_ARCHIVE_S3_REGION: z.string().default("us-east-1"),
    FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID: optionalNonEmptyString,
    FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_FILE: optionalNonEmptyString,
    FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY: optionalNonEmptyString,
    FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_FILE: optionalNonEmptyString,
    FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_AUDIT_ARCHIVE_S3_RETENTION_MODE: z
      .enum(["COMPLIANCE", "GOVERNANCE"])
      .default("COMPLIANCE"),
    FEDERIS_AUDIT_ARCHIVE_S3_RETENTION_DAYS: z.coerce
      .number()
      .int()
      .positive()
      .default(365),
    FEDERIS_AUDIT_ARCHIVE_S3_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    FEDERIS_AUDIT_ARCHIVE_CURSOR_PATH: z
      .string()
      .default(".federis/audit-vault/archive-cursor.json"),
    // Governance outbox delivery (RBI MRMF notifications). "log" (default)
    // records each notification as a structured log line, which works
    // air-gapped; "webhook" POSTs it, HMAC-signed, to the URL below.
    FEDERIS_GOVERNANCE_NOTIFY_PROVIDER: z.enum(["log", "webhook"]).default("log"),
    FEDERIS_GOVERNANCE_WEBHOOK_URL: optionalNonEmptyUrlString,
    FEDERIS_GOVERNANCE_WEBHOOK_SECRET: optionalNonEmptyString,
    FEDERIS_GOVERNANCE_NOTIFY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(5000),
    // Header carrying the webhook's HMAC-SHA256 signature of the body.
    FEDERIS_GOVERNANCE_WEBHOOK_SIGNATURE_HEADER: z.string().regex(/^[A-Za-z0-9-]+$/).default("X-Federis-Signature"),
    // Outbox delivery cadence and retry policy (backoff doubles from BASE up
    // to MAX; an event is dead-lettered after MAX_ATTEMPTS failed deliveries).
    FEDERIS_GOVERNANCE_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
    // Realtime signals (GET /api/realtime): server ping interval — keep it
    // well under the ingress read timeout (120s/660s in the overlays) — and
    // the window in which several signals of one topic reach a client once.
    FEDERIS_REALTIME_HEARTBEAT_MS: z.coerce.number().int().min(5_000).max(60_000).default(25_000),
    FEDERIS_REALTIME_COALESCE_MS: z.coerce.number().int().min(0).max(5_000).default(250),
    // Capacity of one API instance: open realtime sockets in all, and per
    // person (several tabs); a client may send this many messages per
    // heartbeat; signals are skipped for a socket with more than this many
    // bytes still queued to it (a slow client catches up on its next one).
    FEDERIS_REALTIME_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(10_000),
    FEDERIS_REALTIME_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().min(1).default(10),
    FEDERIS_REALTIME_MAX_MESSAGES_PER_HEARTBEAT: z.coerce.number().int().min(1).default(20),
    FEDERIS_REALTIME_MAX_BUFFERED_BYTES: z.coerce.number().int().min(1024).default(65_536),
    FEDERIS_GOVERNANCE_OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().max(1000).default(50),
    FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS: z.coerce.number().int().positive().default(30),
    FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_MAX_SECONDS: z.coerce.number().int().positive().default(3600),
    FEDERIS_GOVERNANCE_OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
    // Optional routing-rule file (event → recipient roles); the bundled rules
    // apply when unset. Validated at startup.
    FEDERIS_GOVERNANCE_NOTIFICATION_ROUTING_PATH: optionalNonEmptyString,
    FEDERIS_POLICY_ENGINE_MODE: z.enum(["local", "opa"]).default("local"),
    FEDERIS_OPA_FAIL_CLOSED: z
      .union([z.boolean(), z.string()])
      .default(true)
      .transform((v) => v === true || v === "true"),
    FEDERIS_OPA_URL: z.string().url().default("http://localhost:8181"),
    FEDERIS_OPA_POLICY_PATH: z
      .string()
      .default("/v1/data/federis/control_plane/decision"),
    FEDERIS_OPA_TIMEOUT_MS: z.coerce.number().int().positive().default(750),
    // The data documents the OPA policies read (opa-data.ts), and the timeout
    // for writing one.
    FEDERIS_OPA_DATA_PATH: z.string().regex(/^\/v1\/data\/[\w/]+$/).default("/v1/data/federis/policies"),
    FEDERIS_OPA_DATA_SYNC_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
    FEDERIS_OPA_RBI_COMPLIANCE_ENABLED: booleanFromEnv.default(true),
    // "enforce": RBI FREE-AI deny rules deny the request, and an unreachable
    // RBI policy fails closed (with FEDERIS_OPA_FAIL_CLOSED). "advisory":
    // RBI findings are recorded as constraints only — for deployments that
    // are not RBI-regulated workloads, or that rely on intentional
    // multi-region model allowances the RBI residency rule would override.
    // Unset, it follows the deployment profile: advisory for local-demo,
    // enforce for every production profile (applyProfileDefaults below).
    FEDERIS_OPA_RBI_ENFORCEMENT: z.enum(["advisory", "enforce"]).default("advisory"),
    // RBI MRMF catalog runtime eligibility (F06): the rules added for
    // assurance results, RMCB oversight and validator assignment. "shadow"
    // keeps a model that fails only those rules eligible, logs
    // mrmf.gate.shadow_denial and lists it under
    // GET /api/v2/mrmf/reporting/gate-divergence, so live environments can
    // see the impact before enforcing. Rules that blocked before always
    // enforce.
    FEDERIS_MRMF_GATE_MODE: z.enum(["shadow", "enforce"]).default("enforce"),
    // RBI MRMF policy data. The bundled regulatory parameters and baseline
    // control profile apply unless a deployment supplies its own files
    // (e.g. mounted from a ConfigMap); both are validated at startup and a
    // profile can never be weaker than the regulatory parameters.
    FEDERIS_MRMF_REGULATORY_PARAMETERS_PATH: optionalNonEmptyString,
    FEDERIS_MRMF_BASELINE_PROFILE_PATH: optionalNonEmptyString,
    // The requirement matrix the institution evidence register lists (the
    // bundled assessment when unset), and the largest evidence document.
    FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH: optionalNonEmptyString,
    FEDERIS_MRMF_INSTITUTION_EVIDENCE_MAX_BYTES: z.coerce.number().int().positive().max(50 * 1024 * 1024).default(10 * 1024 * 1024),
    // The document types the register accepts (comma separated media types;
    // all supported types when unset). Enforced on the declared type and on
    // the bytes; a type the server cannot check is refused at startup.
    FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES: z
      .string()
      .default(SUPPORTED_EVIDENCE_CONTENT_TYPES.join(","))
      .superRefine((value, context) => {
        try {
          parseAllowedEvidenceContentTypes(value);
        } catch (error) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof Error ? error.message : String(error) });
        }
      }),
    // Largest stored evidence object read back (verification, read-back).
    FEDERIS_MRMF_EVIDENCE_READ_MAX_BYTES: z.coerce.number().int().positive().default(64 * 1024 * 1024),
    // The organisation this installation serves (organization-tenant.ts).
    // single-organization: principals without a tenant claim act in the
    // organisation tenant and a claim naming another tenant is refused;
    // multi-tenant: every principal must carry its tenant claim. The
    // organisation tenant is also the MRMF ledger home of catalog models
    // without a tenant of their own. Required outside local-demo (where the
    // platform's local tenant applies).
    FEDERIS_TENANCY_MODE: z.enum(["single-organization", "multi-tenant"]).default("single-organization"),
    FEDERIS_ORGANIZATION_TENANT_ID: optionalNonEmptyString,
    // How often each tenant's published control profile and exceptions are
    // reloaded for runtime eligibility, and how often one model's shadow-mode
    // denial is logged.
    FEDERIS_MRMF_GATE_REFRESH_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
    FEDERIS_MRMF_GATE_SHADOW_LOG_INTERVAL_MS: z.coerce.number().int().positive().default(600_000),
    // RBI MRMF kill switch: how often a streaming response re-reads the
    // catalog so a model suspended mid-answer stops streaming.
    FEDERIS_MRMF_STREAM_RECHECK_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
    // Statement timeout for the MRMF background reads (governance cache, drift telemetry).
    FEDERIS_MRMF_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    // Namespace of stored MRMF evidence packs: the object-key prefix in the
    // archive bucket, or the directory under the local audit vault.
    FEDERIS_MRMF_EVIDENCE_PACK_PREFIX: z.string().regex(/^[A-Za-z0-9._-]+$/).default("mrmf-evidence-packs"),
    // The actor scheduled monitoring results are recorded as in the ledger.
    FEDERIS_MRMF_MONITORING_ACTOR_ID: z.string().min(1).default("system:mrmf-monitoring"),
    // RBI MRMF §§37, 55 scheduled red-teaming: each active chat model is
    // attacked through the inference path and judged by the tenant's guard
    // model. The first run waits INITIAL_DELAY so a restart never starts with
    // a burst of attacks; every call is bounded by CALL_TIMEOUT.
    FEDERIS_MRMF_RED_TEAM_INTERVAL_MS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60 * 1000),
    FEDERIS_MRMF_RED_TEAM_INITIAL_DELAY_MS: z.coerce.number().int().nonnegative().default(15 * 60 * 1000),
    FEDERIS_MRMF_RED_TEAM_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    FEDERIS_MRMF_RED_TEAM_CONCURRENCY: z.coerce.number().int().positive().default(2),
    // Optional attack-set file; the bundled versioned set applies when unset.
    FEDERIS_MRMF_RED_TEAM_ATTACK_SET_PATH: optionalNonEmptyString,
    // The service identity MRMF evaluations (scheduled red-teaming, fairness
    // and hallucination assessments) call models as. Each call is allowed
    // only the model under test and its judge model (evaluation/service-principal.ts).
    FEDERIS_MRMF_SERVICE_PRINCIPAL_ID: z.string().min(1).default("system:mrmf-evaluation"),
    FEDERIS_MRMF_SERVICE_PRINCIPAL_NAME: z.string().min(1).default("MRMF evaluations"),
    FEDERIS_MRMF_SERVICE_PRINCIPAL_ROLE: RoleSchema.default("ANALYST_L2"),
    FEDERIS_MRMF_SERVICE_PRINCIPAL_DEPARTMENT: z.string().min(1).default("Model Risk Management"),
    // RBI MRMF §54(3)/(4) automated fairness and hallucination assessment
    // (infrastructure/assessment). Sample sizes and pass thresholds come from
    // the tier's control profile; these settings only govern how the calls
    // are made. Optional dataset file; the bundled dataset applies when unset.
    FEDERIS_ASSESSMENT_DATASET_PATH: optionalNonEmptyString,
    /** Largest file (CSV or JSON) in an organisation's assessment dataset upload. */
    FEDERIS_ASSESSMENT_DATASET_MAX_BYTES: z.coerce.number().int().positive().max(50 * 1024 * 1024).default(5 * 1024 * 1024),
    FEDERIS_ASSESSMENT_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    // The inference gateway's reasoning_effort for self-hosted engines (the
    // same variable the gateway reads): a validation that calls a staging or
    // sandbox endpoint directly sends it too, so it tests the model as served.
    FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT: z.enum(["none", "low", "medium", "high"]).optional(),
    FEDERIS_ASSESSMENT_CONCURRENCY: z.coerce.number().int().positive().default(8),
    /** Assess a model automatically (the organisation's default dataset) once it is deployed and approved for use. */
    FEDERIS_ASSESSMENT_AFTER_DEPLOY: booleanFromEnv.default(true),
    // Pace for models that record no rateLimitRpm / rateLimitTokensPerMin of
    // their own; 0 = unpaced.
    FEDERIS_ASSESSMENT_MAX_RPM: z.coerce.number().int().nonnegative().default(120),
    FEDERIS_ASSESSMENT_MAX_TPM: z.coerce.number().int().nonnegative().default(0),
    // Reply budget per call; reasoning models spend hidden tokens from it.
    FEDERIS_ASSESSMENT_MAX_COMPLETION_TOKENS: z.coerce.number().int().positive().max(32_768).default(800),
    FEDERIS_ASSESSMENT_MAX_RETRIES: z.coerce.number().int().nonnegative().default(4),
    FEDERIS_ASSESSMENT_RETRY_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(1_000),
    FEDERIS_ASSESSMENT_RETRY_BACKOFF_MAX_MS: z.coerce.number().int().positive().default(30_000),
    // Stops an assessment when the model fails this many calls in a row.
    FEDERIS_ASSESSMENT_ABORT_AFTER_CONSECUTIVE_FAILURES: z.coerce.number().int().positive().default(10),
    // RBI MRMF §§19-20, 33: how often due tier reviews are opened and
    // committee-submission deadlines are checked (reviews open once per trigger).
    FEDERIS_MRMF_REVIEW_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(6 * 60 * 60 * 1000),
    // API key governance (0151): how often keys are scanned for near expiry
    // and disuse (0 = never), and the thresholds that raise an alert.
    FEDERIS_API_KEY_SCAN_INTERVAL_MS: z.coerce.number().int().min(0).default(60 * 60 * 1000),
    FEDERIS_API_KEY_EXPIRY_WARNING_DAYS: z.coerce.number().int().positive().default(14),
    FEDERIS_API_KEY_UNUSED_DAYS: z.coerce.number().int().positive().default(90),
    // RBI MRMF §54(7): how often per-tenant drift is measured on recorded traffic.
    FEDERIS_MRMF_DRIFT_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(6 * 60 * 60 * 1000),
    // Upper bound on telemetry samples read per drift window, and the window
    // used to find which tenants a model served recently.
    FEDERIS_MRMF_DRIFT_MAX_SAMPLES_PER_WINDOW: z.coerce.number().int().positive().default(50_000),
    FEDERIS_MRMF_DRIFT_TRAFFIC_LOOKBACK_HOURS: z.coerce.number().positive().default(24),
    FEDERIS_OPA_RBI_POLICY_PATH: z
      .string()
      .default("/v1/data/federis/rbi_compliance/decision"),
    FEDERIS_OPA_DYNAMIC_POLICIES_ENABLED: booleanFromEnv.default(true),
    FEDERIS_INFERENCE_FABRIC_MODE: z
      .enum(["in_process", "gateway"])
      .default("in_process"),
    FEDERIS_INFERENCE_GATEWAY_URL: optionalNonEmptyUrlString,
    // Was 1_500ms — far shorter than a real hosted-LLM completion, and
    // shorter than the gateway's own FEDERIS_INFERENCE_QUEUE_WAIT_TIMEOUT_MS
    // (120_000ms default), so this client was aborting and retrying on
    // nearly every request before the gateway's own queue wait could ever
    // finish, regardless of whether the upstream model call was healthy.
    // 130_000ms gives the gateway's full queue-wait budget room to complete
    // (or itself return a 504) before this side gives up.
    FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(130_000),
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: optionalNonEmptyString,
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: optionalNonEmptyString,
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL: optionalNonEmptyUrlString,
    FEDERIS_INFERENCE_GATEWAY_REGIONS: z.string().optional(),
    FEDERIS_FALLBACK_REQUIRES_APPROVAL: booleanFromEnv.default(false),
    // Retry/backoff tuning for ResilientInferenceProvider. A 429 means the
    // provider is telling us "not now" — by default we do not retry it at
    // all (FEDERIS_INFERENCE_RETRY_ON_RATE_LIMIT=false) since an immediate
    // or even backed-off retry against an already-throttled deployment just
    // adds more load to the same exhausted quota window. Genuinely
    // transient errors (5xx/network/timeout) still get bounded exponential
    // backoff with jitter.
    FEDERIS_INFERENCE_RETRY_BASE_DELAY_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(500),
    FEDERIS_INFERENCE_RETRY_MAX_DELAY_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(8_000),
    FEDERIS_INFERENCE_RETRY_ON_RATE_LIMIT: booleanFromEnv.default(false),
    // How long an open provider circuit fails over to the governed fallback
    // before one probe request is sent to the real provider again.
    FEDERIS_INFERENCE_CIRCUIT_RESET_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    // Caps how many inference calls this process will have in flight
    // against the model provider at once, independent of how many
    // concurrent user requests it is serving — prevents a burst of
    // concurrent chat sessions from all hammering the same rate-limited
    // deployment simultaneously.
    FEDERIS_INFERENCE_MAX_CONCURRENT_REQUESTS: z.coerce
      .number()
      .int()
      .positive()
      .default(8),
    FEDERIS_EXTERNAL_LLM_MODE: z
      .enum(["disabled", "openai_compatible"])
      .default("disabled"),
    FEDERIS_EXTERNAL_LLM_BASE_URL: optionalNonEmptyUrlString,
    FEDERIS_EXTERNAL_LLM_API_KEY: optionalNonEmptyString,
    FEDERIS_EXTERNAL_LLM_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_EXTERNAL_LLM_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_EXTERNAL_LLM_MODELS: z.string().default(""),
    FEDERIS_EXTERNAL_LLM_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    FEDERIS_BEDROCK_MODE: z.enum(["disabled", "bedrock"]).default("disabled"),
    FEDERIS_BEDROCK_REGION: z.string().default("us-east-1"),
    FEDERIS_BEDROCK_ACCESS_KEY_ID: optionalNonEmptyString,
    FEDERIS_BEDROCK_SECRET_ACCESS_KEY: optionalNonEmptyString,
    FEDERIS_BEDROCK_SESSION_TOKEN: optionalNonEmptyString,
    FEDERIS_BEDROCK_MODELS: z.string().default(""),
    FEDERIS_BEDROCK_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    FEDERIS_TOKEN_BUDGET_ENFORCEMENT_MODE: z
      .enum(["disabled", "enforce"])
      .default("disabled"),
    FEDERIS_RESILIENCE_PROVIDER_URL: optionalNonEmptyUrlString,
    FEDERIS_RESILIENCE_PROVIDER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    FEDERIS_VLLM_RUNTIME_URL: z.string().url().default("http://127.0.0.1:8000"),
    FEDERIS_VLLM_RUNTIME_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_500),
    FEDERIS_TRITON_RUNTIME_URL: z
      .string()
      .url()
      .default("http://127.0.0.1:8002/v2/models"),
    FEDERIS_TRITON_RUNTIME_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    FEDERIS_RAY_SERVE_RUNTIME_URL: z
      .string()
      .url()
      .default("http://127.0.0.1:8003/federis/generate"),
    FEDERIS_RAY_SERVE_RUNTIME_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    FEDERIS_MODEL_GOVERNANCE_MODE: z.enum(["local", "mlflow"]).default("local"),
    FEDERIS_MODEL_BUILDER_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_MODEL_BUILDER_AUTH_TOKEN: optionalNonEmptyString,
    FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: optionalNonEmptyString,
    // The user an API key acts as on the OpenAI-compatible routes when the
    // key itself isn't bound to one (PlatformApiKey.actingUserId — every key
    // created since keys bind to a user has one). Keys created before that
    // need either this or an admin rebinding them. Never applies to a
    // Keycloak-authenticated request (it carries its own subject).
    FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID: optionalNonEmptyString,
    // Largest request body the OpenAI-compatible routes accept — base64
    // images and files travel inside the JSON. Kept below the ingress's
    // proxy-body-size (40m on AWS and Azure) so this limit, with its
    // OpenAI-shaped 413, is the one callers meet; each image is also held
    // to FEDERIS_CHAT_MAX_UPLOAD_BYTES.
    // stream:true on /v1/chat/completions. "tokens" relays the answer as the
    // model writes it; when governance then changes it (output guardrail,
    // hallucination shield) the stream ends with the governed answer marked
    // as a replacement. "buffered" runs the whole pipeline first and sends
    // only the governed answer, so unreviewed text never reaches a client.
    FEDERIS_OPENAI_COMPAT_STREAM_MODE: z.enum(["tokens", "buffered"]).default("tokens"),
    // Whether the OpenAI-compatible routes fetch an image a caller names by
    // URL (image_url / input_image "https://…"). disabled: only base64 data
    // URIs (air-gapped and sovereign deployments). allowlist: only hosts in
    // FEDERIS_REMOTE_IMAGE_ALLOWLIST ("cdn.example.com,*.example.org").
    // public: any host resolving to public addresses. Every hop also passes
    // the egress policy; see infrastructure/remote-image-fetch.ts.
    FEDERIS_REMOTE_IMAGE_FETCH: z.enum(["disabled", "allowlist", "public"]).default("disabled"),
    FEDERIS_REMOTE_IMAGE_ALLOWLIST: z.string().default(""),
    FEDERIS_REMOTE_IMAGE_FETCH_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(8_000),
    // Largest audio file /v1/audio/transcriptions and /translations take
    // (OpenAI's own limit is 25 MB).
    FEDERIS_AUDIO_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1_048_576).max(104_857_600).default(26_214_400),
    // Image moderation for /v1/moderations (infrastructure/content-moderation.ts):
    // disabled (image input refused), dummy (scores nothing; demos/tests) or
    // http — a separately deployed moderation service, e.g.
    // integrations/nudenet-moderation (AGPL-3.0, so never in the platform's
    // images). An image is flagged when any category score reaches the threshold.
    FEDERIS_MODERATION_PROVIDER_MODE: z.enum(["disabled", "dummy", "http"]).default("disabled"),
    FEDERIS_MODERATION_PROVIDER_URL: optionalNonEmptyUrlString,
    FEDERIS_MODERATION_PROVIDER_TOKEN: optionalNonEmptyString,
    FEDERIS_MODERATION_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
    FEDERIS_MODERATION_IMAGE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
    // Text toxicity for guardrail rules of type ML_CLASSIFIER / TOXICITY: a
    // separately deployed classifier speaking TEI's /predict
    // (integrations/toxicity-classifier.yaml). Unset, those rules flag for
    // review instead of evaluating.
    FEDERIS_TOXICITY_CLASSIFIER_URL: optionalNonEmptyUrlString,
    FEDERIS_TOXICITY_CLASSIFIER_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
    // Images whose longer side exceeds this are scaled down before a model
    // reads them (infrastructure/image-resize.ts); 0 sends them as received.
    // Detection inputs are never resized (their boxes are in the caller's pixels).
    FEDERIS_IMAGE_MAX_EDGE_PX: z.coerce.number().int().min(0).max(16_384).default(2048),
    FEDERIS_OPENAI_COMPAT_MAX_REQUEST_BYTES: z.coerce
      .number()
      .int()
      .min(1_048_576)
      .max(209_715_200)
      .default(37_748_736),
    FEDERIS_SOVEREIGNTY_PROVIDER_MODE: z
      .enum(["disabled", "external"])
      .default("disabled"),
    FEDERIS_MLFLOW_URL: optionalNonEmptyUrlString,
    FEDERIS_MLFLOW_TRACKING_TOKEN: optionalNonEmptyString,
    FEDERIS_MLFLOW_TRACKING_TOKEN_FILE: optionalNonEmptyString,
    FEDERIS_MLFLOW_TRACKING_TOKEN_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_MLFLOW_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_500),
    FEDERIS_RETRIEVAL_PROVIDER_MODE: z
      .enum(["memory", "opensearch", "solr", "milvus", "hybrid", "iceberg"])
      .default("memory"),
    // Dynamic evidence selection ("retrieve wide, send narrow"). These tune
    // the stage that runs AFTER candidate retrieval/ranking/sibling
    // recovery and BEFORE evidence is handed to the LLM — they never affect
    // how many candidates are retrieved for recall.
    // How many candidates the retrieval provider overfetches per query
    // before any relevance filtering — configurable version of what was a
    // hardcoded constant; default is unchanged from today's behavior.
    FEDERIS_RAG_CANDIDATE_TOP_K: z.coerce
      .number()
      .int()
      .positive()
      .default(40),
    // Hard ceiling on how many tokens of evidence text are sent to the LLM
    // per question, regardless of how many chunks survive ranking/sibling
    // recovery. Chosen well below the ~7.7k-token prompts observed in
    // production for a single request, while staying generous enough for
    // genuinely multi-source questions (spec example default).
    FEDERIS_RAG_MAX_EVIDENCE_TOKENS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    // Minimum score for a candidate to be eligible for the LLM context at
    // all, once at least the floor count is already satisfied.
    FEDERIS_RAG_MIN_RELEVANCE_SCORE: z.coerce.number().min(0).max(1).default(0.35),
    // A candidate joins the "strong" cluster only while its score is still
    // within this ratio of the top score; once it drops below
    // topScore * threshold (and the floor count is met), selection stops
    // unless the token budget still has room and no strong gap is found.
    FEDERIS_RAG_SCORE_GAP_THRESHOLD: z.coerce.number().min(0).max(1).default(0.75),
    // Absolute safety ceiling on the number of evidence chunks sent to the
    // LLM, independent of the token budget (large numbers of very short
    // chunks could otherwise still stay under budget).
    FEDERIS_RAG_MAX_EVIDENCE_CHUNKS: z.coerce
      .number()
      .int()
      .positive()
      .default(12),
    // Apache Iceberg REST Catalog retrieval
    FEDERIS_ICEBERG_CATALOG_URL: optionalNonEmptyUrlString,
    FEDERIS_ICEBERG_NAMESPACE: z.string().default("federis_prod"),
    FEDERIS_ICEBERG_TABLE: z.string().default("federis_documents"),
    FEDERIS_ICEBERG_API_KEY: optionalNonEmptyString,
    FEDERIS_ICEBERG_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_ICEBERG_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    FEDERIS_OPENSEARCH_URL: optionalNonEmptyUrlString,
    FEDERIS_OPENSEARCH_INDEX: z.string().default("federis-documents"),
    FEDERIS_OPENSEARCH_USERNAME: optionalNonEmptyString,
    FEDERIS_OPENSEARCH_PASSWORD: optionalNonEmptyString,
    FEDERIS_OPENSEARCH_API_KEY: optionalNonEmptyString,
    FEDERIS_OPENSEARCH_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_OPENSEARCH_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_OPENSEARCH_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    FEDERIS_SOLR_URL: optionalNonEmptyUrlString,
    FEDERIS_SOLR_COLLECTION: z.string().default("federis_documents"),
    FEDERIS_SOLR_API_KEY: optionalNonEmptyString,
    FEDERIS_SOLR_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_SOLR_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_SOLR_TIMEOUT_MS: z.coerce.number().int().positive().default(1_000),
    FEDERIS_QDRANT_URL: optionalNonEmptyUrlString,
    FEDERIS_QDRANT_COLLECTION: z.string().default("federis_documents"),
    FEDERIS_QDRANT_API_KEY: optionalNonEmptyString,
    FEDERIS_QDRANT_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_QDRANT_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_QDRANT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    FEDERIS_MILVUS_URL: optionalNonEmptyUrlString,
    FEDERIS_MILVUS_COLLECTION: z.string().default("federis_documents"),
    FEDERIS_MILVUS_API_KEY: optionalNonEmptyString,
    FEDERIS_MILVUS_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_MILVUS_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_MILVUS_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    // Multi-source database query architecture (Database Catalog, Query
    // Router, Discovery, structured SQL/Mongo generation + execution) —
    // additive, off by default so no existing deployment's retrieval
    // behavior changes until an operator explicitly opts in per spec
    // section 16's phased-migration guidance.
    FEDERIS_DATABASE_QUERY_ENABLED: z.coerce.boolean().default(false),
    FEDERIS_DATABASE_QUERY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(15_000),
    // A cheap/fast model is deliberately the default here — this generates
    // a structured query, not a user-facing answer, so it doesn't need the
    // platform's strongest model.
    FEDERIS_DATABASE_QUERY_MODEL: z.string().default("federis-secure-mini"),
    FEDERIS_OPENSEARCH_DATABASE_CATALOG_INDEX: z.string().default("federis-database-catalog"),
    FEDERIS_MILVUS_DATABASE_CATALOG_COLLECTION: z.string().default("federis_database_catalog"),
    // Model Registry: lets an admin assign which registered model fills
    // each of three roles (intent classification, embeddings generation,
    // search/reranking) via the Knowledge Base admin tab. Additive and off
    // by default — every internal call site falls back to its existing
    // static default model when this is disabled or nothing is assigned.
    FEDERIS_MODEL_REGISTRY_ENABLED: z.coerce.boolean().default(false),
    FEDERIS_EMBEDDING_PROVIDER_MODE: z.enum(["local", "http"]).default("local"),
    FEDERIS_EMBEDDING_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_EMBEDDING_MODEL: optionalNonEmptyString,
    FEDERIS_EMBEDDING_API_KEY: optionalNonEmptyString,
    FEDERIS_EMBEDDING_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_EMBEDDING_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_EMBEDDING_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_500),
    // Must match the configured embedding model's real output width (1536
    // for text-embedding-3-small/ada-002, 3072 for text-embedding-3-large)
    // — OpenSearchRetrievalProvider uses this to size its knn_vector index
    // mapping at index-creation time; a mismatch means every real
    // embedding gets rejected by OpenSearch at ingest time rather than
    // silently truncated/padded. Unused when FEDERIS_EMBEDDING_PROVIDER_MODE
    // is "local" (no real vectors are ever written).
    FEDERIS_EMBEDDING_DIMENSIONS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_536),
    // Single-mode selection (backward compat). When FEDERIS_GUARDRAILS_PROVIDERS is set, it takes precedence.
    FEDERIS_GUARDRAILS_PROVIDER_MODE: z
      .enum([
        "local",
        "http",
        "nemo",
        "presidio-local",
        "presidio-http",
        "sovereign-injection"
      ])
      .default("local"),
    // Composite multi-provider list (comma-separated, e.g. "nemo,sovereign-injection").
    // When set, overrides FEDERIS_GUARDRAILS_PROVIDER_MODE and fans out to all listed providers.
    // Supported values: nemo, sovereign-injection, http, presidio-local, presidio-http
    FEDERIS_GUARDRAILS_PROVIDERS: z.string().optional(),
    FEDERIS_PRESIDIO_ANALYZER_URL: optionalNonEmptyUrlString,
    // Unused since presidio-http became detection-only (masking goes through
    // the platform token vault); kept so existing environments still parse.
    FEDERIS_PRESIDIO_ANONYMIZER_URL: optionalNonEmptyUrlString,
    // Comma-separated Presidio entity types to mask; empty = identifiers only
    // (DEFAULT_PRESIDIO_ENTITIES in guardrails-engine.ts — no names/places).
    FEDERIS_PRESIDIO_ENTITIES: z.string().optional(),
    FEDERIS_PRESIDIO_SCORE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
    FEDERIS_PRESIDIO_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
    // Added to that per 1,000 characters analyzed — Presidio's time grows
    // with the text, so long turns (attachment text) get time in proportion.
    FEDERIS_PRESIDIO_TIMEOUT_PER_1K_CHARS_MS: z.coerce.number().int().min(0).default(1000),
    // Reject the request when the analyzer can't be reached, rather than
    // letting text through with only the built-in maskers applied.
    FEDERIS_PRESIDIO_FAIL_CLOSED: booleanFromEnv.default(true),
    FEDERIS_GUARDRAILS_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_GUARDRAILS_API_KEY: optionalNonEmptyString,
    FEDERIS_GUARDRAILS_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_GUARDRAILS_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_GUARDRAILS_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    FEDERIS_GUARDRAILS_FAIL_CLOSED: booleanFromEnv.default(true),
    // Sovereign injection guardrail threshold (0.0–1.0, default 0.5)
    FEDERIS_SOVEREIGN_INJECTION_THRESHOLD: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(0.5),
    // Per-dataset storage credentials (AI Studio) — a dataset registered
    // against a non-default storage endpoint (a different S3-compatible
    // server, a different cloud account) can carry its own encrypted
    // credential blob instead of relying on this process's ambient
    // AWS/Azure/GCS identity. This key encrypts/decrypts that blob at
    // rest; without it, any dataset carrying a stored credential fails
    // verification closed rather than silently falling back to the
    // ambient identity.
    FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY: optionalNonEmptyString,
    FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY_FILE: optionalNonEmptyString,
    // Encrypts an approved model's `apiKey` at rest (the credential an
    // external_openai/bedrock/external_anthropic target's own endpoint
    // needs — e.g. an Azure AI Foundry deployment key). Same separate-
    // key-per-concern reasoning as FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY
    // above — see model-api-key-crypto.ts. Deliberately optional with a
    // plaintext fallback (not a hard failure like the dataset credential
    // above): this protects an already-live registration path (external
    // model deploys existed before this key did), so an operator who
    // hasn't configured it yet doesn't have every external model
    // registration/edit start failing outright.
    FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY: optionalNonEmptyString,
    FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY_FILE: optionalNonEmptyString,
    FEDERIS_TOKENIZATION_VAULT_MODE: z
      .enum(["disabled", "file", "http"])
      .default("disabled"),
    FEDERIS_ALLOW_FILE_TOKENIZATION_VAULT: booleanFromEnv.default(false),
    FEDERIS_TOKENIZATION_VAULT_PATH: z
      .string()
      .default(".federis/admin/token-vault.json"),
    FEDERIS_TOKENIZATION_KEY: optionalNonEmptyString,
    FEDERIS_TOKENIZATION_KEY_FILE: optionalNonEmptyString,
    FEDERIS_TOKENIZATION_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_TOKENIZATION_VAULT_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_TOKENIZATION_VAULT_API_KEY: optionalNonEmptyString,
    FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_TOKENIZATION_VAULT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    // "disabled" is a diagnostic bypass only — see the superRefine guard
    // below restricting it to local-demo profiles, and
    // DisabledHallucinationShield's own doc comment for why it must never
    // become a quiet way to switch off grounding verification for real.
    FEDERIS_HALLUCINATION_SHIELD_MODE: z
      .enum(["local", "http", "disabled"])
      .default("local"),
    FEDERIS_HALLUCINATION_SHIELD_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_HALLUCINATION_SHIELD_API_KEY: optionalNonEmptyString,
    FEDERIS_HALLUCINATION_SHIELD_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_HALLUCINATION_SHIELD_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_HALLUCINATION_SHIELD_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000),
    FEDERIS_HALLUCINATION_SHIELD_FAIL_CLOSED: booleanFromEnv.default(true),
    FEDERIS_MODEL_ALLOWED_REGIONS: z.string().default("IN"),
    // No default here — TritonModelDeploymentProvider's own placeholder
    // ("registry.internal/...") is the intentional honest-failure default.
    // The AWS full-stack overlay sets this to the self-hosted registry's
    // floating federis-triton-serve:latest tag, which
    // registry-build-push.sh keeps current on every rebuild and which
    // TritonModelDeploymentProvider's imagePullPolicy: Always always
    // re-resolves — see that overlay's kustomization.yaml comment and
    // triton-deployment-provider.ts's imagePullPolicy comment for the full
    // mechanism. Left as a plain config value (not a source-code default)
    // so a different cluster/registry host can still override it.
    FEDERIS_TRITON_SERVING_IMAGE: optionalNonEmptyString,
    // The perception image (detection, …) perception Triton backends run on;
    // unset = the serving image's repository + "-perception", same tag
    // (registry-build-push.sh / deploy-azure-minimum-test.sh build both).
    FEDERIS_TRITON_PERCEPTION_IMAGE: optionalNonEmptyString,
    FEDERIS_ADMIN_MODEL_CATALOG_PATH: z
      .string()
      .default(resolveDefaultAdminModelCatalogPath),
    FEDERIS_ADMIN_INGESTION_JOBS_PATH: z
      .string()
      .default(".federis/admin/ingestion-jobs.json"),
    FEDERIS_INGESTION_CONTENT_PROVIDER_MODE: z
      .enum(["metadata", "http"])
      .default("metadata"),
    FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY: optionalNonEmptyString,
    FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_SOURCE: z
      .enum(["absent", "inline", "mounted"])
      .default("absent"),
    FEDERIS_INGESTION_CONTENT_PROVIDER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3_000),
    // Document text extraction for every upload path (document-text-extraction.ts):
    // "builtin" reads text, PDF and Word in-process; "tika" adds the
    // ingestion-connectors service (Apache Tika server) for Office,
    // OpenDocument, HTML, email, and OCR of scans and images.
    FEDERIS_DOCUMENT_EXTRACTION_MODE: z.enum(["builtin", "tika"]).default("builtin"),
    FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT: optionalNonEmptyUrlString,
    // OCR of a multi-page scan takes tens of seconds.
    FEDERIS_DOCUMENT_EXTRACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    FEDERIS_ADMIN_DOCUMENT_SOURCES_PATH: z
      .string()
      .default(".federis/admin/document-sources.json"),
    FEDERIS_ADMIN_CUSTOM_DOCUMENT_TYPES_PATH: z
      .string()
      .default(".federis/admin/custom-document-types.json"),
    FEDERIS_ADMIN_INTEGRATIONS_PATH: z
      .string()
      .default(".federis/admin/integrations.json"),
    FEDERIS_ADMIN_AI_FACTORY_STACK_PATH: z
      .string()
      .default(".federis/admin/ai-factory-stack.json"),
    FEDERIS_ADMIN_BACKUP_TARGETS_PATH: z
      .string()
      .default(".federis/admin/backup-targets.json"),
    FEDERIS_ADMIN_DR_DRILLS_PATH: z
      .string()
      .default(".federis/admin/dr-drills.json"),
    FEDERIS_ADMIN_SLO_STATUS_PATH: z
      .string()
      .default(".federis/admin/slo-status.json"),
    FEDERIS_ADMIN_OPERATIONS_PATH: z
      .string()
      .default(".federis/admin/operations.json"),
    FEDERIS_ADMIN_API_KEY_CREDENTIALS_PATH: z
      .string()
      .default(".federis/admin/api-key-credentials.json"),
    FEDERIS_ADMIN_DATA_CONNECTORS_PATH: z
      .string()
      .default(".federis/admin/data-connectors.json"),
    FEDERIS_CONTROL_PLANE_STORE_MODE: z
      .enum(["file", "postgres"])
      .default("postgres"),
    FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: booleanFromEnv.default(false),
    FEDERIS_POSTGRES_URL: optionalNonEmptyString,
    FEDERIS_POSTGRES_URL_FILE: optionalNonEmptyString,
    // Elevated credential used ONLY to run schema migrations at startup
    // (CREATE TABLE, ALTER TABLE, role/policy setup). FEDERIS_POSTGRES_URL
    // is the restricted, non-superuser credential the app uses for all live
    // request-serving queries — RLS policies are inert against a superuser
    // connection, so these must be two different roles in production.
    // Falls back to FEDERIS_POSTGRES_URL when unset, so existing
    // deployments that haven't yet provisioned the restricted role keep
    // working exactly as before (same single credential for everything).
    FEDERIS_POSTGRES_ADMIN_URL: optionalNonEmptyString,
    FEDERIS_POSTGRES_ADMIN_URL_FILE: optionalNonEmptyString,
    FEDERIS_POSTGRES_SSL_MODE: z
      .enum(["disable", "require", "verify-full"])
      .default("disable"),
    FEDERIS_POSTGRES_POOL_SIZE: z.coerce.number().int().positive().default(10),
    // How long a request waits for a free connection before it fails with a
    // 503 (see postgres-pool.ts).
    FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS),
    FEDERIS_LLM_OBSERVABILITY_MODE: z
      .enum(["disabled", "otlp"])
      .default("disabled"),
    FEDERIS_LLM_OBSERVABILITY_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(750),
    FEDERIS_OBSERVABILITY_CORRELATION_MODE: z
      .enum(["disabled", "enabled"])
      .default("disabled"),
    FEDERIS_OBSERVABILITY_TRACE_UI_URL: optionalNonEmptyUrlString,
    FEDERIS_OBSERVABILITY_LOG_SEARCH_URL: optionalNonEmptyUrlString,
    FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX: z.string().default("federis-api-*"),
    FEDERIS_OBSERVABILITY_METRICS_UI_URL: optionalNonEmptyUrlString,
    FEDERIS_AUTH_MODE: z.enum(["disabled", "keycloak"]).default("disabled"),
    FEDERIS_SUPER_ADMIN_USERNAME: z.string().default("local_admin"),
    FEDERIS_SUPER_ADMIN_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_SUPER_ADMIN_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_ADMIN_USERNAME: z.string().default("admin"),
    FEDERIS_DEMO_ADMIN_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_ADMIN_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_DEVOPS_USERNAME: z.string().default("devops"),
    FEDERIS_DEMO_DEVOPS_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_DEVOPS_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_DEVELOPER_USERNAME: z.string().default("developer"),
    FEDERIS_DEMO_DEVELOPER_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_DEVELOPER_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_ANALYST_USERNAME: z.string().default("analyst"),
    FEDERIS_DEMO_ANALYST_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_ANALYST_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_COMPLIANCE_USERNAME: z.string().default("compliance"),
    FEDERIS_DEMO_COMPLIANCE_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_COMPLIANCE_PASSWORD_FILE: optionalNonEmptyString,
    // Step 6 added these as real backend roles with real gates (RMCB
    // oversight approval, board governance writes, artifact approval),
    // but there was previously no demo login for either — see the
    // matching comment on ConsoleRole in access-control.ts.
    FEDERIS_DEMO_MODEL_VALIDATOR_USERNAME: z.string().default("model-validator"),
    FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_DEMO_RMCB_ADMIN_USERNAME: z.string().default("rmcb-admin"),
    FEDERIS_DEMO_RMCB_ADMIN_PASSWORD: z.string().default("local_dev_only"),
    FEDERIS_DEMO_RMCB_ADMIN_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_KEYCLOAK_JWKS_URL: z
      .string()
      .url()
      .default(
        "http://localhost:8080/realms/federis/protocol/openid-connect/certs"
      ),
    FEDERIS_KEYCLOAK_ISSUER: optionalNonEmptyUrlString,
    FEDERIS_KEYCLOAK_AUDIENCE: optionalNonEmptyString,
    FEDERIS_KEYCLOAK_ADMIN_URL: optionalNonEmptyUrlString,
    FEDERIS_KEYCLOAK_ADMIN_USERNAME: z.string().default("admin"),
    FEDERIS_KEYCLOAK_ADMIN_PASSWORD: optionalNonEmptyString,
    FEDERIS_KEYCLOAK_ADMIN_PASSWORD_FILE: optionalNonEmptyString,
    FEDERIS_KEYCLOAK_REALM: z.string().default("federis"),
    FEDERIS_AUTH_TIMEOUT_MS: z.coerce.number().int().positive().default(750),
    FEDERIS_USER_ENRICHMENT_MODE: z
      .enum(["disabled", "http", "mock"])
      .default("disabled"),
    FEDERIS_USER_ENRICHMENT_ENDPOINT: optionalNonEmptyUrlString,
    FEDERIS_USER_ENRICHMENT_API_KEY: optionalNonEmptyString,
    FEDERIS_USER_ENRICHMENT_API_KEY_FILE: optionalNonEmptyString,
    FEDERIS_USER_ENRICHMENT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(500),
    FEDERIS_EGRESS_POLICY_MODE: z
      .enum(["permissive", "allowlist", "denylist"])
      .optional(),
    // JSON array of custom rules: [{"pattern":"example.com","action":"ALLOW","reason":"approved","addedBy":"admin"}]
    FEDERIS_EGRESS_CUSTOM_RULES: z.string().optional(),
    // DPDP Act 2023 consent signing secret (HMAC-SHA256 key for consent tokens)
    FEDERIS_CONSENT_SIGNING_SECRET: optionalNonEmptyString,
    // FlexCube connector (corporate banking)
    FEDERIS_FLEXCUBE_BASE_URL: optionalNonEmptyUrlString,
    FEDERIS_FLEXCUBE_AUTH_TOKEN: optionalNonEmptyString,
    FEDERIS_FLEXCUBE_AUTH_TOKEN_FILE: optionalNonEmptyString,
    FEDERIS_FLEXCUBE_BRANCH_CODE: z.string().default("000"),
    FEDERIS_FLEXCUBE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10_000),
    // FINware connector (retail banking)
    FEDERIS_FINWARE_BASE_URL: optionalNonEmptyUrlString,
    FEDERIS_FINWARE_AUTH_TOKEN: optionalNonEmptyString,
    FEDERIS_FINWARE_AUTH_TOKEN_FILE: optionalNonEmptyString,
    FEDERIS_FINWARE_INSTANCE_ID: optionalNonEmptyString,
    FEDERIS_FINWARE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10_000),
    FEDERIS_GOVERNED_ACTION_HTTP_MODE: z
      .enum(["disabled", "enabled"])
      .default("disabled"),
    FEDERIS_GOVERNED_ACTION_HTTP_BASE_URL: optionalNonEmptyUrlString,
    FEDERIS_GOVERNED_ACTION_HTTP_ALLOWED_ACTION_IDS: z.string().default(""),
    FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY: optionalNonEmptyString,
    FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY_FILE: optionalNonEmptyString,
    FEDERIS_GOVERNED_ACTION_HTTP_KEY_ID: z
      .string()
      .default("federis-action-key"),
    FEDERIS_GOVERNED_ACTION_HTTP_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(10_000)
  })
  .superRefine((config, context) => {
    // Outside local-demo the organisation tenant must be chosen explicitly;
    // guessing one would file principals' and catalog models' governance
    // records under the wrong tenant.
    if (config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" && !config.FEDERIS_ORGANIZATION_TENANT_ID) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "FEDERIS_ORGANIZATION_TENANT_ID is required outside local-demo.",
        path: ["FEDERIS_ORGANIZATION_TENANT_ID"]
      });
    }
    if (config.FEDERIS_ASSESSMENT_RETRY_BACKOFF_BASE_MS > config.FEDERIS_ASSESSMENT_RETRY_BACKOFF_MAX_MS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "FEDERIS_ASSESSMENT_RETRY_BACKOFF_BASE_MS must not exceed FEDERIS_ASSESSMENT_RETRY_BACKOFF_MAX_MS.",
        path: ["FEDERIS_ASSESSMENT_RETRY_BACKOFF_BASE_MS"]
      });
    }
    if (config.FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS > config.FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_MAX_SECONDS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS must not exceed FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_MAX_SECONDS.",
        path: ["FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS"]
      });
    }
    // A webhook without a target or signing secret would fail every
    // delivery at runtime; refuse to start instead. The payload is
    // governance data, so only HTTPS is accepted.
    if (config.FEDERIS_GOVERNANCE_NOTIFY_PROVIDER === "webhook") {
      if (!config.FEDERIS_GOVERNANCE_WEBHOOK_URL?.startsWith("https://")) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "FEDERIS_GOVERNANCE_NOTIFY_PROVIDER=webhook requires an https:// FEDERIS_GOVERNANCE_WEBHOOK_URL.",
          path: ["FEDERIS_GOVERNANCE_WEBHOOK_URL"]
        });
      }
      if (!config.FEDERIS_GOVERNANCE_WEBHOOK_SECRET) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "FEDERIS_GOVERNANCE_NOTIFY_PROVIDER=webhook requires FEDERIS_GOVERNANCE_WEBHOOK_SECRET.",
          path: ["FEDERIS_GOVERNANCE_WEBHOOK_SECRET"]
        });
      }
    }
    const gpuSiteKeys = [
      "FEDERIS_GPU_SITE_NAME",
      "FEDERIS_GPU_SITE_KUBERNETES_URL",
      "FEDERIS_GPU_SITE_TOKEN_FILE",
      "FEDERIS_GPU_SITE_CA_FILE",
      "FEDERIS_GPU_SITE_MODELS_URL"
    ] as const;
    const gpuSiteSet = gpuSiteKeys.filter((key) => config[key] !== undefined);
    if (gpuSiteSet.length > 0 && gpuSiteSet.length < gpuSiteKeys.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `A GPU site needs all of ${gpuSiteKeys.join(", ")} (missing: ${gpuSiteKeys.filter((key) => config[key] === undefined).join(", ")}).`,
        path: [gpuSiteKeys.find((key) => config[key] === undefined)!]
      });
    }
    if (gpuSiteSet.length > 0 && config.FEDERIS_MODEL_DEPLOYMENT_MODE !== "kubernetes") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A GPU site requires FEDERIS_MODEL_DEPLOYMENT_MODE=kubernetes.",
        path: ["FEDERIS_MODEL_DEPLOYMENT_MODE"]
      });
    }
    const privateHostSuffixes = parsePrivateHostSuffixes(
      config.FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES
    );
    const requiresPrivateEndpoints =
      config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped" ||
      config.FEDERIS_DEPLOYMENT_PROFILE === "on-prem";
    const requiresDurableAudit =
      config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo";
    const productionProfile =
      config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo";

    if (config.FEDERIS_GOVERNED_ACTION_HTTP_MODE === "enabled") {
      if (
        !config.FEDERIS_GOVERNED_ACTION_HTTP_BASE_URL ||
        !config.FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY ||
        !config.FEDERIS_GOVERNED_ACTION_HTTP_ALLOWED_ACTION_IDS.trim()
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["FEDERIS_GOVERNED_ACTION_HTTP_MODE"],
          message:
            "The governed-action HTTP adapter requires a base URL, signing key, and explicit action-ID allow-list."
        });
      }
      if (
        requiresPrivateEndpoints &&
        config.FEDERIS_GOVERNED_ACTION_HTTP_BASE_URL &&
        !isPrivateNetworkUrl(
          config.FEDERIS_GOVERNED_ACTION_HTTP_BASE_URL,
          privateHostSuffixes
        )
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["FEDERIS_GOVERNED_ACTION_HTTP_BASE_URL"],
          message:
            "Sovereign deployments require the governed-action adapter to use a private-network endpoint."
        });
      }
    }

    if (
      productionProfile &&
      config.FEDERIS_INFERENCE_FABRIC_MODE === "in_process"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_INFERENCE_FABRIC_MODE"],
        message:
          "Local DC GPU enforcement: mock inference adapters are not permitted in sovereign deployment profiles. Set FEDERIS_INFERENCE_FABRIC_MODE=vllm|triton|gateway."
      });
    }

    if (
      productionProfile &&
      config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "memory"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_RETRIEVAL_PROVIDER_MODE"],
        message:
          "Production deployment profiles cannot use in-process retrieval state. Configure an external OpenSearch, Solr, Milvus, hybrid, or Iceberg provider."
      });
    }

    if (productionProfile && config.FEDERIS_BOOTSTRAP_DATA_MODE === "demo") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_BOOTSTRAP_DATA_MODE"],
        message:
          "Production deployment profiles cannot bootstrap demo data. Use FEDERIS_BOOTSTRAP_DATA_MODE=external and provision tenant data through the control plane."
      });
    }

    if (
      config.FEDERIS_INFERENCE_FABRIC_MODE === "gateway" &&
      !config.FEDERIS_INFERENCE_GATEWAY_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Inference gateway mode requires FEDERIS_INFERENCE_GATEWAY_URL."
      });
    }

    if (config.FEDERIS_INFERENCE_GATEWAY_REGIONS) {
      try {
        const parsed: unknown = JSON.parse(
          config.FEDERIS_INFERENCE_GATEWAY_REGIONS
        );
        if (!Array.isArray(parsed)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["FEDERIS_INFERENCE_GATEWAY_REGIONS"],
            message:
              "FEDERIS_INFERENCE_GATEWAY_REGIONS must be a JSON array of { region, url, priority } objects."
          });
        } else {
          for (const entry of parsed) {
            if (
              typeof entry !== "object" ||
              entry === null ||
              typeof (entry as Record<string, unknown>).region !== "string" ||
              typeof (entry as Record<string, unknown>).url !== "string" ||
              typeof (entry as Record<string, unknown>).priority !== "number"
            ) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["FEDERIS_INFERENCE_GATEWAY_REGIONS"],
                message:
                  "Each entry in FEDERIS_INFERENCE_GATEWAY_REGIONS must have string region, string url, and number priority."
              });
              break;
            }
          }
        }
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["FEDERIS_INFERENCE_GATEWAY_REGIONS"],
          message: "FEDERIS_INFERENCE_GATEWAY_REGIONS must be valid JSON."
        });
      }
    }

    if (
      config.FEDERIS_EXTERNAL_LLM_MODE === "openai_compatible" &&
      !config.FEDERIS_EXTERNAL_LLM_BASE_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_EXTERNAL_LLM_BASE_URL"],
        message:
          "External OpenAI-compatible LLM mode requires FEDERIS_EXTERNAL_LLM_BASE_URL."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_EXTERNAL_LLM_MODE === "openai_compatible" &&
      config.FEDERIS_EXTERNAL_LLM_BASE_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_EXTERNAL_LLM_BASE_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_EXTERNAL_LLM_BASE_URL"],
        message:
          "Air-gapped and on-prem deployment profiles require FEDERIS_EXTERNAL_LLM_BASE_URL to use a private-network endpoint. External LLM providers (api.openai.com, etc.) are blocked."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_EXTERNAL_LLM_MODE !== "disabled" &&
      config.FEDERIS_EXTERNAL_LLM_MODE !== "openai_compatible"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_EXTERNAL_LLM_MODE"],
        message:
          "Air-gapped and on-prem profiles only allow FEDERIS_EXTERNAL_LLM_MODE=disabled or openai_compatible with a private endpoint."
      });
    }

    if (
      (config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "opensearch" ||
        config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "hybrid") &&
      !config.FEDERIS_OPENSEARCH_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "OpenSearch retrieval mode requires FEDERIS_OPENSEARCH_URL."
      });
    }

    if (
      config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "solr" &&
      !config.FEDERIS_SOLR_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Solr retrieval mode requires FEDERIS_SOLR_URL."
      });
    }

    if (
      config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "hybrid" &&
      !config.FEDERIS_QDRANT_URL &&
      !config.FEDERIS_MILVUS_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Hybrid retrieval mode requires FEDERIS_QDRANT_URL or FEDERIS_MILVUS_URL."
      });
    }

    if (
      config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "milvus" &&
      !config.FEDERIS_MILVUS_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Milvus retrieval mode requires FEDERIS_MILVUS_URL."
      });
    }

    if (
      config.FEDERIS_EMBEDDING_PROVIDER_MODE === "http" &&
      !config.FEDERIS_EMBEDDING_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HTTP embedding provider mode requires FEDERIS_EMBEDDING_ENDPOINT."
      });
    }

    if (
      (config.FEDERIS_GUARDRAILS_PROVIDER_MODE === "http" ||
        config.FEDERIS_GUARDRAILS_PROVIDER_MODE === "nemo") &&
      !config.FEDERIS_GUARDRAILS_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HTTP guardrails provider mode requires FEDERIS_GUARDRAILS_ENDPOINT. NeMo guardrails mode also requires FEDERIS_GUARDRAILS_ENDPOINT."
      });
    }

    if (
      config.FEDERIS_TOKENIZATION_VAULT_MODE === "file" &&
      !config.FEDERIS_ALLOW_FILE_TOKENIZATION_VAULT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "File tokenization vault mode is disabled for runtime state. Use FEDERIS_TOKENIZATION_VAULT_MODE=http, or set FEDERIS_ALLOW_FILE_TOKENIZATION_VAULT=true only for isolated tests or demos."
      });
    }

    if (
      config.FEDERIS_TOKENIZATION_VAULT_MODE === "file" &&
      !config.FEDERIS_TOKENIZATION_KEY
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "File tokenization vault mode requires FEDERIS_TOKENIZATION_KEY or FEDERIS_TOKENIZATION_KEY_FILE."
      });
    }

    if (
      config.FEDERIS_TOKENIZATION_VAULT_MODE === "http" &&
      !config.FEDERIS_TOKENIZATION_VAULT_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HTTP tokenization vault mode requires FEDERIS_TOKENIZATION_VAULT_ENDPOINT."
      });
    }

    if (config.FEDERIS_DOCUMENT_EXTRACTION_MODE === "tika" && !config.FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "FEDERIS_DOCUMENT_EXTRACTION_MODE=tika requires FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT."
      });
    }

    if (
      config.FEDERIS_INGESTION_CONTENT_PROVIDER_MODE === "http" &&
      !config.FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HTTP ingestion content provider mode requires FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT."
      });
    }

    if (
      config.FEDERIS_HALLUCINATION_SHIELD_MODE === "http" &&
      !config.FEDERIS_HALLUCINATION_SHIELD_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HTTP hallucination shield mode requires FEDERIS_HALLUCINATION_SHIELD_ENDPOINT."
      });
    }

    if (
      config.FEDERIS_HALLUCINATION_SHIELD_MODE === "disabled" &&
      config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_HALLUCINATION_SHIELD_MODE"],
        message:
          "FEDERIS_HALLUCINATION_SHIELD_MODE=disabled is a diagnostic bypass only permitted under FEDERIS_DEPLOYMENT_PROFILE=local-demo — it must never silently switch off grounding verification in a real deployment."
      });
    }

    if (
      productionProfile &&
      (config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "hybrid" ||
        config.FEDERIS_RETRIEVAL_PROVIDER_MODE === "milvus") &&
      config.FEDERIS_EMBEDDING_PROVIDER_MODE !== "http"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production vector retrieval requires FEDERIS_EMBEDDING_PROVIDER_MODE=http."
      });
    }

    if (
      config.FEDERIS_MODEL_GOVERNANCE_MODE === "mlflow" &&
      !config.FEDERIS_MLFLOW_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "MLflow model governance mode requires FEDERIS_MLFLOW_URL."
      });
    }

    if (
      config.FEDERIS_CONTROL_PLANE_STORE_MODE === "file" &&
      !config.FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "File-backed control-plane store is disabled for runtime state. Use FEDERIS_CONTROL_PLANE_STORE_MODE=postgres, or set FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE=true only for isolated tests or demos."
      });
    }

    if (
      config.FEDERIS_CONTROL_PLANE_STORE_MODE === "postgres" &&
      !config.FEDERIS_POSTGRES_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Postgres control-plane store requires FEDERIS_POSTGRES_URL or FEDERIS_POSTGRES_URL_FILE."
      });
    }

    if (
      config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp" &&
      !config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "OTLP observability mode requires FEDERIS_LLM_OBSERVABILITY_ENDPOINT."
      });
    }

    if (
      config.FEDERIS_OBSERVABILITY_CORRELATION_MODE === "enabled" &&
      !config.FEDERIS_OBSERVABILITY_TRACE_UI_URL &&
      !config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL &&
      !config.FEDERIS_OBSERVABILITY_METRICS_UI_URL
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Observability correlation mode requires at least one trace, log, or metrics URL."
      });
    }

    if (
      config.FEDERIS_AUTH_MODE === "keycloak" &&
      (!config.FEDERIS_KEYCLOAK_ISSUER || !config.FEDERIS_KEYCLOAK_AUDIENCE)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Keycloak mode requires FEDERIS_KEYCLOAK_ISSUER and FEDERIS_KEYCLOAK_AUDIENCE."
      });
    }

    if (
      productionProfile &&
      config.FEDERIS_INFERENCE_FABRIC_MODE === "gateway" &&
      (config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE !== "mounted" ||
        !config.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production gateway fabric requires a mounted FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN."
      });
    }

    if (
      productionProfile &&
      config.FEDERIS_FALLBACK_REQUIRES_APPROVAL === false
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_FALLBACK_REQUIRES_APPROVAL=true to prevent automatic fallback routing."
      });
    }

    if (productionProfile && config.FEDERIS_AUTH_MODE !== "keycloak") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_AUTH_MODE=keycloak."
      });
    }

    if (productionProfile && config.FEDERIS_ALLOWED_ORIGINS.trim() === "*") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require explicit FEDERIS_ALLOWED_ORIGINS."
      });
    }

    if (productionProfile && config.FEDERIS_ENABLE_FAILURE_INJECTION) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_ENABLE_FAILURE_INJECTION=false."
      });
    }

    if (
      productionProfile &&
      config.FEDERIS_BOOTSTRAP_DATA_MODE !== "external"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_BOOTSTRAP_DATA_MODE"],
        message:
          "Sovereign production deployment profiles require FEDERIS_BOOTSTRAP_DATA_MODE=external. Synthetic bootstrap users and documents are local-demo only."
      });
    }

    if (productionProfile && config.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_ALLOW_LOCAL_AUTH_BYPASS=false."
      });
    }

    if (
      config.FEDERIS_WORKLOAD_IDENTITY_MODE === "spiffe" &&
      (!config.FEDERIS_WORKLOAD_SPIFFE_ID ||
        !config.FEDERIS_WORKLOAD_TRUST_DOMAIN ||
        !isValidSpiffeId(
          config.FEDERIS_WORKLOAD_SPIFFE_ID,
          config.FEDERIS_WORKLOAD_TRUST_DOMAIN
        ))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "SPIFFE workload identity requires a valid FEDERIS_WORKLOAD_SPIFFE_ID within FEDERIS_WORKLOAD_TRUST_DOMAIN."
      });
    }

    if (
      config.FEDERIS_WORKLOAD_IDENTITY_MODE === "spiffe" &&
      config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE === "workload-api" &&
      !config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "SPIRE Workload API identity source requires FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH."
      });
    }

    if (
      config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
      config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE === "absent"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Strict service mTLS requires a mounted certificate bundle source."
      });
    }

    if (
      config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
      config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE === "mounted" &&
      (!config.FEDERIS_SERVICE_MTLS_CERT ||
        !config.FEDERIS_SERVICE_MTLS_KEY ||
        !config.FEDERIS_SERVICE_MTLS_CA)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Mounted strict mTLS requires FEDERIS_SERVICE_MTLS_CERT_FILE, FEDERIS_SERVICE_MTLS_KEY_FILE, and FEDERIS_SERVICE_MTLS_CA_FILE."
      });
    }

    if (
      requiresPrivateEndpoints &&
      (!config.FEDERIS_MODEL_ALLOWED_REGIONS ||
        config.FEDERIS_MODEL_ALLOWED_REGIONS.trim() === "")
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_MODEL_ALLOWED_REGIONS"],
        message:
          "Air-gapped and on-prem deployment profiles require FEDERIS_MODEL_ALLOWED_REGIONS to be set (e.g. IN)."
      });
    }

    if (
      config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped" &&
      config.FEDERIS_LLM_OBSERVABILITY_MODE !== "disabled"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Air-gapped deployment requires FEDERIS_LLM_OBSERVABILITY_MODE=disabled."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_AUDIT_VAULT_MODE !== "filesystem"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_AUDIT_VAULT_MODE=filesystem."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_MODE !== "hmac-sha256"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_AUDIT_ANCHOR_SIGNING_MODE=hmac-sha256."
      });
    }

    if (
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_MODE === "hmac-sha256" &&
      !config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "HMAC audit anchor signing requires a direct or mounted signing key."
      });
    }

    // Block well-known demo/default keys from production deployments.
    // These keys are committed to the source repository and provide zero
    // tamper-evidence if used — anyone with source access can forge signatures.
    const DEMO_SIGNING_KEYS = new Set([
      "federis-demo-audit-anchor-key",
      "federis-audit-anchor-key",
      "demo-key",
      "changeme",
      ""
    ]);
    if (
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_MODE === "hmac-sha256" &&
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY &&
      config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
      DEMO_SIGNING_KEYS.has(config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "FEDERIS_AUDIT_ANCHOR_SIGNING_KEY is set to a known demo/default value. " +
          "Production deployments must use a secret generated outside the repository."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_AUDIT_ANCHOR_MIRROR_MODE !== "file"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_AUDIT_ANCHOR_MIRROR_MODE=file."
      });
    }

    if (
      config.FEDERIS_AUDIT_ANCHOR_MIRROR_MODE === "file" &&
      !config.FEDERIS_AUDIT_ANCHOR_MIRROR_PATH
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "File-based audit anchor mirroring requires FEDERIS_AUDIT_ANCHOR_MIRROR_PATH."
      });
    }

    if (
      config.FEDERIS_AUDIT_EXTERNAL_ARCHIVE_MODE === "s3_object_lock" &&
      (!config.FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT ||
        !config.FEDERIS_AUDIT_ARCHIVE_S3_BUCKET ||
        !config.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID ||
        !config.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "S3 object-lock audit archive requires endpoint, bucket, access key ID, and secret access key."
      });
    }

    if (
      config.FEDERIS_AUDIT_EXTERNAL_ARCHIVE_MODE === "s3_object_lock" &&
      (config.FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE === "disabled" ||
        !["vault-transit", "hmac-sha256", "pkcs11"].includes(
          config.FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE
        ))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "S3 object-lock audit archive requires FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE=vault-transit, hmac-sha256, or pkcs11."
      });
    }

    if (
      config.FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE === "vault-transit" &&
      (!config.FEDERIS_VAULT_TRANSIT_URL ||
        !config.FEDERIS_VAULT_TRANSIT_TOKEN ||
        !config.FEDERIS_VAULT_TRANSIT_KEY_NAME)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Vault Transit external audit signing requires URL, token, and transit key name."
      });
    }

    if (
      config.FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE === "pkcs11" &&
      (!config.FEDERIS_HSM_PKCS11_PIN || !config.FEDERIS_HSM_PKCS11_KEY_LABEL)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "PKCS#11 HSM external audit signing requires FEDERIS_HSM_PKCS11_PIN and FEDERIS_HSM_PKCS11_KEY_LABEL."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_INFERENCE_FABRIC_MODE === "gateway" &&
      config.FEDERIS_INFERENCE_GATEWAY_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_INFERENCE_GATEWAY_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_INFERENCE_GATEWAY_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_GUARDRAILS_PROVIDER_MODE === "http" &&
      config.FEDERIS_GUARDRAILS_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_GUARDRAILS_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_GUARDRAILS_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_HALLUCINATION_SHIELD_MODE === "http" &&
      config.FEDERIS_HALLUCINATION_SHIELD_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_HALLUCINATION_SHIELD_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_HALLUCINATION_SHIELD_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_TOKENIZATION_VAULT_MODE === "http" &&
      config.FEDERIS_TOKENIZATION_VAULT_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_TOKENIZATION_VAULT_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_TOKENIZATION_VAULT_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_TOXICITY_CLASSIFIER_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_TOXICITY_CLASSIFIER_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Sovereign deployment profiles require FEDERIS_TOXICITY_CLASSIFIER_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_DOCUMENT_EXTRACTION_MODE === "tika" &&
      config.FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT &&
      !isPrivateNetworkUrl(config.FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Sovereign deployment profiles require FEDERIS_DOCUMENT_EXTRACTION_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_INGESTION_CONTENT_PROVIDER_MODE === "http" &&
      config.FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_RESILIENCE_PROVIDER_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_RESILIENCE_PROVIDER_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_RESILIENCE_PROVIDER_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      !isPrivateNetworkUrl(config.FEDERIS_VLLM_RUNTIME_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_VLLM_RUNTIME_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      !isPrivateNetworkUrl(
        config.FEDERIS_TRITON_RUNTIME_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_TRITON_RUNTIME_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      !isPrivateNetworkUrl(
        config.FEDERIS_RAY_SERVE_RUNTIME_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_RAY_SERVE_RUNTIME_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_POLICY_ENGINE_MODE === "opa" &&
      !isPrivateNetworkUrl(config.FEDERIS_OPA_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_OPA_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_AUTH_MODE === "keycloak" &&
      !isPrivateNetworkUrl(
        config.FEDERIS_KEYCLOAK_JWKS_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_KEYCLOAK_JWKS_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_AUTH_MODE === "keycloak" &&
      config.FEDERIS_KEYCLOAK_ISSUER &&
      !isPrivateNetworkUrl(config.FEDERIS_KEYCLOAK_ISSUER, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_KEYCLOAK_ISSUER to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp" &&
      config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_LLM_OBSERVABILITY_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_OBSERVABILITY_TRACE_UI_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_OBSERVABILITY_TRACE_UI_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_OBSERVABILITY_TRACE_UI_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_OBSERVABILITY_LOG_SEARCH_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_OBSERVABILITY_METRICS_UI_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_OBSERVABILITY_METRICS_UI_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_OBSERVABILITY_METRICS_UI_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_OPENSEARCH_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_OPENSEARCH_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_OPENSEARCH_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_QDRANT_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_QDRANT_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_QDRANT_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_SOLR_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_SOLR_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_SOLR_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_MILVUS_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_MILVUS_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_MILVUS_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_EMBEDDING_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_EMBEDDING_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_EMBEDDING_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_MLFLOW_URL &&
      !isPrivateNetworkUrl(config.FEDERIS_MLFLOW_URL, privateHostSuffixes)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_MLFLOW_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_VAULT_TRANSIT_URL &&
      !isPrivateNetworkUrl(
        config.FEDERIS_VAULT_TRANSIT_URL,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_VAULT_TRANSIT_URL to use a private-network or local endpoint."
      });
    }

    if (
      requiresPrivateEndpoints &&
      config.FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT &&
      !isPrivateNetworkUrl(
        config.FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT,
        privateHostSuffixes
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign deployment profiles require FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT to use a private-network or local endpoint."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_SECRET_PROVIDER_MODE !== "mounted"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_SECRET_PROVIDER_MODE=mounted."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_WORKLOAD_IDENTITY_MODE !== "spiffe"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_WORKLOAD_IDENTITY_MODE=spiffe."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE === "config"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require workload identity from a mounted document or SPIRE Workload API, not inline config."
      });
    }

    if (requiresDurableAudit && config.FEDERIS_SERVICE_MTLS_MODE !== "strict") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_SERVICE_MTLS_MODE=strict."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE !== "identity-bound"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_MESH_AUTHORIZATION_POLICY_MODE=identity-bound."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_TOKENIZATION_VAULT_MODE !== "http"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require FEDERIS_TOKENIZATION_VAULT_MODE=http."
      });
    }

    if (
      requiresDurableAudit &&
      (config.FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE !== "mounted" ||
        !config.FEDERIS_TOKENIZATION_VAULT_API_KEY)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production tokenization requires a mounted FEDERIS_TOKENIZATION_VAULT_API_KEY."
      });
    }

    if (
      requiresDurableAudit &&
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE !== "mounted"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Sovereign production deployment profiles require mounted-file audit signing keys."
      });
    }
  });

export type ApiConfig = z.infer<typeof ConfigSchema>;

const buildResolvedConfigSource = (
  source: Record<string, unknown>,
  overrides?: Record<string, unknown>
): Record<string, unknown> => {
  const workloadIdentity = resolveWorkloadIdentityDocument(
    source.FEDERIS_WORKLOAD_SPIFFE_ID,
    source.FEDERIS_WORKLOAD_TRUST_DOMAIN,
    source.FEDERIS_WORKLOAD_IDENTITY_DOC_PATH,
    source.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH
  );

  return {
    ...source,
    ...overrides,
    FEDERIS_WORKLOAD_SPIFFE_ID:
      overrides?.FEDERIS_WORKLOAD_SPIFFE_ID ?? workloadIdentity.spiffeId,
    FEDERIS_WORKLOAD_TRUST_DOMAIN:
      overrides?.FEDERIS_WORKLOAD_TRUST_DOMAIN ?? workloadIdentity.trustDomain,
    FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE:
      overrides?.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE ??
      workloadIdentity.source,
    FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE:
      overrides?.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE,
        source.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY,
        source.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE
      ),
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE:
      overrides?.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE,
        source.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN,
        source.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE
      ),
    FEDERIS_EXTERNAL_LLM_API_KEY_SOURCE:
      overrides?.FEDERIS_EXTERNAL_LLM_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_EXTERNAL_LLM_API_KEY_SOURCE,
        source.FEDERIS_EXTERNAL_LLM_API_KEY,
        source.FEDERIS_EXTERNAL_LLM_API_KEY_FILE
      ),
    FEDERIS_OPENSEARCH_API_KEY_SOURCE:
      overrides?.FEDERIS_OPENSEARCH_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_OPENSEARCH_API_KEY_SOURCE,
        source.FEDERIS_OPENSEARCH_API_KEY,
        source.FEDERIS_OPENSEARCH_API_KEY_FILE
      ),
    FEDERIS_QDRANT_API_KEY_SOURCE:
      overrides?.FEDERIS_QDRANT_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_QDRANT_API_KEY_SOURCE,
        source.FEDERIS_QDRANT_API_KEY,
        source.FEDERIS_QDRANT_API_KEY_FILE
      ),
    FEDERIS_SOLR_API_KEY_SOURCE:
      overrides?.FEDERIS_SOLR_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_SOLR_API_KEY_SOURCE,
        source.FEDERIS_SOLR_API_KEY,
        source.FEDERIS_SOLR_API_KEY_FILE
      ),
    FEDERIS_MILVUS_API_KEY_SOURCE:
      overrides?.FEDERIS_MILVUS_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_MILVUS_API_KEY_SOURCE,
        source.FEDERIS_MILVUS_API_KEY,
        source.FEDERIS_MILVUS_API_KEY_FILE
      ),
    FEDERIS_EMBEDDING_API_KEY_SOURCE:
      overrides?.FEDERIS_EMBEDDING_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_EMBEDDING_API_KEY_SOURCE,
        source.FEDERIS_EMBEDDING_API_KEY,
        source.FEDERIS_EMBEDDING_API_KEY_FILE
      ),
    FEDERIS_GUARDRAILS_API_KEY_SOURCE:
      overrides?.FEDERIS_GUARDRAILS_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_GUARDRAILS_API_KEY_SOURCE,
        source.FEDERIS_GUARDRAILS_API_KEY,
        source.FEDERIS_GUARDRAILS_API_KEY_FILE
      ),
    FEDERIS_TOKENIZATION_KEY_SOURCE:
      overrides?.FEDERIS_TOKENIZATION_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_TOKENIZATION_KEY_SOURCE,
        source.FEDERIS_TOKENIZATION_KEY,
        source.FEDERIS_TOKENIZATION_KEY_FILE
      ),
    FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE:
      overrides?.FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE,
        source.FEDERIS_TOKENIZATION_VAULT_API_KEY,
        source.FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE
      ),
    FEDERIS_HALLUCINATION_SHIELD_API_KEY_SOURCE:
      overrides?.FEDERIS_HALLUCINATION_SHIELD_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_HALLUCINATION_SHIELD_API_KEY_SOURCE,
        source.FEDERIS_HALLUCINATION_SHIELD_API_KEY,
        source.FEDERIS_HALLUCINATION_SHIELD_API_KEY_FILE
      ),
    FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_SOURCE:
      overrides?.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_SOURCE,
        source.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY,
        source.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_FILE
      ),
    FEDERIS_MLFLOW_TRACKING_TOKEN_SOURCE:
      overrides?.FEDERIS_MLFLOW_TRACKING_TOKEN_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_MLFLOW_TRACKING_TOKEN_SOURCE,
        source.FEDERIS_MLFLOW_TRACKING_TOKEN,
        source.FEDERIS_MLFLOW_TRACKING_TOKEN_FILE
      ),
    FEDERIS_VAULT_TRANSIT_TOKEN_SOURCE:
      overrides?.FEDERIS_VAULT_TRANSIT_TOKEN_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_VAULT_TRANSIT_TOKEN_SOURCE,
        source.FEDERIS_VAULT_TRANSIT_TOKEN,
        source.FEDERIS_VAULT_TRANSIT_TOKEN_FILE
      ),
    FEDERIS_HSM_PKCS11_PIN_SOURCE:
      overrides?.FEDERIS_HSM_PKCS11_PIN_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_HSM_PKCS11_PIN_SOURCE,
        source.FEDERIS_HSM_PKCS11_PIN,
        source.FEDERIS_HSM_PKCS11_PIN_FILE
      ),
    FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_SOURCE:
      overrides?.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_SOURCE,
        source.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID,
        source.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_FILE
      ),
    FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_SOURCE:
      overrides?.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_SOURCE ??
      resolveSecretSource(
        source.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_SOURCE,
        source.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY,
        source.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_FILE
      )
  };
};

const buildMountedResolvedSource = (
  source: Record<string, unknown>
): Record<string, unknown> =>
  buildResolvedConfigSource(source, {
    FEDERIS_AUDIT_ANCHOR_SIGNING_KEY: resolveMountedSecretValue(
      source.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY,
      source.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE,
      "FEDERIS_AUDIT_ANCHOR_SIGNING_KEY"
    ),
    FEDERIS_SERVICE_MTLS_CERT: resolveMountedSecretValue(
      undefined,
      source.FEDERIS_SERVICE_MTLS_CERT_FILE,
      "FEDERIS_SERVICE_MTLS_CERT"
    ),
    FEDERIS_SERVICE_MTLS_KEY: resolveMountedSecretValue(
      undefined,
      source.FEDERIS_SERVICE_MTLS_KEY_FILE,
      "FEDERIS_SERVICE_MTLS_KEY"
    ),
    FEDERIS_SERVICE_MTLS_CA: resolveMountedSecretValue(
      undefined,
      source.FEDERIS_SERVICE_MTLS_CA_FILE,
      "FEDERIS_SERVICE_MTLS_CA"
    ),
    FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN,
      source.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE,
      "FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN"
    ),
    FEDERIS_EXTERNAL_LLM_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_EXTERNAL_LLM_API_KEY,
      source.FEDERIS_EXTERNAL_LLM_API_KEY_FILE,
      "FEDERIS_EXTERNAL_LLM_API_KEY"
    ),
    FEDERIS_POSTGRES_URL: resolveMountedSecretValue(
      source.FEDERIS_POSTGRES_URL,
      source.FEDERIS_POSTGRES_URL_FILE,
      "FEDERIS_POSTGRES_URL"
    ),
    FEDERIS_RATE_LIMIT_REDIS_URL: resolveMountedSecretValue(
      source.FEDERIS_RATE_LIMIT_REDIS_URL,
      source.FEDERIS_RATE_LIMIT_REDIS_URL_FILE,
      "FEDERIS_RATE_LIMIT_REDIS_URL"
    ),
    FEDERIS_NOTIFICATIONS_REDIS_URL: resolveMountedSecretValue(
      source.FEDERIS_NOTIFICATIONS_REDIS_URL,
      source.FEDERIS_NOTIFICATIONS_REDIS_URL_FILE,
      "FEDERIS_NOTIFICATIONS_REDIS_URL"
    ),
    FEDERIS_SEMANTIC_CACHE_REDIS_URL: resolveMountedSecretValue(
      source.FEDERIS_SEMANTIC_CACHE_REDIS_URL,
      source.FEDERIS_SEMANTIC_CACHE_REDIS_URL_FILE,
      "FEDERIS_SEMANTIC_CACHE_REDIS_URL"
    ),
    FEDERIS_POSTGRES_ADMIN_URL: resolveMountedSecretValue(
      source.FEDERIS_POSTGRES_ADMIN_URL,
      source.FEDERIS_POSTGRES_ADMIN_URL_FILE,
      "FEDERIS_POSTGRES_ADMIN_URL"
    ),
    FEDERIS_OPENSEARCH_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_OPENSEARCH_API_KEY,
      source.FEDERIS_OPENSEARCH_API_KEY_FILE,
      "FEDERIS_OPENSEARCH_API_KEY"
    ),
    FEDERIS_ICEBERG_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_ICEBERG_API_KEY,
      source.FEDERIS_ICEBERG_API_KEY_FILE,
      "FEDERIS_ICEBERG_API_KEY"
    ),
    FEDERIS_QDRANT_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_QDRANT_API_KEY,
      source.FEDERIS_QDRANT_API_KEY_FILE,
      "FEDERIS_QDRANT_API_KEY"
    ),
    FEDERIS_SOLR_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_SOLR_API_KEY,
      source.FEDERIS_SOLR_API_KEY_FILE,
      "FEDERIS_SOLR_API_KEY"
    ),
    FEDERIS_MILVUS_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_MILVUS_API_KEY,
      source.FEDERIS_MILVUS_API_KEY_FILE,
      "FEDERIS_MILVUS_API_KEY"
    ),
    FEDERIS_EMBEDDING_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_EMBEDDING_API_KEY,
      source.FEDERIS_EMBEDDING_API_KEY_FILE,
      "FEDERIS_EMBEDDING_API_KEY"
    ),
    FEDERIS_GUARDRAILS_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_GUARDRAILS_API_KEY,
      source.FEDERIS_GUARDRAILS_API_KEY_FILE,
      "FEDERIS_GUARDRAILS_API_KEY"
    ),
    FEDERIS_TOKENIZATION_KEY: resolveMountedSecretValue(
      source.FEDERIS_TOKENIZATION_KEY,
      source.FEDERIS_TOKENIZATION_KEY_FILE,
      "FEDERIS_TOKENIZATION_KEY"
    ),
    FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY: resolveMountedSecretValue(
      source.FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY,
      source.FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY_FILE,
      "FEDERIS_DATASET_STORAGE_CREDENTIAL_KEY"
    ),
    FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY: resolveMountedSecretValue(
      source.FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY,
      source.FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY_FILE,
      "FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY"
    ),
    FEDERIS_TOKENIZATION_VAULT_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_TOKENIZATION_VAULT_API_KEY,
      source.FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE,
      "FEDERIS_TOKENIZATION_VAULT_API_KEY"
    ),
    FEDERIS_HALLUCINATION_SHIELD_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_HALLUCINATION_SHIELD_API_KEY,
      source.FEDERIS_HALLUCINATION_SHIELD_API_KEY_FILE,
      "FEDERIS_HALLUCINATION_SHIELD_API_KEY"
    ),
    FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY,
      source.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_FILE,
      "FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY"
    ),
    FEDERIS_MLFLOW_TRACKING_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_MLFLOW_TRACKING_TOKEN,
      source.FEDERIS_MLFLOW_TRACKING_TOKEN_FILE,
      "FEDERIS_MLFLOW_TRACKING_TOKEN"
    ),
    FEDERIS_VAULT_TRANSIT_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_VAULT_TRANSIT_TOKEN,
      source.FEDERIS_VAULT_TRANSIT_TOKEN_FILE,
      "FEDERIS_VAULT_TRANSIT_TOKEN"
    ),
    FEDERIS_HSM_PKCS11_PIN: resolveMountedSecretValue(
      source.FEDERIS_HSM_PKCS11_PIN,
      source.FEDERIS_HSM_PKCS11_PIN_FILE,
      "FEDERIS_HSM_PKCS11_PIN"
    ),
    FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID: resolveMountedSecretValue(
      source.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID,
      source.FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID_FILE,
      "FEDERIS_AUDIT_ARCHIVE_S3_ACCESS_KEY_ID"
    ),
    FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY: resolveMountedSecretValue(
      source.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY,
      source.FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY_FILE,
      "FEDERIS_AUDIT_ARCHIVE_S3_SECRET_ACCESS_KEY"
    ),
    FEDERIS_SUPER_ADMIN_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_SUPER_ADMIN_PASSWORD,
      source.FEDERIS_SUPER_ADMIN_PASSWORD_FILE,
      "FEDERIS_SUPER_ADMIN_PASSWORD"
    ),
    FEDERIS_DEMO_ADMIN_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_ADMIN_PASSWORD,
      source.FEDERIS_DEMO_ADMIN_PASSWORD_FILE,
      "FEDERIS_DEMO_ADMIN_PASSWORD"
    ),
    FEDERIS_DEMO_DEVOPS_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_DEVOPS_PASSWORD,
      source.FEDERIS_DEMO_DEVOPS_PASSWORD_FILE,
      "FEDERIS_DEMO_DEVOPS_PASSWORD"
    ),
    FEDERIS_DEMO_DEVELOPER_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_DEVELOPER_PASSWORD,
      source.FEDERIS_DEMO_DEVELOPER_PASSWORD_FILE,
      "FEDERIS_DEMO_DEVELOPER_PASSWORD"
    ),
    FEDERIS_DEMO_ANALYST_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_ANALYST_PASSWORD,
      source.FEDERIS_DEMO_ANALYST_PASSWORD_FILE,
      "FEDERIS_DEMO_ANALYST_PASSWORD"
    ),
    FEDERIS_DEMO_COMPLIANCE_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_COMPLIANCE_PASSWORD,
      source.FEDERIS_DEMO_COMPLIANCE_PASSWORD_FILE,
      "FEDERIS_DEMO_COMPLIANCE_PASSWORD"
    ),
    FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD,
      source.FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD_FILE,
      "FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD"
    ),
    FEDERIS_DEMO_RMCB_ADMIN_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_DEMO_RMCB_ADMIN_PASSWORD,
      source.FEDERIS_DEMO_RMCB_ADMIN_PASSWORD_FILE,
      "FEDERIS_DEMO_RMCB_ADMIN_PASSWORD"
    ),
    FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY: resolveMountedSecretValue(
      source.FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY,
      source.FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY_FILE,
      "FEDERIS_HARDWARE_GEO_LOCK_SIGNING_KEY"
    ),
    FEDERIS_HARDWARE_GEO_LOCK_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_HARDWARE_GEO_LOCK_TOKEN,
      source.FEDERIS_HARDWARE_GEO_LOCK_TOKEN_PATH,
      "FEDERIS_HARDWARE_GEO_LOCK_TOKEN"
    ),
    FEDERIS_KEYCLOAK_ADMIN_PASSWORD: resolveMountedSecretValue(
      source.FEDERIS_KEYCLOAK_ADMIN_PASSWORD,
      source.FEDERIS_KEYCLOAK_ADMIN_PASSWORD_FILE,
      "FEDERIS_KEYCLOAK_ADMIN_PASSWORD"
    ),
    FEDERIS_USER_ENRICHMENT_API_KEY: resolveMountedSecretValue(
      source.FEDERIS_USER_ENRICHMENT_API_KEY,
      source.FEDERIS_USER_ENRICHMENT_API_KEY_FILE,
      "FEDERIS_USER_ENRICHMENT_API_KEY"
    ),
    FEDERIS_FLEXCUBE_AUTH_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_FLEXCUBE_AUTH_TOKEN,
      source.FEDERIS_FLEXCUBE_AUTH_TOKEN_FILE,
      "FEDERIS_FLEXCUBE_AUTH_TOKEN"
    ),
    FEDERIS_FINWARE_AUTH_TOKEN: resolveMountedSecretValue(
      source.FEDERIS_FINWARE_AUTH_TOKEN,
      source.FEDERIS_FINWARE_AUTH_TOKEN_FILE,
      "FEDERIS_FINWARE_AUTH_TOKEN"
    ),
    FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY: resolveMountedSecretValue(
      source.FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY,
      source.FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY_FILE,
      "FEDERIS_GOVERNED_ACTION_HTTP_SIGNING_KEY"
    )
  });

export const parseApiConfig = (source: Record<string, unknown>): ApiConfig => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && value.trim() === "") {
      continue;
    }
    cleaned[key] = value;
  }
  if (
    cleaned.FEDERIS_ENABLE_FAILURE_INJECTION === undefined &&
    cleaned.FEDERIS_ENABLE_DEMO_FAILURES !== undefined
  ) {
    cleaned.FEDERIS_ENABLE_FAILURE_INJECTION =
      cleaned.FEDERIS_ENABLE_DEMO_FAILURES;
  }
  return ConfigSchema.parse(applyProfileDefaults(buildMountedResolvedSource(cleaned)));
};

/**
 * Defaults that depend on the deployment profile; an explicit value always
 * wins. A production profile (air-gapped, on-prem, private-cloud) enforces
 * the RBI policy unless the deployment says otherwise.
 */
const applyProfileDefaults = (source: Record<string, unknown>): Record<string, unknown> => {
  const production = (source.FEDERIS_DEPLOYMENT_PROFILE ?? "local-demo") !== "local-demo";
  return {
    ...source,
    FEDERIS_OPA_RBI_ENFORCEMENT: source.FEDERIS_OPA_RBI_ENFORCEMENT ?? (production ? "enforce" : "advisory")
  };
};

export const loadApiConfigAsync = async (
  source: NodeJS.ProcessEnv = process.env
): Promise<ApiConfig> => parseApiConfig(source);

export const loadApiConfig = (
  source: NodeJS.ProcessEnv = process.env
): ApiConfig => parseApiConfig(source);
