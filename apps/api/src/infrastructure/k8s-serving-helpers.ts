/**
 * Generic Kubernetes model-serving orchestration — Deployment+Service+KEDA-
 * ScaledObject lifecycle, readiness polling, single-GPU-safe pod
 * replacement, and cleanup. Extracted out of `model-deployment-provider.ts`
 * (pure extraction, no behavior change — see that file's own history) so a
 * second real deploy provider (Triton — `triton-deployment-provider.ts`)
 * can reuse the same already-tested orchestration logic instead of a
 * second hand-copied implementation, which would be a real duplicated-
 * maintenance risk for readiness-polling/cleanup code specifically (the
 * single-GPU pod-replacement logic in particular encodes a real, confirmed
 * live constraint of this cluster, not a generic Kubernetes pattern worth
 * re-deriving twice).
 */
import type { K8sClient } from "./k8s-client.js";

type K8sError = Error & { statusCode?: number };
const isNotFound = (error: unknown): boolean => (error as K8sError)?.statusCode === 404;
const isConflict = (error: unknown): boolean => (error as K8sError)?.statusCode === 409;

/** Where the model-serving providers deploy (Triton, vLLM, llama.cpp) unless configured otherwise. */
export const DEFAULT_SERVING_NAMESPACE = "inference-services";

