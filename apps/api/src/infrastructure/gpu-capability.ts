/**
 * Pre-deploy GPU capability check — closes the gap where DevOps could pull
 * or deploy a model onto a GPU config that either can't schedule it at all
 * (insufficient VRAM across the requested GPU count) or can schedule it but
 * leaves too little headroom for the requested context length (the KV
 * cache, not just the model weights, has to fit too) — previously neither
 * case was checked before the real deploy call, so the first sign of
 * trouble was a Pending pod stuck on "Insufficient memory," or a
 * technically-running deployment that was actually too slow/short-context
 * to be usable.
 *
 * Both estimates here (weights sizing lives in model-builds.ts's
 * estimateMemoryGiBFromModelId; the KV-cache estimate below) are
 * heuristics, same spirit as the existing weights estimate — there's no
 * way to know a Hugging Face repo's exact layer count/hidden size/GQA
 * ratio without downloading its config.json, which this platform doesn't
 * do before deploy. The KV-cache heuristic is deliberately calibrated
 * toward modern GQA architectures (Llama-3, Mistral, Qwen, etc. — the
 * overwhelming majority of what's pulled through this pipeline), which use
 * far less KV cache per token than the older dense-attention math a naive
 * calculation would produce; see the comment on KV_CACHE_GIB_PER_BILLION_PARAMS_PER_4K_CTX.
 */
import type { K8sClient } from "./k8s-client.js";
import { getClusterGpuNodes, memoryQuantityGiB, type GpuNodeInfo } from "./gpu-inventory.js";

export type GpuCapabilityRequirement = {
  gpuCount: number;
  /**
   * Per-GPU-shard VRAM weights estimate (NOT the host pod memory estimate
   * from estimateMemoryGiBFromModelId — that includes host-RAM-only
   * overhead that doesn't belong in a VRAM comparison). Undefined for an
   * unparseable model id, in which case this falls back to the same
   * assumed-~7B-model floor as the KV-cache estimate below, so the two
   * halves of the check stay consistent with each other.
   */
  weightsGiB?: number;
  /** Original (non-sharded) parameter count in billions, when known — used for the KV-cache estimate. Undefined for unparseable model ids. */
  paramsBillion?: number;
  contextLength: number;
};

// Same "assume a mid-size model" fallback the KV-cache estimate uses below,
// applied to weights too when the model id couldn't be parsed at all.
const FALLBACK_PARAMS_BILLION = 7;
const FALLBACK_BYTES_PER_PARAM = 2; // fp16 default when quantization is unknown

export type GpuCapabilityAssessment =
  | { ok: true; warning?: string }
  | { ok: false; reason: string };

// Calibrated against Llama-3-8B (GQA, 8 KV heads of 32): ~0.06 GiB of KV
// cache per billion params per 4096 tokens of context at fp16. Dense
// (non-GQA) architectures can run 4-8x higher than this — the estimate is
// deliberately optimistic for that reason and is a floor, not a ceiling.
const KV_CACHE_GIB_PER_BILLION_PARAMS_PER_4K_CTX = 0.06;
const CTX_UNIT = 4096;

// Headroom vLLM itself needs beyond raw weights+KV (CUDA context, PyTorch
// allocator fragmentation, activation memory) — same 4Gi overhead
// estimateMemoryGiBFromModelId already bakes into the weights estimate, so
// it isn't added again here; this only covers the additional KV cache.
export function estimateKvCacheGiB(paramsBillion: number | undefined, contextLength: number): number {
  if (!paramsBillion || paramsBillion <= 0) {
    // Unknown architecture — assume a mid-size (~7B) model's KV footprint
    // rather than zero, so an unparseable model id doesn't silently skip
    // this half of the check entirely.
    paramsBillion = FALLBACK_PARAMS_BILLION;
  }
  return paramsBillion * KV_CACHE_GIB_PER_BILLION_PARAMS_PER_4K_CTX * (contextLength / CTX_UNIT);
}

