import type { ApiConfig } from "./config.js";
import type { ServiceHealthChecker } from "./service-health.js";

// Live checks of the endpoints this deployment is configured with, for the
// Settings page. Addresses come only from the API's own configuration, never
// from the caller.

export const CONFIG_TARGETS = ["identity", "telemetry", "policy", "inference", "retrieval"] as const;
export type ConfigTarget = (typeof CONFIG_TARGETS)[number];

export type EndpointCheck = {
  name: string;
  status: "PASS" | "FAIL" | "SKIPPED";
  message: string;
  durationMs: number;
};

export type ConfigConnectivityConfig = Pick<
  ApiConfig,
  | "FEDERIS_KEYCLOAK_ISSUER"
  | "FEDERIS_KEYCLOAK_JWKS_URL"
  | "FEDERIS_LLM_OBSERVABILITY_MODE"
  | "FEDERIS_LLM_OBSERVABILITY_ENDPOINT"
  | "FEDERIS_MLFLOW_URL"
  | "FEDERIS_OPA_URL"
  | "FEDERIS_OPA_POLICY_PATH"
  | "FEDERIS_GUARDRAILS_PROVIDER_MODE"
  | "FEDERIS_GUARDRAILS_ENDPOINT"
  | "FEDERIS_VLLM_RUNTIME_URL"
  | "FEDERIS_TRITON_RUNTIME_URL"
  | "FEDERIS_OPENSEARCH_URL"
  | "FEDERIS_QDRANT_URL"
>;

type Fetcher = typeof fetch;
type Options = {
  config: ConfigConnectivityConfig;
  fetcher?: Fetcher;
  serviceHealth?: Pick<ServiceHealthChecker, "has" | "check">;
  timeoutMs?: number;
};

const skipped = (name: string, message: string): EndpointCheck => ({ name, status: "SKIPPED", message, durationMs: 0 });

const originOf = (base: string, path: string): string => new URL(path, base).toString();

const timed = async (name: string, run: () => Promise<string>): Promise<EndpointCheck> => {
  const startedAt = Date.now();
  try {
    const message = await run();
    return { name, status: "PASS", message, durationMs: Date.now() - startedAt };
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
    const reason = error instanceof Error ? (typeof cause === "string" ? `${error.message} (${cause})` : error.message) : String(error);
    return { name, status: "FAIL", message: /timeout|aborted/i.test(reason) ? "Did not answer in time." : reason, durationMs: Date.now() - startedAt };
  }
};

