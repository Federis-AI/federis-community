import type { Pool } from "pg";
import { z } from "zod/v3";

import { getClusterGpuNodes, memoryQuantityGiB, type GpuNodeInfo } from "./gpu-inventory.js";
import type { K8sClient } from "./k8s-client.js";

// GPU scheduling per GPU node, operated from the admin UI (Inference
// Providers → GPU Scheduling):
//
//   SHARED    — several models run on the GPU at once. The admin chooses
//               which; their GPU memory budgets must fit the card together
//               (time-slicing shares compute, not memory).
//   EXCLUSIVE — one model at a time gets the whole GPU. The admin loads and
//               unloads models, and a request for a model that isn't loaded
//               switches to it: the loaded one scales to 0, then the
//               requested one to 1. One switch per GPU at a time, across API
//               replicas (a Postgres advisory lock).
//
// Loading and unloading go through KEDA's paused-replicas annotation on the
// model's ScaledObject (the Deployment's replicas are set too, so it works
// without KEDA) — a scheduler-managed GPU model is always pinned at 0 or 1
// replicas: a second replica would need a second copy of its weights in GPU
// memory. Plain Kubernetes plus KEDA: the same on AWS and Azure.

export const GpuModeSchema = z.enum(["SHARED", "EXCLUSIVE"]);
export type GpuMode = z.infer<typeof GpuModeSchema>;

export type GpuModelState = "LOADED" | "LOADING" | "UNLOADED";

export const ANNOTATION_MODEL_ID = "federis.ai/model-id";
export const ANNOTATION_GPU_MEMORY_GIB = "federis.ai/gpu-memory-gib";
export const ANNOTATION_LAST_LOAD_SECONDS = "federis.ai/last-load-seconds";
export const ANNOTATION_LOAD_STARTED_AT = "federis.ai/load-started-at";
export const KEDA_PAUSED_REPLICAS = "autoscaling.keda.sh/paused-replicas";
const HOSTNAME_LABEL = "kubernetes.io/hostname";
const SERVED_MODEL_SELECTOR = "federis.ai/gpu-admission=enabled";

/** Used for an ETA before a model has been loaded (and measured) once. */
export const DEFAULT_LOAD_SECONDS = 180;
/** Same ceiling as the serving Deployments' startupProbe (10 s x 90). */
const LOAD_TIMEOUT_MS = 15 * 60_000;

export type GpuResident = {
  deployment: string;
  namespace: string;
  modelId?: string;
  nodeName?: string;
  /** GPU memory this model holds while loaded. */
  gpuMemoryGiB?: number;
  /**
   * runtime: what the serving runtime itself reserves (vLLM's GPU memory
   * fraction), exact and not editable; annotation: a declared estimate for
   * a runtime that reserves nothing up front (diffusion), editable;
   * unknown: counted as the whole card.
   */
  budgetSource: "runtime" | "annotation" | "unknown";
  /** Host RAM its pod requests (GiB) — it must fit the node too. */
  hostMemoryGiB?: number;
  desiredReplicas: number;
  readyReplicas: number;
  state: GpuModelState;
  lastLoadSeconds?: number;
  loadStartedAt?: string;
};

export type GpuNodeSchedule = {
  nodeName: string;
  product: string;
  gpuMemoryGiB: number | null;
  /** Host RAM pods can request on the node (allocatable), GiB. */
  hostMemoryGiB: number;
  /**
   * Host RAM already requested on the node by pods that aren't GPU models
   * (system and platform pods), GiB — read live; undefined when the node's
   * pods can't be listed.
   */
  otherPodsMemoryGiB?: number;
  mode: GpuMode;
  modeSource: "setting" | "default";
  residents: GpuResident[];
};

/**
 * What the platform uses of a GPU scheduler: this cluster one, or the
 * local stack's (local-gpu-scheduling.ts).
 */
export type GpuSchedulerApi = Pick<
  GpuScheduler,
  "listNodes" | "node" | "setMode" | "scaleModel" | "setBudget" | "ensureModelReady" | "unavailableModelIds" | "placeNewModel" | "unloadOthers"
>;

