import type { K8sClient } from "./k8s-client.js";

// Which vLLM image a new GPU model deployment runs.
//
// New deployments follow vLLM's newest stable release automatically, with
// the checks a manual upgrade would need done at deploy time:
//   - the version: the newest vX.Y.Z tag on Docker Hub, sorted numerically
//     (a plain string sort puts v0.10 before v0.9), no nightlies / rcs;
//   - the CUDA build: newer releases default to CUDA 13, which needs a
//     >= 580 driver — a node whose driver reports an older CUDA gets the
//     release's -cu129 variant instead;
//   - a fallback: the newest vLLM image already serving a healthy model on
//     this cluster (else the built-in KNOWN_GOOD_VLLM_IMAGE). If the new
//     release's pod doesn't come up, the deploy retries once on it.
// A release that failed to start is not tried again by this API process.
// Running deployments are never changed — only new deploys pick a version.
//
// FEDERIS_VLLM_IMAGE pins an exact image (no automatic upgrade).
// FEDERIS_VLLM_AUTO_UPGRADE=false keeps new deploys on the fallback image.
// Air-gapped / egress-denied sites can't read Docker Hub and use the
// fallback image.

export const VLLM_REPOSITORY = "vllm/vllm-openai";
/** The release this platform was last validated against end to end. */
// Validated on the A10G GPU site (2026-10-06): chat + streaming, tool
// calls (qwen3_coder / hermes parsers), JSON schema, vision, embeddings
// (--runner pooling) and static --lora-modules.
export const KNOWN_GOOD_VLLM_IMAGE = `${VLLM_REPOSITORY}:v0.31.0`;

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/u;
const CACHE_MS = 6 * 60 * 60 * 1000;

export const parseVllmVersion = (tag: string): [number, number, number] | undefined => {
  const match = STABLE_TAG.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};

/** Numeric version order: negative when a < b. */
export const compareVllmVersions = (a: string, b: string): number => {
  const left = parseVllmVersion(a) ?? [0, 0, 0];
  const right = parseVllmVersion(b) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
};

/** The release tag of an image reference ("vllm/vllm-openai:v0.29.0-cu129" → "v0.29.0"). */
export const vllmReleaseOf = (image: string): string | undefined => {
  const tag = image.slice(image.lastIndexOf(":") + 1).split("-")[0] ?? "";
  return parseVllmVersion(tag) ? tag : undefined;
};

export type VllmImagePlan = {
  /** The image this deploy runs. */
  image: string;
  /** Retried once if `image` doesn't come up; absent when it's the same image. */
  fallbackImage?: string;
  /** Why this image was chosen, for the deploy's notes and audit. */
  reason: string;
};

type EgressCheck = { check(url: string): { allowed: boolean; reason: string } };

