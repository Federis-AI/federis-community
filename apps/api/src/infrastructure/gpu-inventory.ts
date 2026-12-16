/**
 * Real cluster GPU inventory — shared by the GPU provisioning admin routes
 * (apps/api/src/routes/gpu-provisioning.ts) and the pre-deploy GPU
 * capability check (gpu-capability.ts). Extracted here instead of
 * duplicated so both read the exact same node data.
 *
 * Relies on the NVIDIA GPU Feature Discovery (GFD) labels the cluster's
 * GPU Operator already applies to every GPU node — the same
 * `nvidia.com/gpu.product` label gpu-provisioning.ts already reads, plus
 * `nvidia.com/gpu.memory` (per-GPU VRAM in MiB), which GFD sets whenever
 * the driver can report it. When that label is missing (older GFD,
 * unsupported card, or a non-GPU-Operator cluster), gpuMemoryGiB is
 * `null` — callers must treat that as "unknown," not "zero."
 */
import type { K8sClient } from "./k8s-client.js";

export type GpuNodeInfo = {
  name: string;
  /** e.g. "NVIDIA-A100-SXM4-80GB", or "UNKNOWN" if GFD hasn't labeled the node. */
  product: string;
  /** Per-GPU VRAM in GiB, from the `nvidia.com/gpu.memory` GFD label (MiB). Null if unreported. */
  gpuMemoryGiB: number | null;
  /** Physical GPUs on this node (see physicalGpuCount). */
  gpuCapacity: number;
  /** GPUs on this node not currently claimed by a pod (status.allocatable). */
  gpuAllocatable: number;
  /** Schedulable nvidia.com/gpu units — physical GPUs × time-slicing replicas. */
  gpuSlots: number;
  /** Host RAM pods can request on this node (status.allocatable.memory), GiB. */
  hostMemoryGiB: number;
};

/**
 * Physical GPUs on a node. With NVIDIA GPU time-slicing the
 * device plugin advertises each GPU as several nvidia.com/gpu units, so the
 * node's capacity counts slots, not cards — a 1-GPU node shows 3, and a
 * "3x A10G" deploy would ask for every slot. GFD's nvidia.com/gpu.count label
 * is the physical count (GPU Operator clusters: AWS, Azure full /
 * the primary AKS cluster); without it, capacity ÷ nvidia.com/gpu.replicas; without
 * either, capacity as-is (no sharing known).
 */
export const physicalGpuCount = (labels: Record<string, string>, capacityUnits: number): number => {
  const labelled = parseInt(labels["nvidia.com/gpu.count"] ?? "", 10);
  if (Number.isFinite(labelled) && labelled > 0) return Math.min(labelled, capacityUnits);
  const replicas = parseInt(labels["nvidia.com/gpu.replicas"] ?? "", 10);
  if (Number.isFinite(replicas) && replicas > 1) return Math.max(1, Math.floor(capacityUnits / replicas));
  return capacityUnits;
};

const MIB_PER_GIB = 1024;

// Kubernetes memory quantity ("16166932Ki", "9Gi", "6144Mi", "2G") -> GiB.
export const memoryQuantityGiB = (quantity: string | undefined): number => {
  const match = /^([0-9.]+)\s*([KMGTP]i?|)$/u.exec((quantity ?? "").trim());
  if (!match) return 0;
  const value = parseFloat(match[1]!);
  const unit = match[2] ?? "";
  const factor: Record<string, number> = {
    "": 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15,
    Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50
  };
  return (value * (factor[unit] ?? 1)) / 2 ** 30;
};


type RawNode = {
  metadata?: { name?: string; labels?: Record<string, string> };
  status?: {
    capacity?: Record<string, string>;
    allocatable?: Record<string, string>;
  };
};

export async function getClusterGpuNodes(client: K8sClient): Promise<GpuNodeInfo[]> {
  const nodesResponse = await client.listNode();
  const nodes = (nodesResponse.items as RawNode[]) || [];

  const result: GpuNodeInfo[] = [];
  for (const node of nodes) {
    const capacity = node.status?.capacity ?? {};
    const allocatable = node.status?.allocatable ?? {};
    const labels = node.metadata?.labels ?? {};

    const gpuSlots = parseInt(capacity["nvidia.com/gpu"] ?? "0", 10);
    if (!(gpuSlots > 0)) continue;
    const gpuCapacity = physicalGpuCount(labels, gpuSlots);

    const gpuAllocatable = parseInt(allocatable["nvidia.com/gpu"] ?? "0", 10);
    const product = labels["nvidia.com/gpu.product"] ?? "UNKNOWN";
    const memoryMiBRaw = labels["nvidia.com/gpu.memory"];
    const memoryMiB = memoryMiBRaw ? parseInt(memoryMiBRaw, 10) : NaN;
    const gpuMemoryGiB = Number.isFinite(memoryMiB) && memoryMiB > 0 ? memoryMiB / MIB_PER_GIB : null;

    result.push({
      name: node.metadata?.name ?? "unknown-node",
      product,
      gpuMemoryGiB,
      gpuCapacity,
      gpuAllocatable: Number.isFinite(gpuAllocatable) ? gpuAllocatable : 0,
      gpuSlots,
      hostMemoryGiB: memoryQuantityGiB(allocatable["memory"])
    });
  }
  return result;
}