/** A GET that must answer 2xx; returns the parsed JSON body when there is one. */
const getOk = async (fetcher: Fetcher, url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> => {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Answered HTTP ${response.status}.`);
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body };
};

/** Any HTTP answer below 500 shows the service is listening (an OTLP collector answers 405 to a GET). */
const reachable = async (fetcher: Fetcher, url: string, timeoutMs: number): Promise<string> => {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (response.status >= 500) throw new Error(`Answered HTTP ${response.status}.`);
  return `Reachable (HTTP ${response.status}).`;
};

export const checkConfigTarget = async (target: ConfigTarget, options: Options): Promise<EndpointCheck[]> => {
  const { config, serviceHealth } = options;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const health = (name: string, base: string | undefined, path: string, label: string) =>
    base
      ? timed(name, async () => {
          await getOk(fetcher, originOf(base, path), timeoutMs);
          return `${label} answered healthy.`;
        })
      : Promise.resolve(skipped(name, "Not configured for this deployment."));

  switch (target) {
    case "identity":
      return Promise.all([
        config.FEDERIS_KEYCLOAK_ISSUER
          ? timed("Issuer discovery", async () => {
              const { body } = await getOk(fetcher, `${config.FEDERIS_KEYCLOAK_ISSUER!.replace(/\/$/u, "")}/.well-known/openid-configuration`, timeoutMs);
              const issuer = (body as { issuer?: unknown } | undefined)?.issuer;
              if (typeof issuer !== "string") throw new Error("The discovery document has no issuer.");
              return `Discovery document served for ${issuer}.`;
            })
          : skipped("Issuer discovery", "No issuer is configured."),
        config.FEDERIS_KEYCLOAK_JWKS_URL
          ? timed("Signing keys (JWKS)", async () => {
              const { body } = await getOk(fetcher, config.FEDERIS_KEYCLOAK_JWKS_URL!, timeoutMs);
              const keys = (body as { keys?: unknown } | undefined)?.keys;
              if (!Array.isArray(keys) || keys.length === 0) throw new Error("The key set has no signing keys.");
              return `${keys.length} signing key${keys.length === 1 ? "" : "s"} published.`;
            })
          : skipped("Signing keys (JWKS)", "No JWKS URL is configured.")
      ]);
    case "telemetry":
      return Promise.all([
        config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp" && config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT
          ? timed("OTLP collector", () => reachable(fetcher, config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT!, timeoutMs))
          : Promise.resolve(skipped("OTLP collector", "Trace export is not enabled for this deployment.")),
        health("MLflow tracking server", config.FEDERIS_MLFLOW_URL, "/health", "MLflow")
      ]);
    case "policy": {
      const guardrails =
        config.FEDERIS_GUARDRAILS_ENDPOINT && ["http", "nemo", "presidio-local"].includes(config.FEDERIS_GUARDRAILS_PROVIDER_MODE)
          ? timed("Guardrail validator", () => reachable(fetcher, config.FEDERIS_GUARDRAILS_ENDPOINT!, timeoutMs))
          : Promise.resolve(skipped("Guardrail validator", `No guardrail endpoint is configured for provider mode "${config.FEDERIS_GUARDRAILS_PROVIDER_MODE}".`));
      return Promise.all([
        health("OPA health", config.FEDERIS_OPA_URL, "/health", "OPA"),
        timed("OPA policy loaded", async () => {
          // An empty input leaves most decisions undefined, so ask OPA which
          // packages it has loaded rather than evaluating the path.
          const decisionPackage = config.FEDERIS_OPA_POLICY_PATH.replace(/^\/v1\/data\//u, "").split("/").slice(0, -1);
          const { body } = await getOk(fetcher, originOf(config.FEDERIS_OPA_URL, "/v1/policies"), timeoutMs);
          const modules = (body as { result?: Array<{ ast?: { package?: { path?: Array<{ value?: unknown }> } } }> } | undefined)?.result ?? [];
          const loaded = modules.some((module) => {
            const path = (module.ast?.package?.path ?? []).slice(1).map((term) => term.value);
            return path.length === decisionPackage.length && path.every((segment, index) => segment === decisionPackage[index]);
          });
          if (!loaded) throw new Error(`No loaded policy declares package ${decisionPackage.join(".")}.`);
          return `Package ${decisionPackage.join(".")} is loaded, for ${config.FEDERIS_OPA_POLICY_PATH}.`;
        }),
        guardrails
      ]);
    }
    case "inference":
      return Promise.all([
        health("vLLM runtime", config.FEDERIS_VLLM_RUNTIME_URL, "/health", "vLLM"),
        health("Triton runtime", config.FEDERIS_TRITON_RUNTIME_URL, "/v2/health/ready", "Triton")
      ]);
    case "retrieval":
      return Promise.all([
        config.FEDERIS_OPENSEARCH_URL && serviceHealth?.has("retrievalEngine")
          ? serviceHealth.check("retrievalEngine").then((result) => ({
              name: "OpenSearch",
              status: result?.ok ? ("PASS" as const) : ("FAIL" as const),
              message: result?.ok ? "Cluster health answered." : (result?.error ?? "The retrieval check is not registered."),
              durationMs: result?.durationMs ?? 0
            }))
          : Promise.resolve(skipped("OpenSearch", "Not configured for this deployment.")),
        health("Qdrant", config.FEDERIS_QDRANT_URL, "/readyz", "Qdrant")
      ]);
  }
};