export type VllmImageResolverOptions = {
  fetcher?: typeof fetch;
  egressPolicyEngine?: EgressCheck;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

export class VllmImageResolver {
  private cached: { at: number; tags: string[] } | undefined;
  private readonly failed = new Map<string, string>();

  constructor(private readonly options: VllmImageResolverOptions = {}) {}

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Every stable release tag on Docker Hub (cached), newest first; undefined when unreadable. */
  async stableTags(): Promise<string[] | undefined> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.tags;
    const fetcher = this.options.fetcher ?? fetch;
    let url: string | null = `https://hub.docker.com/v2/repositories/${VLLM_REPOSITORY}/tags?page_size=100&name=v`;
    const tags = new Set<string>();
    try {
      for (let page = 0; url && page < 20; page += 1) {
        if (this.options.egressPolicyEngine && !this.options.egressPolicyEngine.check(url).allowed) return undefined;
        const response: Response = await fetcher(url, { signal: AbortSignal.timeout(8_000) });
        if (!response.ok) return undefined;
        const body = (await response.json()) as { next?: string | null; results?: Array<{ name?: string }> };
        for (const result of body.results ?? []) if (result.name) tags.add(result.name);
        url = body.next ?? null;
      }
    } catch {
      return undefined;
    }
    const all = [...tags];
    this.cached = { at: this.now(), tags: all };
    return all;
  }

  /** A release that failed to come up — not chosen again by this process. */
  markFailed(image: string, reason: string): void {
    this.failed.set(image, reason);
  }

  /**
   * The image for a new GPU deploy. `clusterKnownGood` is the newest vLLM
   * image already serving healthily on this cluster; `cudaDriverMajor` the
   * lowest CUDA version the cluster's GPU drivers support.
   */
  async plan(input: { clusterKnownGood?: string; cudaDriverMajor?: number }): Promise<VllmImagePlan> {
    const pinned = this.env.FEDERIS_VLLM_IMAGE?.trim();
    if (pinned) return { image: pinned, reason: `Pinned by FEDERIS_VLLM_IMAGE (${pinned}).` };

    const knownGood =
      input.clusterKnownGood && compareVllmVersions(vllmReleaseOf(input.clusterKnownGood) ?? "", vllmReleaseOf(KNOWN_GOOD_VLLM_IMAGE)!) > 0
        ? input.clusterKnownGood
        : KNOWN_GOOD_VLLM_IMAGE;
    if (this.env.FEDERIS_VLLM_AUTO_UPGRADE?.trim().toLowerCase() === "false") {
      return { image: knownGood, reason: `Automatic vLLM upgrade is off; ${knownGood} is the last release that ran on this cluster.` };
    }

    const tags = await this.stableTags();
    if (!tags) return { image: knownGood, reason: `vLLM's releases couldn't be read (offline or egress-denied); using ${knownGood}.` };
    const releases = tags.filter((tag) => parseVllmVersion(tag)).sort((a, b) => compareVllmVersions(b, a));
    // A node whose driver predates CUDA 13 needs a release's -cu129 build
    // when one exists (the default build of newer releases is CUDA 13).
    const imageFor = (release: string): string =>
      input.cudaDriverMajor !== undefined && input.cudaDriverMajor < 13 && tags.includes(`${release}-cu129`)
        ? `${VLLM_REPOSITORY}:${release}-cu129`
        : `${VLLM_REPOSITORY}:${release}`;
    const newest = releases.map(imageFor).find((image) => !this.failed.has(image));
    if (!newest || compareVllmVersions(vllmReleaseOf(newest) ?? "", vllmReleaseOf(knownGood) ?? "") <= 0) {
      return { image: knownGood, reason: `${knownGood} is the newest vLLM release that hasn't failed on this cluster.` };
    }
    return {
      image: newest,
      fallbackImage: knownGood,
      reason: `Newest vLLM release ${vllmReleaseOf(newest)}${newest.endsWith("-cu129") ? " (CUDA 12.9 build for this cluster's drivers)" : ""}; falls back to ${knownGood} if it doesn't start.`
    };
  }
}

/**
 * The highest CUDA major version a GPU node's driver supports, from GPU
 * Feature Discovery's labels: the CUDA version it reports, else the driver
 * version (CUDA 13 needs driver 580 or later). Undefined on a node without
 * GPU labels.
 */
export const cudaMajorOfNode = (labels: Record<string, string>): number | undefined => {
  const cuda = Number(labels["nvidia.com/cuda.runtime-version.major"] ?? labels["nvidia.com/cuda.runtime.major"]);
  if (Number.isFinite(cuda) && cuda > 0) return cuda;
  const driver = Number(labels["nvidia.com/cuda.driver-version.major"] ?? labels["nvidia.com/cuda.driver.major"]);
  if (Number.isFinite(driver) && driver > 0) return driver >= 580 ? 13 : 12;
  return undefined;
};

/**
 * The newest vLLM image serving a model whose pods are all ready, and the
 * lowest CUDA major version the cluster's GPU drivers support. Either is
 * undefined when the cluster doesn't say.
 */
export const readClusterVllmState = async (
  client: K8sClient,
  namespace: string
): Promise<{ clusterKnownGood?: string; cudaDriverMajor?: number }> => {
  const state: { clusterKnownGood?: string; cudaDriverMajor?: number } = {};
  try {
    const deployments = (await client.listNamespacedDeployment(namespace)).items as Array<{
      spec?: { replicas?: number; template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } };
      status?: { readyReplicas?: number };
    }>;
    for (const deployment of deployments) {
      const image = deployment.spec?.template?.spec?.containers?.find((container) => container.name === "vllm")?.image;
      if (!image?.startsWith(`${VLLM_REPOSITORY}:`) || !vllmReleaseOf(image)) continue;
      if ((deployment.status?.readyReplicas ?? 0) < Math.max(1, deployment.spec?.replicas ?? 1)) continue;
      if (!state.clusterKnownGood || compareVllmVersions(vllmReleaseOf(image)!, vllmReleaseOf(state.clusterKnownGood)!) > 0) {
        state.clusterKnownGood = image;
      }
    }
  } catch {
    // No deployments readable: no cluster evidence.
  }
  try {
    const nodes = (await client.listNode()).items as Array<{ metadata?: { labels?: Record<string, string> } }>;
    for (const node of nodes) {
      const major = cudaMajorOfNode(node.metadata?.labels ?? {});
      if (major !== undefined) state.cudaDriverMajor = Math.min(state.cudaDriverMajor ?? major, major);
    }
  } catch {
    // No nodes readable: CUDA build left to the release default.
  }
  return state;
};
