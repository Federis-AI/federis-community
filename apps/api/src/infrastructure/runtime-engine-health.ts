import { resolveTritonInferUrl } from "@federis/contracts";

import type { GpuSite } from "./gpu-site.js";
import type { K8sClient } from "./k8s-client.js";

// Measured health for models served by a self-hosted runtime engine (Triton,
// vLLM — one server per model). An engine provider's status is derived from
// these checks rather than typed by an admin: a card that says VERIFIED has
// actually been checked.
//
// Each model is probed at its own server's readiness endpoint. When that
// fails, the model's Kubernetes Deployment (named and namespaced by its
// in-cluster service address, "<name>.<namespace>.svc...") tells an
// intentional scale-down or a model still loading apart from a real outage.
// A model served on a GPU site (gpu-site.ts) is recorded under its URL
// through the site's model proxy: probed there, its Deployment read there.

export type ModelHealthState = "READY" | "STARTING" | "SCALED_DOWN" | "DOWN";

export type ModelHealth = {
  state: ModelHealthState;
  checkedAt: string;
  detail?: string;
};

export type HealthProbeModel = {
  id: string;
  runtimeTarget: string;
  endpointUrl?: string;
};

const readinessUrl = (model: HealthProbeModel, gpuSite?: GpuSite): string | undefined => {
  if (!model.endpointUrl) return undefined;
  if (model.runtimeTarget === "triton") {
    // Triton's per-model readiness: GET /v2/models/<name>/ready.
    return resolveTritonInferUrl(model.endpointUrl, model.id).replace(/\/infer$/u, "/ready");
  }
  if (model.runtimeTarget === "ollama") {
    // Ollama serves the model under its catalog id: GET /v1/models/<id>
    // answers 200 only while Ollama has it (Ollama has no /health).
    return `${model.endpointUrl.replace(/\/+$/u, "")}/models/${encodeURIComponent(model.id)}`;
  }
  // vLLM's OpenAI server: GET /health at the server root.
  const onSite = gpuSite?.servedResource(model.endpointUrl);
  if (onSite) return `${onSite.serverRootUrl}/health`;
  try {
    return new URL("/health", model.endpointUrl).toString();
  } catch {
    return undefined;
  }
};

// "http://triton-model-x.inference-services.svc.cluster.local:8000/..." ->
// Deployment triton-model-x in inference-services (every serving Deployment
// here shares its Service's name — applyServingResources).
const deploymentFor = (endpointUrl: string | undefined): { name: string; namespace: string } | undefined => {
  if (!endpointUrl) return undefined;
  try {
    const [name, namespace, svc] = new URL(endpointUrl).hostname.split(".");
    return name && namespace && svc === "svc" ? { name, namespace } : undefined;
  } catch {
    return undefined;
  }
};

export const probeModelHealth = async (
  model: HealthProbeModel,
  deps: { fetcher: typeof fetch; k8s?: K8sClient; gpuSite?: GpuSite; timeoutMs?: number; now?: () => Date }
): Promise<ModelHealth> => {
  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  const url = readinessUrl(model, deps.gpuSite);
  let probeError = "no serving endpoint recorded";
  if (url) {
    try {
      const response = await deps.fetcher(url, { signal: AbortSignal.timeout(deps.timeoutMs ?? 3_000) });
      if (response.ok) return { state: "READY", checkedAt };
      probeError = `readiness returned ${response.status}`;
    } catch (error) {
      probeError = error instanceof Error ? error.message : String(error);
    }
  }
  const onSite = model.endpointUrl ? deps.gpuSite?.servedResource(model.endpointUrl) : undefined;
  const deployment = onSite ?? deploymentFor(model.endpointUrl);
  const k8s = onSite ? deps.gpuSite!.client : deps.k8s;
  if (deployment && k8s) {
    try {
      const found = (await k8s.readNamespacedDeployment(deployment.namespace, deployment.name)) as {
        spec?: { replicas?: number };
        status?: { readyReplicas?: number };
      };
      if ((found.spec?.replicas ?? 1) === 0) return { state: "SCALED_DOWN", checkedAt, detail: "Scaled to 0 replicas" };
      if ((found.status?.readyReplicas ?? 0) < (found.spec?.replicas ?? 1)) {
        return { state: "STARTING", checkedAt, detail: "Server is starting or loading the model" };
      }
    } catch {
      // Deployment unreadable — fall through to the probe's own verdict.
    }
  }
  return { state: "DOWN", checkedAt, detail: probeError };
};

/**
 * The engine provider's status from its models' health: VERIFIED when every
 * model that should be running is ready, DEGRADED when any is down, and
 * CONFIGURED while nothing is ready yet (all starting or scaled down).
 */
export const engineStatusFrom = (health: ModelHealth[]): "VERIFIED" | "DEGRADED" | "CONFIGURED" => {
  if (health.some((entry) => entry.state === "DOWN")) return "DEGRADED";
  return health.some((entry) => entry.state === "READY") ? "VERIFIED" : "CONFIGURED";
};