// ── Mode store ───────────────────────────────────────────────────────────

export interface GpuModeStore {
  list(): Promise<Map<string, GpuMode>>;
  set(nodeName: string, mode: GpuMode, actor: string): Promise<void>;
}

export class PgGpuModeStore implements GpuModeStore {
  constructor(private readonly pool: Pool) {}
  async list(): Promise<Map<string, GpuMode>> {
    const result = await this.pool.query<{ node_name: string; mode: GpuMode }>("SELECT node_name, mode FROM federis_gpu_node_modes");
    return new Map(result.rows.map((row) => [row.node_name, row.mode]));
  }
  async set(nodeName: string, mode: GpuMode, actor: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_gpu_node_modes (node_name, mode, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (node_name) DO UPDATE SET mode = EXCLUDED.mode, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [nodeName, mode, actor]
    );
  }
}

export class InMemoryGpuModeStore implements GpuModeStore {
  private readonly modes = new Map<string, GpuMode>();
  async list(): Promise<Map<string, GpuMode>> {
    return new Map(this.modes);
  }
  // The actor is recorded by the audit ledger; memory keeps only the mode.
  async set(nodeName: string, mode: GpuMode, actor: string): Promise<void> {
    void actor;
    this.modes.set(nodeName, mode);
  }
}

// ── Reading residents (pure) ─────────────────────────────────────────────

type RawDeployment = {
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
  spec?: {
    replicas?: number;
    template?: {
      spec?: {
        nodeSelector?: Record<string, string>;
        initContainers?: Array<{ command?: string[] }>;
        containers?: Array<{
          args?: string[];
          env?: Array<{ name?: string; value?: string }>;
          resources?: { limits?: Record<string, string>; requests?: Record<string, string> };
        }>;
      };
    };
  };
  status?: { readyReplicas?: number };
};

const requestsGpu = (deployment: RawDeployment): boolean =>
  (deployment.spec?.template?.spec?.containers ?? []).some((container) => {
    const units = container.resources?.limits?.["nvidia.com/gpu"] ?? container.resources?.requests?.["nvidia.com/gpu"];
    return parseInt(units ?? "0", 10) > 0;
  });