/** Best available per-GPU VRAM across nodes that could plausibly serve this
 * deploy (i.e. that have at least 1 allocatable GPU) — used when no single
 * node has gpuCount free right now, since the caller cares about whether
 * the hardware CAN fit the model, not only current point-in-time capacity. */
function bestGpuMemoryGiB(nodes: GpuNodeInfo[]): { gpuMemoryGiB: number | null; product: string } {
  let best: GpuNodeInfo | undefined;
  for (const node of nodes) {
    if (node.gpuMemoryGiB === null) continue;
    if (!best || node.gpuMemoryGiB > (best.gpuMemoryGiB ?? 0)) best = node;
  }
  return best ? { gpuMemoryGiB: best.gpuMemoryGiB, product: best.product } : { gpuMemoryGiB: null, product: "UNKNOWN" };
}

/** Weights (per GPU shard) + KV cache — the VRAM a deploy needs, with the same assumed-~7B fallback for an unparseable model id. */
export function estimateRequiredVramGiB(req: GpuCapabilityRequirement): { weightsGiB: number; kvCacheGiB: number; totalRequiredGiB: number } {
  const weightsGiB =
    req.weightsGiB ?? (FALLBACK_PARAMS_BILLION * FALLBACK_BYTES_PER_PARAM) / Math.max(1, req.gpuCount);
  const kvCacheGiB = estimateKvCacheGiB(req.paramsBillion, req.contextLength);
  return { weightsGiB, kvCacheGiB, totalRequiredGiB: weightsGiB + kvCacheGiB };
}

export async function assessGpuCapability(
  client: K8sClient,
  req: GpuCapabilityRequirement
): Promise<GpuCapabilityAssessment> {
  // CPU fallback (llama.cpp) has no GPU to validate against.
  if (req.gpuCount <= 0) {
    return { ok: true };
  }

  let nodes: GpuNodeInfo[];
  try {
    nodes = await getClusterGpuNodes(client);
  } catch (error) {
    // Same fail-open posture as gpu-provisioning.ts's own k8s probe: if the
    // cluster can't be queried at all, don't block a deploy on a check
    // that couldn't run — surface it as a warning instead.
    const message = error instanceof Error ? error.message : String(error);
    return { ok: true, warning: `Could not verify GPU capacity before deploy (cluster query failed: ${message}). Proceeding without a pre-deploy capability check.` };
  }

  const totalGpus = nodes.reduce((sum, n) => sum + n.gpuCapacity, 0);
  if (totalGpus < req.gpuCount) {
    return {
      ok: false,
      reason: `Requested ${req.gpuCount} GPU(s), but this cluster only has ${totalGpus} total. Reduce the GPU count/tensor-parallel size or provision more GPU nodes.`
    };
  }

  const { gpuMemoryGiB, product } = bestGpuMemoryGiB(nodes);
  if (gpuMemoryGiB === null) {
    return {
      ok: true,
      warning: "GPU memory could not be determined from cluster node labels (nvidia.com/gpu.memory missing) — proceeding without a VRAM capacity check. Verify manually that the selected GPU config has enough VRAM."
    };
  }

  const { weightsGiB, kvCacheGiB, totalRequiredGiB } = estimateRequiredVramGiB(req);
  const totalAvailableGiB = gpuMemoryGiB * req.gpuCount;

  if (totalAvailableGiB < totalRequiredGiB) {
    return {
      ok: false,
      reason:
        `This model needs an estimated ${totalRequiredGiB.toFixed(1)}GiB VRAM ` +
        `(${weightsGiB.toFixed(1)}GiB weights + ~${kvCacheGiB.toFixed(1)}GiB KV cache at ${req.contextLength} tokens context) ` +
        `across ${req.gpuCount} GPU(s), but the largest available GPU (${product}) only provides ${totalAvailableGiB.toFixed(1)}GiB total. ` +
        `Reduce context length, add quantization, increase GPU/tensor-parallel count, or use a smaller model.`
    };
  }

  // Fits, but with thin headroom — surfaced as a warning rather than a
  // block: it will run, but a burst of longer requests or concurrent
  // sessions risks OOM at runtime instead of failing cleanly at deploy time.
  const utilization = totalRequiredGiB / totalAvailableGiB;
  if (utilization > 0.85) {
    return {
      ok: true,
      warning:
        `This deploy is estimated to use ${(utilization * 100).toFixed(0)}% of available VRAM ` +
        `(${totalRequiredGiB.toFixed(1)}GiB of ${totalAvailableGiB.toFixed(1)}GiB on ${product}). ` +
        `It should schedule, but has little headroom for concurrent requests or longer contexts — consider quantization or a shorter context length.`
    };
  }

  return { ok: true };
}