export const ensureNamespace = async (
  client: K8sClient,
  namespace: string,
  ensuredNamespaces: Set<string>,
  componentLabel = "ai-studio"
): Promise<void> => {
  if (ensuredNamespaces.has(namespace)) return;
  try {
    await client.createNamespace({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: namespace, labels: { "federis.ai/component": componentLabel } }
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
  ensuredNamespaces.add(namespace);
};

// createNamespacedDeployment/createNamespacedService/createNamespacedCustomObject
// all just confirm the Kubernetes API accepted the object — the pod itself
// is scheduled and started asynchronously afterward. Without this wait, a
// caller previously reported success (and handed back an endpointUrl) the
// instant the Deployment was accepted, long before the pod was actually
// serving — a caller hitting that endpointUrl immediately would get
// connection-refused, not a clear error. 10-minute default: HF weight
// pulls for larger models are slow.
export const waitForServedPodReady = async (
  client: K8sClient,
  namespace: string,
  name: string,
  timeoutMs = 600_000
): Promise<void> => {
  const intervalMs = 5_000;
  const deadline = Date.now() + timeoutMs;
  // A misconfigured deploy (bad CLI arg, incompatible quantization, etc.)
  // crash-loops rather than ever reaching phase "Failed" — Kubernetes pod
  // phase stays "Running" throughout a CrashLoopBackOff, so without this
  // check a broken pod silently burns the entire 10-minute timeout before
  // reporting anything. This surfaces the real container exit reason as
  // soon as the backoff state appears.
  const crashLoopThreshold = 3;
  for (;;) {
    const pods = (await client.listNamespacedPod(namespace, `app=${name}`)) as {
      items: Array<{
        status?: {
          phase?: string;
          containerStatuses?: Array<{
            ready?: boolean;
            restartCount?: number;
            state?: { waiting?: { reason?: string; message?: string } };
            lastState?: { terminated?: { reason?: string; message?: string; exitCode?: number } };
          }>;
        };
      }>;
    };
    const pod = pods.items[0];
    const phase = pod?.status?.phase;
    const containerStatuses = pod?.status?.containerStatuses ?? [];
    const allReady = containerStatuses.every((container) => container.ready);
    if (phase === "Running" && allReady) return;
    if (phase === "Failed") throw new Error(`Served model pod ${name} failed to start.`);
    const crashLooping = containerStatuses.find(
      (c) => c.state?.waiting?.reason === "CrashLoopBackOff" && (c.restartCount ?? 0) >= crashLoopThreshold
    );
    if (crashLooping) {
      const term = crashLooping.lastState?.terminated;
      throw new Error(
        `Served model pod ${name} is crash-looping (${crashLooping.restartCount} restarts)` +
          (term ? `: ${term.reason ?? "unknown reason"}${term.message ? ` — ${term.message}` : ""} (exit code ${term.exitCode ?? "?"})` : ".") +
          " Check the container logs for the real startup error."
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Served model pod ${name} did not become ready within ${timeoutMs}ms (still ${phase ?? "unscheduled"} — check GPU capacity / image pull / HF token).`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

export const anyPodHealthy = async (client: K8sClient, namespace: string, name: string): Promise<boolean> => {
  const pods = (await client.listNamespacedPod(namespace, `app=${name}`)) as {
    items: Array<{ status?: { phase?: string; containerStatuses?: Array<{ ready?: boolean }> } }>;
  };
  return pods.items.some(
    (pod) => pod.status?.phase === "Running" && (pod.status.containerStatuses ?? []).every((c) => c.ready)
  );
};

// Waits for the new pod a Deployment patch creates, deleting the old pod(s)
// once the replacement exists — this cluster's single GPU means a new GPU
// pod can never schedule while an old one still holds it (a plain rolling
// update gets stuck Pending forever otherwise, confirmed live for the vLLM
// LoRA-attach path this was originally written for). Not needed for a
// first-time deploy (waitForServedPodReady above), only for patching an
// already-running one.
export const waitForReplacementPodReady = async (
  client: K8sClient,
  namespace: string,
  name: string,
  oldPodNames: Set<string>,
  timeoutMs = 600_000
): Promise<void> => {
  const intervalMs = 5_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pods = (await client.listNamespacedPod(namespace, `app=${name}`)) as {
      items: Array<{
        metadata: { name: string };
        status?: { phase?: string; containerStatuses?: Array<{ ready?: boolean }> };
      }>;
    };
    const replacement = pods.items.find((pod) => !oldPodNames.has(pod.metadata.name));
    const stillOld = pods.items.filter((pod) => oldPodNames.has(pod.metadata.name));
    // Free the GPU as soon as the replacement pod object exists (even
    // before it's schedulable) — otherwise it sits Pending forever behind
    // the old pod, which this single-GPU cluster can't run alongside it.
    if (replacement && stillOld.length > 0) {
      await Promise.all(
        stillOld.map((pod) => client.deleteNamespacedPod(namespace, pod.metadata.name).catch(() => undefined))
      );
    }
    if (replacement?.status?.phase === "Running" && (replacement.status.containerStatuses ?? []).every((c) => c.ready)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Replacement pod for ${name} did not become ready within ${timeoutMs}ms after the patch.`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

/** The persistent weights cache of a served model (see ApplyServingResourcesOptions.cacheGiB). */
export const modelCacheClaimName = (name: string): string => `${name}-model-cache`;

/**
 * Removes a served model's Deployment, Service and ScaledObject — and its
 * weights cache, unless `keepCache` (a redeploy of the same model reuses it).
 */
export const removeServedResource = async (
  client: K8sClient,
  namespace: string,
  name: string,
  options: { keepCache?: boolean } = {}
): Promise<void> => {
  await Promise.all([
    ...(options.keepCache
      ? []
      : [
          client.deleteNamespacedPersistentVolumeClaim(namespace, modelCacheClaimName(name)).catch((error) => {
            if (!isNotFound(error)) throw error;
          })
        ]),
    client.deleteNamespacedCustomObject("keda.sh", "v1alpha1", namespace, "scaledobjects", name).catch((error) => {
      if (!isNotFound(error)) throw error;
    }),
    client.deleteNamespacedService(namespace, name).catch((error) => {
      if (!isNotFound(error)) throw error;
    }),
    client.deleteNamespacedDeployment(namespace, name).catch((error) => {
      if (!isNotFound(error)) throw error;
    })
  ]);
};

// KEDA `ScaledObject` — scales 1-3 replicas on CPU utilization. Real,
// visible-failure gap disclosed at the original call site: this create
// call fails with "no matches for kind ScaledObject" until KEDA's CRD is
// actually installed on a given cluster — a real, visible failure, not a
// silent no-op, and callers (see applyServingResources below) roll back
// the whole deploy on any failure in this sequence rather than leaving a
// half-created set of resources behind.
//
// A GPU-backed model is held at one replica: a second one would need a
// second copy of its weights in GPU memory (and a second time-sliced slot);
// GPU scheduling (gpu-scheduling.ts) loads and unloads it between 0 and 1.
const scaledObjectFor = (name: string, namespace: string, gpuBacked: boolean) => ({
  apiVersion: "keda.sh/v1alpha1",
  kind: "ScaledObject",
  metadata: { name, namespace, labels: { app: name } },
  spec: {
    scaleTargetRef: { name },
    minReplicaCount: 1,
    maxReplicaCount: gpuBacked ? 1 : 3,
    triggers: [{ type: "cpu", metricType: "Utilization", metadata: { value: "75" } }]
  }
});

export const deploymentRequestsGpu = (deployment: Record<string, unknown>): boolean => {
  const containers =
    ((deployment.spec as { template?: { spec?: { containers?: Array<{ resources?: { limits?: Record<string, unknown> } }> } } } | undefined)
      ?.template?.spec?.containers) ?? [];
  return containers.some((container) => parseInt(String(container.resources?.limits?.["nvidia.com/gpu"] ?? "0"), 10) > 0);
};

export type ApplyServingResourcesOptions = {
  /** Trailing path appended to the returned endpointUrl — vLLM/llama.cpp use "/v1", Triton uses "/v2/models/<modelId>". Defaults to "/v1" to match every existing caller. */
  endpointPathSuffix?: string;
  /**
   * Extra named Service ports beyond the primary inference `port` — e.g.
   * Triton's grpc (8001) and metrics (8002) ports, matching the named-port
   * convention the pre-existing shared `statefulset-triton.yaml` Service
   * already exposes (`http`/`grpc`/`metrics`). Omitted by every existing
   * caller (vLLM/llama.cpp only ever expose the primary HTTP port), so this
   * is purely additive — no change to any current Service shape.
   */
  additionalPorts?: Array<{ name: string; port: number }>;
  /**
   * A persistent cache for the model's downloaded weights, so a pod restart
   * loads from disk instead of downloading again. The Deployment mounts the
   * claim `modelCacheClaimName(name)` as its "model-cache" volume; this
   * creates it (ReadWriteOnce, the cluster's default StorageClass) when it
   * doesn't exist yet. Kept across a redeploy of the same model.
   */
  cacheGiB?: number;
  /** How long to wait for the pod to become ready (default 10 minutes). */
  readyTimeoutMs?: number;
};

export const applyServingResources = async (
  client: K8sClient,
  namespace: string,
  name: string,
  deployment: Record<string, unknown>,
  port = 8000,
  options: ApplyServingResourcesOptions = {}
): Promise<{ endpointUrl: string }> => {
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name, namespace, labels: { app: name } },
    spec: {
      selector: { app: name },
      // Kubernetes requires every Service port to be named once there's more
      // than one — only name the primary port when additionalPorts is used,
      // so the single-port vLLM/llama.cpp shape (the only caller today) is
      // byte-identical to before this option existed.
      ports:
        (options.additionalPorts ?? []).length > 0
          ? [
              { name: "primary", port, targetPort: port },
              ...options.additionalPorts!.map((p) => ({ name: p.name, port: p.port, targetPort: p.port }))
            ]
          : [{ port, targetPort: port }]
    }
  };

  const ensureCache = async (): Promise<void> => {
    if (!options.cacheGiB) return;
    await client
      .createNamespacedPersistentVolumeClaim(namespace, {
        apiVersion: "v1",
        kind: "PersistentVolumeClaim",
        metadata: { name: modelCacheClaimName(name), namespace, labels: { app: name, "federis.ai/component": "model-weights-cache" } },
        spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: `${Math.ceil(options.cacheGiB)}Gi` } } }
      })
      .catch((error) => {
        if (!isConflict(error)) throw error;
      });
  };

  const attemptDeploy = async (): Promise<void> => {
    await ensureCache();
    await client.createNamespacedDeployment(namespace, deployment);
    await client.createNamespacedService(namespace, service);
    await client.createNamespacedCustomObject("keda.sh", "v1alpha1", namespace, "scaledobjects", scaledObjectFor(name, namespace, deploymentRequestsGpu(deployment)));
    await waitForServedPodReady(client, namespace, name, options.readyTimeoutMs);
  };

  try {
    await attemptDeploy();
  } catch (firstError) {
    if (!isConflict(firstError)) {
      await removeServedResource(client, namespace, name).catch(() => undefined);
      throw firstError;
    }
    // A Deployment with this name already exists — a real redeploy (an
    // operator re-approving/re-deploying the same modelId, e.g. after a
    // source model revision change), not a fresh create colliding by
    // accident. Previously this 409 just fell into the generic catch
    // below, which deletes whatever the FAILED attempt itself created
    // (nothing, since the very first call 409'd) and rethrows — leaving
    // the ORIGINAL still-running deployment completely untouched and the
    // caller seeing only a raw "already exists" error. That meant a
    // revision-change redeploy always failed outright and never actually
    // replaced the running model with the new one — a real gap for the
    // "redeploy with a different source revision" scenario specifically.
    // Replacing wholesale (remove the old resources, then create the new
    // ones) is what an operator re-deploying the same modelId actually
    // wants; a scale-to-zero/rolling-update-in-place approach isn't used
    // here because this single-GPU cluster can't run old+new pods
    // concurrently anyway (waitForReplacementPodReady's own doc comment).
    await removeServedResource(client, namespace, name, { keepCache: true });
    try {
      await attemptDeploy();
    } catch (retryError) {
      await removeServedResource(client, namespace, name).catch(() => undefined);
      throw retryError;
    }
  }

  return {
    endpointUrl: `http://${name}.${namespace}.svc.cluster.local:${port}${options.endpointPathSuffix ?? "/v1"}`
  };
};