const positiveNumber = (value: string | undefined): number | undefined => {
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

// What the serving runtimes reserve when told nothing: the Triton vllm
// backend's own default (the Triton serving image's vllm_backend
// _gpu_memory_utilization) and vLLM's (--gpu-memory-utilization).
const TRITON_VLLM_DEFAULT_UTILIZATION = 0.35;
const VLLM_DEFAULT_UTILIZATION = 0.9;

/**
 * The share of the card a vLLM-served model reserves, read from its own
 * Deployment the way its runtime reads it: the Triton vllm backend's
 * model_config.json (gpu_memory_utilization, else gpu_memory_gib as a share
 * of the card clamped to 0.1-0.9, else its default), or a standalone vLLM
 * server's --gpu-memory-utilization (else vLLM's default). Undefined for a
 * runtime that reserves nothing up front (diffusion, transformers).
 */
export const reservedGpuFraction = (deployment: RawDeployment, cardGiB: number | undefined): number | undefined => {
  const spec = deployment.spec?.template?.spec;
  const containers = spec?.containers ?? [];
  const tritonBackend = containers.flatMap((c) => c.env ?? []).find((e) => e.name === "FEDERIS_TRITON_BACKEND")?.value;
  if (tritonBackend !== undefined) {
    if (tritonBackend !== "vllm") return undefined;
    const config = (spec?.initContainers ?? []).flatMap((c) => c.command ?? []).join("\n");
    const utilization = positiveNumber(/"gpu_memory_utilization":\s*([0-9.]+)/u.exec(config)?.[1]);
    if (utilization !== undefined) return utilization;
    const requiredGiB = positiveNumber(/"gpu_memory_gib":\s*([0-9.]+)/u.exec(config)?.[1]);
    if (requiredGiB === undefined) return TRITON_VLLM_DEFAULT_UTILIZATION;
    return cardGiB ? Math.min(0.9, Math.max(0.1, requiredGiB / cardGiB)) : undefined;
  }
  const vllm = containers.find((c) => (c.args ?? []).includes("--model"));
  if (!vllm) return undefined;
  const args = vllm.args ?? [];
  const flag = args.indexOf("--gpu-memory-utilization");
  return (flag >= 0 ? positiveNumber(args[flag + 1]) : undefined) ?? VLLM_DEFAULT_UTILIZATION;
};

/**
 * A served-model Deployment as a GPU resident. Its budget is what its
 * runtime reserves when that's knowable (reservedGpuFraction x the card),
 * else the GPU memory recorded at deploy or set by an admin (the
 * federis.ai/gpu-memory-gib annotation), else unknown — which admission
 * counts as the whole card.
 */
export const residentFromDeployment = (
  deployment: RawDeployment,
  placement: { nodeName?: string; modelId?: string; cardGiB?: number }
): GpuResident | undefined => {
  if (!requestsGpu(deployment)) return undefined;
  const annotations = deployment.metadata?.annotations ?? {};
  const fraction = reservedGpuFraction(deployment, placement.cardGiB);
  const reserved = fraction !== undefined && placement.cardGiB ? Math.round(fraction * placement.cardGiB * 10) / 10 : undefined;
  const annotated = positiveNumber(annotations[ANNOTATION_GPU_MEMORY_GIB]);
  const budget = reserved ?? annotated;
  const hostMemory = (deployment.spec?.template?.spec?.containers ?? []).reduce(
    (sum, container) => sum + memoryQuantityGiB(container.resources?.requests?.memory),
    0
  );
  const desiredReplicas = deployment.spec?.replicas ?? 1;
  const readyReplicas = deployment.status?.readyReplicas ?? 0;
  const nodeName = deployment.spec?.template?.spec?.nodeSelector?.[HOSTNAME_LABEL] ?? placement.nodeName;
  const modelId = annotations[ANNOTATION_MODEL_ID] ?? placement.modelId;
  const lastLoadSeconds = positiveNumber(annotations[ANNOTATION_LAST_LOAD_SECONDS]);
  const loadStartedAt = annotations[ANNOTATION_LOAD_STARTED_AT];
  return {
    deployment: deployment.metadata?.name ?? "unknown",
    namespace: deployment.metadata?.namespace ?? "unknown",
    ...(modelId ? { modelId } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(budget !== undefined ? { gpuMemoryGiB: budget } : {}),
    ...(hostMemory > 0 ? { hostMemoryGiB: hostMemory } : {}),
    budgetSource: reserved !== undefined ? "runtime" : annotated !== undefined ? "annotation" : "unknown",
    desiredReplicas,
    readyReplicas,
    state: desiredReplicas === 0 ? "UNLOADED" : readyReplicas >= 1 ? "LOADED" : "LOADING",
    ...(lastLoadSeconds !== undefined ? { lastLoadSeconds } : {}),
    ...(loadStartedAt ? { loadStartedAt } : {})
  };
};

// ── Admission (pure) ─────────────────────────────────────────────────────

/** GPU memory a resident is counted at: its budget, or the whole card when unknown (fail closed). */
export const countedGiB = (resident: Pick<GpuResident, "gpuMemoryGiB">, cardGiB: number): number => resident.gpuMemoryGiB ?? cardGiB;

export type AdmissionResult = { ok: true; totalGiB: number } | { ok: false; totalGiB: number; reason: string };

const describe = (resident: GpuResident, cardGiB: number): string =>
  `${resident.modelId ?? resident.deployment} (${resident.gpuMemoryGiB !== undefined ? `${resident.gpuMemoryGiB.toFixed(1)} GiB` : `GPU memory unknown — counted as the whole ${cardGiB.toFixed(1)} GiB card; set it in GPU Scheduling`})`;

/**
 * Whether `running` (the models that would run together on one shared GPU)
 * fit its memory. The error names every model and what it's counted at.
 */
export const assessSharedFit = (running: GpuResident[], cardGiB: number, nodeName: string): AdmissionResult => {
  const totalGiB = running.reduce((sum, resident) => sum + countedGiB(resident, cardGiB), 0);
  if (totalGiB <= cardGiB) return { ok: true, totalGiB };
  return {
    ok: false,
    totalGiB,
    reason:
      `These models need ${totalGiB.toFixed(1)} GiB of GPU memory together, but ${nodeName}'s GPU has ${cardGiB.toFixed(1)} GiB: ` +
      `${running.map((resident) => describe(resident, cardGiB)).join(", ")}. ` +
      "Turn one off, or switch this GPU to exclusive mode (one model at a time)."
  };
};

/**
 * Whether `running` fit the node's host RAM together (their pods' memory
 * requests against its allocatable memory) — a model that fits the GPU but
 * not the node would otherwise sit Pending. Pods outside the serving
 * namespace aren't counted (the API can't see them), so this refuses only
 * what certainly can't schedule, like the deploy-time check.
 */
export const assessHostFit = (running: GpuResident[], hostGiB: number, nodeName: string): AdmissionResult => {
  const totalGiB = running.reduce((sum, resident) => sum + (resident.hostMemoryGiB ?? 0), 0);
  if (hostGiB <= 0 || totalGiB <= hostGiB) return { ok: true, totalGiB };
  return {
    ok: false,
    totalGiB,
    reason:
      `These models need ${totalGiB.toFixed(1)} GiB of host RAM together, but ${nodeName} has ${hostGiB.toFixed(1)} GiB left for models: ` +
      `${running.map((resident) => `${resident.modelId ?? resident.deployment} (${(resident.hostMemoryGiB ?? 0).toFixed(1)} GiB)`).join(", ")}. ` +
      "Turn one off, or switch this GPU to exclusive mode (one model at a time)."
  };
};

/** Both the GPU's memory and the node's RAM left beside its other pods. */
const assessNodeFit = (running: GpuResident[], node: GpuNodeSchedule): AdmissionResult => {
  const gpu = node.gpuMemoryGiB !== null ? assessSharedFit(running, node.gpuMemoryGiB, node.nodeName) : { ok: true as const, totalGiB: 0 };
  return gpu.ok ? assessHostFit(running, node.hostMemoryGiB - (node.otherPodsMemoryGiB ?? 0), node.nodeName) : gpu;
};

type RawPod = {
  metadata?: { labels?: Record<string, string>; namespace?: string };
  spec?: { containers?: Array<{ resources?: { requests?: { memory?: string } } }> };
  status?: { phase?: string };
};

/** Memory requested by a node's live pods that aren't the given GPU-model deployments. */
export const otherPodsMemoryGiB = (pods: RawPod[], residents: Pick<GpuResident, "deployment" | "namespace">[]): number =>
  pods
    .filter((pod) => pod.status?.phase !== "Succeeded" && pod.status?.phase !== "Failed")
    .filter((pod) => !residents.some((resident) => resident.namespace === pod.metadata?.namespace && resident.deployment === pod.metadata?.labels?.app))
    .reduce(
      (sum, pod) => sum + (pod.spec?.containers ?? []).reduce((podSum, container) => podSum + memoryQuantityGiB(container.resources?.requests?.memory), 0),
      0
    );

/** Seconds until a loading model is likely ready: its last measured load time, less what has already elapsed. */
export const loadEtaSeconds = (resident: Pick<GpuResident, "lastLoadSeconds" | "loadStartedAt">, now = Date.now()): number => {
  const expected = resident.lastLoadSeconds ?? DEFAULT_LOAD_SECONDS;
  const started = resident.loadStartedAt ? Date.parse(resident.loadStartedAt) : NaN;
  const elapsed = Number.isFinite(started) ? Math.max(0, (now - started) / 1000) : 0;
  return Math.max(10, Math.round(expected - elapsed));
};

// ── The scheduler ────────────────────────────────────────────────────────

export type ModelReadiness =
  | { ready: true }
  | { ready: false; reason: "LOADING"; modelId: string; etaSeconds: number; message: string }
  | { ready: false; reason: "NOT_RUNNING"; modelId: string; message: string };

export class GpuModelLoadingError extends Error {
  constructor(readonly readiness: Exclude<ModelReadiness, { ready: true }>) {
    super(readiness.message);
    this.name = "GpuModelLoadingError";
  }
}

export type GpuSchedulerOptions = {
  client: K8sClient;
  store: GpuModeStore;
  defaultMode: GpuMode;
  /** Namespaces the serving providers deploy into. */
  namespaces: string[];
  /** Postgres pool for the cross-replica switch lock; in-process lock without it. */
  pool?: Pool;
  /** Catalog lookup for residents deployed before the model-id annotation existed. */
  modelIdForDeployment?: (deployment: string) => Promise<string | undefined>;
  pollIntervalMs?: number;
  now?: () => number;
};

export class GpuScheduler {
  private readonly localLocks = new Set<string>();

  constructor(private readonly options: GpuSchedulerOptions) {}

  /** Every GPU node with its mode and the GPU models placed on it. */
  async listNodes(): Promise<GpuNodeSchedule[]> {
    const [nodes, modes] = await Promise.all([getClusterGpuNodes(this.options.client), this.options.store.list()]);
    const residents = await this.listResidents(nodes);
    const otherPods = await Promise.all(
      nodes.map(async (node) => {
        try {
          const pods = (await this.options.client.listPodsOnNode(node.name)).items as RawPod[];
          return Math.round(otherPodsMemoryGiB(pods, residents) * 100) / 100;
        } catch {
          return undefined; // no cluster-wide pod read: check the GPU models alone
        }
      })
    );
    return nodes.map((node, index) => {
      const schedule = this.scheduleFor(node, modes, residents);
      return otherPods[index] === undefined ? schedule : { ...schedule, otherPodsMemoryGiB: otherPods[index] };
    });
  }

  async node(nodeName: string): Promise<GpuNodeSchedule | undefined> {
    return (await this.listNodes()).find((node) => node.nodeName === nodeName);
  }

  private scheduleFor(node: GpuNodeInfo, modes: Map<string, GpuMode>, residents: GpuResident[]): GpuNodeSchedule {
    const setting = modes.get(node.name);
    return {
      nodeName: node.name,
      product: node.product,
      gpuMemoryGiB: node.gpuMemoryGiB,
      hostMemoryGiB: node.hostMemoryGiB,
      mode: setting ?? this.options.defaultMode,
      modeSource: setting ? "setting" : "default",
      residents: residents.filter((resident) => resident.nodeName === node.name)
    };
  }

  async listResidents(knownNodes?: GpuNodeInfo[]): Promise<GpuResident[]> {
    const gpuNodes = knownNodes ?? (await getClusterGpuNodes(this.options.client));
    const onlyGpuNode = gpuNodes.length === 1 ? gpuNodes[0]!.name : undefined;
    const perNamespace = await Promise.all(
      this.options.namespaces.map(async (namespace) => {
        const [deployments, pods] = await Promise.all([
          this.options.client.listNamespacedDeployment(namespace, SERVED_MODEL_SELECTOR),
          this.options.client.listNamespacedPod(namespace, SERVED_MODEL_SELECTOR)
        ]);
        // Where each Deployment's pod is running, for residents deployed
        // before placement was pinned with a nodeSelector.
        const podNodes = new Map<string, string>();
        for (const pod of pods.items as Array<{ metadata?: { labels?: Record<string, string> }; spec?: { nodeName?: string } }>) {
          const app = pod.metadata?.labels?.app;
          if (app && pod.spec?.nodeName) podNodes.set(app, pod.spec.nodeName);
        }
        const residents: GpuResident[] = [];
        for (const raw of deployments.items as RawDeployment[]) {
          const name = raw.metadata?.name ?? "";
          const modelId = raw.metadata?.annotations?.[ANNOTATION_MODEL_ID] ?? (await this.options.modelIdForDeployment?.(name));
          const pinned = raw.spec?.template?.spec?.nodeSelector?.[HOSTNAME_LABEL];
          const nodeName = pinned ?? podNodes.get(name) ?? onlyGpuNode;
          const cardGiB = gpuNodes.find((node) => node.name === nodeName)?.gpuMemoryGiB ?? undefined;
          const resident = residentFromDeployment(raw, {
            ...(nodeName ? { nodeName } : {}),
            ...(modelId ? { modelId } : {}),
            ...(cardGiB ? { cardGiB } : {})
          });
          if (resident) residents.push(resident);
        }
        return residents;
      })
    );
    return perNamespace.flat();
  }

  async residentForModel(modelId: string): Promise<GpuResident | undefined> {
    return (await this.listResidents()).find((resident) => resident.modelId === modelId);
  }

  /**
   * Chooses the GPU node a new deployment goes on and checks it fits there:
   * on a shared GPU with everything already running on it (the model being
   * redeployed not counted twice), on an exclusive one on its own.
   */
  async placeNewModel(input: { deployment: string; gpuMemoryGiB: number }): Promise<
    { ok: true; nodeName: string; mode: GpuMode; cardGiB: number | null; warning?: string } | { ok: false; reason: string }
  > {
    const nodes = await this.listNodes();
    const reasons: string[] = [];
    for (const node of nodes) {
      if (node.gpuMemoryGiB === null) continue;
      if (node.mode === "EXCLUSIVE") {
        if (input.gpuMemoryGiB <= node.gpuMemoryGiB) return { ok: true, nodeName: node.nodeName, mode: node.mode, cardGiB: node.gpuMemoryGiB };
        reasons.push(`${node.nodeName}: needs ${input.gpuMemoryGiB.toFixed(1)} GiB, the GPU has ${node.gpuMemoryGiB.toFixed(1)} GiB.`);
        continue;
      }
      const running = node.residents.filter((resident) => resident.state !== "UNLOADED" && resident.deployment !== input.deployment);
      const fit = assessSharedFit(
        [...running, { deployment: input.deployment, namespace: "", gpuMemoryGiB: input.gpuMemoryGiB, budgetSource: "annotation", desiredReplicas: 1, readyReplicas: 0, state: "LOADING" }],
        node.gpuMemoryGiB,
        node.nodeName
      );
      if (fit.ok) return { ok: true, nodeName: node.nodeName, mode: node.mode, cardGiB: node.gpuMemoryGiB };
      reasons.push(fit.reason);
    }
    if (nodes.every((node) => node.gpuMemoryGiB === null)) {
      return {
        ok: true,
        nodeName: nodes[0]?.nodeName ?? "",
        mode: nodes[0]?.mode ?? this.options.defaultMode,
        cardGiB: null,
        warning: "GPU memory is unreported on every GPU node; placement not checked."
      };
    }
    return { ok: false, reason: reasons.join(" ") };
  }

  /**
   * Whether a request can be served by `modelId` now. A model on an
   * exclusive GPU that isn't loaded is switched to (in the background) and
   * reported as loading; on a shared GPU a model the admin turned off stays
   * off. A model the scheduler doesn't manage (not on a GPU) is ready.
   */
  async ensureModelReady(modelId: string): Promise<ModelReadiness> {
    const resident = await this.residentForModel(modelId).catch(() => undefined);
    if (!resident || resident.state === "LOADED") return { ready: true };
    const node = resident.nodeName ? await this.node(resident.nodeName) : undefined;
    const mode = node?.mode ?? this.options.defaultMode;
    if (resident.state === "UNLOADED" && mode === "SHARED") {
      return {
        ready: false,
        reason: "NOT_RUNNING",
        modelId,
        message: `Model "${modelId}" is turned off on its GPU. An administrator can turn it on in Inference Providers → GPU Scheduling.`
      };
    }
    if (resident.state === "UNLOADED") {
      void this.switchTo(resident).catch(() => undefined);
    }
    const etaSeconds = resident.state === "LOADING" ? loadEtaSeconds(resident, this.now()) : resident.lastLoadSeconds ?? DEFAULT_LOAD_SECONDS;
    return {
      ready: false,
      reason: "LOADING",
      modelId,
      etaSeconds,
      message: `Loading model "${modelId}" (about ${etaSeconds} s). Your request will go through once it's ready.`
    };
  }

  /** GPU models not loaded right now — Auto prefers an equally capable one that is. */
  async unavailableModelIds(): Promise<Set<string>> {
    const residents = await this.listResidents().catch(() => [] as GpuResident[]);
    return new Set(residents.filter((resident) => resident.state !== "LOADED" && resident.modelId).map((resident) => resident.modelId!));
  }

  /**
   * Admin: run (1) or stop (0) a model. On a shared GPU starting one must
   * fit alongside what's already running; on an exclusive GPU starting one
   * switches to it.
   */
  async scaleModel(deployment: string, replicas: 0 | 1): Promise<{ ok: true } | { ok: false; reason: string }> {
    const resident = (await this.listResidents()).find((candidate) => candidate.deployment === deployment);
    if (!resident) return { ok: false, reason: `No GPU model deployment named "${deployment}".` };
    if (replicas === 0) {
      await this.setReplicas(resident, 0);
      return { ok: true };
    }
    const node = resident.nodeName ? await this.node(resident.nodeName) : undefined;
    if (!node || node.mode === "EXCLUSIVE") {
      void this.switchTo(resident).catch(() => undefined);
      return { ok: true };
    }
    const running = node.residents.filter((candidate) => candidate.state !== "UNLOADED" && candidate.deployment !== deployment);
    const fit = assessNodeFit([...running, resident], node);
    if (!fit.ok) return fit;
    await this.setReplicas(resident, 1);
    return { ok: true };
  }

  /**
   * Admin: set a GPU's mode. Exclusive keeps `keepLoaded` (else the first
   * loaded model) and unloads the rest; shared runs exactly `runModels`
   * (else what's running now), which must fit together.
   */
  async setMode(
    nodeName: string,
    mode: GpuMode,
    actor: string,
    selection: { keepLoaded?: string; runModels?: string[] } = {}
  ): Promise<{ ok: true; warning?: string } | { ok: false; reason: string }> {
    const node = await this.node(nodeName);
    if (!node) return { ok: false, reason: `No GPU node named "${nodeName}".` };
    if (mode === "SHARED") {
      const run = selection.runModels
        ? node.residents.filter((resident) => selection.runModels!.includes(resident.deployment))
        : node.residents.filter((resident) => resident.state !== "UNLOADED");
      const fit = assessNodeFit(run, node);
      if (!fit.ok) return fit;
      await this.options.store.set(nodeName, mode, actor);
      await Promise.all(
        node.residents.map((resident) => this.setReplicas(resident, run.some((chosen) => chosen.deployment === resident.deployment) ? 1 : 0))
      );
      return { ok: true };
    }
    const keep =
      node.residents.find((resident) => resident.deployment === selection.keepLoaded) ??
      node.residents.find((resident) => resident.state === "LOADED") ??
      node.residents.find((resident) => resident.state === "LOADING");
    await this.options.store.set(nodeName, mode, actor);
    await Promise.all(node.residents.filter((resident) => resident !== keep).map((resident) => this.setReplicas(resident, 0)));
    if (keep && keep.state === "UNLOADED") void this.switchTo(keep).catch(() => undefined);
    const others = node.residents.filter((resident) => resident !== keep).length;
    return {
      ok: true,
      ...(others > 0
        ? {
            warning:
              `Only one of this GPU's ${node.residents.length} models is loaded at a time now. A request for another one ` +
              "switches to it, which reloads it (minutes for large models) — Auto pairing a text model with an image model here would switch on every turn."
          }
        : {})
    };
  }

  /** Exclusive GPU, before a new model is deployed onto it: unload everything else there and wait for its GPU memory to be freed. */
  async unloadOthers(nodeName: string, exceptDeployment: string): Promise<void> {
    const others = (await this.listResidents()).filter(
      (resident) => resident.nodeName === nodeName && resident.deployment !== exceptDeployment && resident.state !== "UNLOADED"
    );
    await Promise.all(others.map((resident) => this.setReplicas(resident, 0)));
    await Promise.all(others.map((resident) => this.waitForPodsGone(resident)));
  }

  /** Admin: the GPU memory a model is counted at, for residents whose budget isn't known. */
  async setBudget(deployment: string, gpuMemoryGiB: number): Promise<{ ok: true } | { ok: false; reason: string; notFound?: true }> {
    const resident = (await this.listResidents()).find((candidate) => candidate.deployment === deployment);
    if (!resident) return { ok: false, notFound: true, reason: `No GPU model deployment named "${deployment}".` };
    if (resident.budgetSource === "runtime") {
      return {
        ok: false,
        reason: `${resident.modelId ?? deployment}'s runtime reserves ${resident.gpuMemoryGiB?.toFixed(1)} GiB itself; redeploy it to change that.`
      };
    }
    await this.options.client.patchNamespacedDeployment(resident.namespace, deployment, {
      metadata: { annotations: { [ANNOTATION_GPU_MEMORY_GIB]: String(gpuMemoryGiB) } }
    });
    return { ok: true };
  }

  /**
   * Exclusive switch to `target`: unload everything else on its GPU, wait
   * for those pods to be gone (their GPU memory freed), load the target and
   * wait until it's ready; records how long the load took, for the next ETA.
   * Single-flight per GPU across API replicas.
   */
  async switchTo(target: GpuResident): Promise<void> {
    const lockKey = `gpu-switch:${target.nodeName ?? target.deployment}`;
    const release = await this.acquire(lockKey);
    if (!release) return; // another replica/request is already switching this GPU
    try {
      const current = (await this.listResidents()).filter(
        (resident) => resident.nodeName === target.nodeName && resident.deployment !== target.deployment && resident.state !== "UNLOADED"
      );
      await Promise.all(current.map((resident) => this.setReplicas(resident, 0)));
      await Promise.all(current.map((resident) => this.waitForPodsGone(resident)));
      const startedAt = this.now();
      await this.options.client.patchNamespacedDeployment(target.namespace, target.deployment, {
        metadata: { annotations: { [ANNOTATION_LOAD_STARTED_AT]: new Date(startedAt).toISOString() } }
      });
      await this.setReplicas(target, 1);
      if (await this.waitForReady(target)) {
        await this.options.client.patchNamespacedDeployment(target.namespace, target.deployment, {
          metadata: { annotations: { [ANNOTATION_LAST_LOAD_SECONDS]: String(Math.round((this.now() - startedAt) / 1000)) } }
        });
      }
    } finally {
      await release();
    }
  }

  private async setReplicas(resident: GpuResident, replicas: 0 | 1): Promise<void> {
    try {
      await this.options.client.mergePatchNamespacedCustomObject("keda.sh", "v1alpha1", resident.namespace, "scaledobjects", resident.deployment, {
        metadata: { annotations: { [KEDA_PAUSED_REPLICAS]: String(replicas) } }
      });
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error; // no ScaledObject: plain Deployment
    }
    await this.options.client.patchNamespacedDeployment(resident.namespace, resident.deployment, { spec: { replicas } });
  }

  private async waitForPodsGone(resident: GpuResident): Promise<void> {
    const deadline = this.now() + LOAD_TIMEOUT_MS;
    while (this.now() < deadline) {
      const pods = await this.options.client.listNamespacedPod(resident.namespace, `app=${resident.deployment}`);
      if (pods.items.length === 0) return;
      await this.sleep();
    }
  }

  private async waitForReady(resident: GpuResident): Promise<boolean> {
    const deadline = this.now() + LOAD_TIMEOUT_MS;
    while (this.now() < deadline) {
      const deployment = (await this.options.client.readNamespacedDeployment(resident.namespace, resident.deployment)) as RawDeployment;
      if ((deployment.status?.readyReplicas ?? 0) >= 1) return true;
      await this.sleep();
    }
    return false;
  }

  private async acquire(key: string): Promise<(() => Promise<void>) | undefined> {
    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [key]);
        if (!result.rows[0]?.locked) {
          client.release();
          return undefined;
        }
      } catch (error) {
        client.release(true);
        throw error;
      }
      return async () => {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
        } catch (error) {
          // The session may still hold the lock: close it, which frees it.
          client.release(true);
          throw error;
        }
        client.release();
      };
    }
    if (this.localLocks.has(key)) return undefined;
    this.localLocks.add(key);
    return async () => {
      this.localLocks.delete(key);
    };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private sleep(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs ?? 5_000));
  }
}