// memoryQuantityGiB lives with the node inventory; re-exported for existing callers.
export { memoryQuantityGiB } from "./gpu-inventory.js";

export type HostMemoryAssessment = { ok: true; warning?: string } | { ok: false; reason: string };

/**
 * Can any node hold a pod reserving `memoryGiB` of host RAM? Free memory on
 * a node = allocatable minus what the model-serving pods in `namespace`
 * already reserve there (the pod being replaced by a redeploy excluded).
 * Pods in other namespaces aren't visible to the API's service account, so
 * this over-estimates free memory: it refuses only when the deploy
 * certainly can't schedule (e.g. an 18 GiB pod on a node with 15.4 GiB
 * allocatable), and leaves borderline cases to the scheduler. Fails open
 * when the cluster can't be queried.
 */
export async function assessHostMemory(
  client: K8sClient,
  req: { memoryGiB: number; gpuNodesOnly: boolean; namespace: string; replacingDeployment?: string }
): Promise<HostMemoryAssessment> {
  try {
    const [nodes, pods] = await Promise.all([client.listNode(), client.listNamespacedPod(req.namespace)]);
    type RawNode = { metadata?: { name?: string }; status?: { allocatable?: Record<string, string>; capacity?: Record<string, string> } };
    type RawPod = {
      metadata?: { name?: string };
      spec?: { nodeName?: string; containers?: Array<{ resources?: { requests?: Record<string, string> } }> };
      status?: { phase?: string };
    };
    const candidates = (nodes.items as RawNode[]).filter(
      (node) => !req.gpuNodesOnly || parseInt(node.status?.capacity?.["nvidia.com/gpu"] ?? "0", 10) > 0
    );
    if (candidates.length === 0) return { ok: true, warning: "No matching nodes found to check host memory against." };
    const reserved = new Map<string, number>();
    for (const pod of pods.items as RawPod[]) {
      const node = pod.spec?.nodeName;
      if (!node || pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed") continue;
      if (req.replacingDeployment && pod.metadata?.name?.startsWith(`${req.replacingDeployment}-`)) continue;
      const requested = (pod.spec?.containers ?? []).reduce((sum, c) => sum + memoryQuantityGiB(c.resources?.requests?.memory), 0);
      reserved.set(node, (reserved.get(node) ?? 0) + requested);
    }
    const free = candidates.map((node) => ({
      name: node.metadata?.name ?? "node",
      allocatable: memoryQuantityGiB(node.status?.allocatable?.memory),
      free: memoryQuantityGiB(node.status?.allocatable?.memory) - (reserved.get(node.metadata?.name ?? "") ?? 0)
    }));
    const best = free.reduce((a, b) => (b.free > a.free ? b : a));
    if (req.memoryGiB > best.free) {
      return {
        ok: false,
        reason:
          `This model needs ${req.memoryGiB} GiB of host RAM, but the most any ${req.gpuNodesOnly ? "GPU " : ""}node has free is ` +
          `${best.free.toFixed(1)} GiB (${best.name}: ${best.allocatable.toFixed(1)} GiB allocatable). Scale down or pause another model, ` +
          `or use a node with more memory.`
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: true, warning: `Could not verify host memory before deploy: ${error instanceof Error ? error.message : String(error)}` };
  }
}
