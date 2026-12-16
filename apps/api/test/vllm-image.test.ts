/**
 * New GPU deploys follow vLLM's newest stable release, with the release
 * already proven on the cluster as the fallback (vllm-image.ts).
 */
import { describe, expect, it, vi } from "vitest";

import type { K8sClient } from "../src/infrastructure/k8s-client.js";
import {
  compareVllmVersions,
  cudaMajorOfNode,
  KNOWN_GOOD_VLLM_IMAGE,
  readClusterVllmState,
  VllmImageResolver,
  vllmReleaseOf
} from "../src/infrastructure/vllm-image.js";

const hub = (pages: string[][]): typeof fetch =>
  (vi.fn(async (url: string | URL) => {
    const page = Number(new URL(String(url)).searchParams.get("page") ?? "1");
    const names = pages[page - 1] ?? [];
    return new Response(
      JSON.stringify({
        results: names.map((name) => ({ name })),
        next: page < pages.length ? `https://hub.docker.com/v2/repositories/vllm/vllm-openai/tags?page=${page + 1}` : null
      }),
      { status: 200 }
    );
  }) as unknown) as typeof fetch;

const TAGS = [["v0.9.2", "v0.10.0", "nightly", "v0.35.0", "v0.35.0-cu129", "v0.37.0rc1"], ["v0.14.0", "v0.33.1", "cu129-nightly"]];

describe("vLLM versions", () => {
  it("orders versions numerically, not as strings", () => {
    expect(compareVllmVersions("v0.10.0", "v0.9.2")).toBeGreaterThan(0);
    expect(["v0.9.2", "v0.35.0", "v0.10.0"].sort(compareVllmVersions)).toEqual(["v0.9.2", "v0.10.0", "v0.35.0"]);
    expect(vllmReleaseOf("vllm/vllm-openai:v0.35.0-cu129")).toBe("v0.35.0");
  });

  it("reads a node's CUDA version, else infers it from the driver", () => {
    expect(cudaMajorOfNode({ "nvidia.com/cuda.runtime-version.major": "12" })).toBe(12);
    expect(cudaMajorOfNode({ "nvidia.com/cuda.driver-version.major": "580" })).toBe(13);
    expect(cudaMajorOfNode({ "nvidia.com/cuda.driver-version.major": "550" })).toBe(12);
    expect(cudaMajorOfNode({})).toBeUndefined();
  });
});

describe("VllmImageResolver", () => {
  it("picks the newest stable release across pages (no nightlies or rcs), falling back to the known-good one", async () => {
    const plan = await new VllmImageResolver({ fetcher: hub(TAGS), env: {} }).plan({});
    expect(plan.image).toBe("vllm/vllm-openai:v0.35.0");
    expect(plan.fallbackImage).toBe(KNOWN_GOOD_VLLM_IMAGE);
  });

  it("uses the CUDA 12.9 build when the cluster's drivers predate CUDA 13", async () => {
    const plan = await new VllmImageResolver({ fetcher: hub(TAGS), env: {} }).plan({ cudaDriverMajor: 12 });
    expect(plan.image).toBe("vllm/vllm-openai:v0.35.0-cu129");
  });

  it("falls back to the newest release already serving healthily on the cluster", async () => {
    const plan = await new VllmImageResolver({ fetcher: hub(TAGS), env: {} }).plan({ clusterKnownGood: "vllm/vllm-openai:v0.33.1" });
    expect(plan.fallbackImage).toBe("vllm/vllm-openai:v0.33.1");
  });

  it("doesn't try a release again after it failed to start", async () => {
    const resolver = new VllmImageResolver({ fetcher: hub(TAGS), env: {} });
    resolver.markFailed("vllm/vllm-openai:v0.35.0", "CrashLoopBackOff");
    expect((await resolver.plan({})).image).toBe("vllm/vllm-openai:v0.33.1");
  });

  it("stays on the known-good release when nothing newer is available", async () => {
    const plan = await new VllmImageResolver({ fetcher: hub([["v0.14.0", "v0.9.2"]]), env: {} }).plan({});
    expect(plan).toMatchObject({ image: KNOWN_GOOD_VLLM_IMAGE });
    expect(plan.fallbackImage).toBeUndefined();
  });

  it("honors a pin, and the switch that turns automatic upgrades off", async () => {
    const fetcher = hub(TAGS);
    expect((await new VllmImageResolver({ fetcher, env: { FEDERIS_VLLM_IMAGE: "registry.internal/vllm:v0.20.0" } }).plan({})).image).toBe(
      "registry.internal/vllm:v0.20.0"
    );
    expect((await new VllmImageResolver({ fetcher, env: { FEDERIS_VLLM_AUTO_UPGRADE: "false" } }).plan({})).image).toBe(KNOWN_GOOD_VLLM_IMAGE);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the known-good release when Docker Hub is unreachable or egress-denied", async () => {
    const offline = (vi.fn(async () => {
      throw new Error("ENOTFOUND");
    }) as unknown) as typeof fetch;
    expect((await new VllmImageResolver({ fetcher: offline, env: {} }).plan({})).image).toBe(KNOWN_GOOD_VLLM_IMAGE);
    const denied = { check: () => ({ allowed: false, reason: "air-gapped" }) };
    const fetcher = hub(TAGS);
    expect((await new VllmImageResolver({ fetcher, egressPolicyEngine: denied, env: {} }).plan({})).image).toBe(KNOWN_GOOD_VLLM_IMAGE);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("readClusterVllmState", () => {
  it("takes the newest vLLM image among fully ready deployments and the lowest CUDA version of the GPU nodes", async () => {
    const deployment = (image: string, ready: number) => ({
      spec: { replicas: 1, template: { spec: { containers: [{ name: "vllm", image }] } } },
      status: { readyReplicas: ready }
    });
    const client = {
      listNamespacedDeployment: async () => ({
        items: [
          deployment("vllm/vllm-openai:v0.14.0", 1),
          deployment("vllm/vllm-openai:v0.33.1", 1),
          deployment("vllm/vllm-openai:v0.35.0", 0)
        ]
      }),
      listNode: async () => ({
        items: [
          { metadata: { labels: { "nvidia.com/cuda.runtime-version.major": "13" } } },
          { metadata: { labels: { "nvidia.com/cuda.driver-version.major": "550" } } },
          { metadata: { labels: {} } }
        ]
      })
    } as unknown as K8sClient;
    expect(await readClusterVllmState(client, "inference-services")).toEqual({
      clusterKnownGood: "vllm/vllm-openai:v0.33.1",
      cudaDriverMajor: 12
    });
  });
});
