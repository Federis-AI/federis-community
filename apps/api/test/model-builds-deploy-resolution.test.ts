/**
 * Unit coverage for the real-deployment gap fixed in model-builds.ts: both
 * `/deploy` and `/pull-and-deploy` previously always wrote a guessed
 * cluster-DNS URL, whether or not anything was actually provisioned.
 * `resolveDeploymentEndpoint` is the shared logic now deciding when a real
 * `ModelDeploymentProvider.deployBaseModelFromHuggingFace` call happens vs.
 * when it's honestly skipped (an explicit endpoint, local-demo, or a
 * runtime target with no real implementation).
 */
import { describe, expect, it, vi } from "vitest";
import { LocalVllmDeploymentTarget } from "../src/infrastructure/local-vllm-deployment.js";

import type { ModelDeploymentProvider } from "../src/infrastructure/model-deployment-provider.js";
import type { TritonModelDeploymentProvider } from "../src/infrastructure/triton-deployment-provider.js";
import {
  estimateDiffusionMemoryGiB,
  estimateTritonVllmSizing,
  estimateVllmGpuMemoryGiB,
  parseGpuCountFromConfig,
  resolveDeploymentEndpoint
} from "../src/routes/model-builds.js";

describe("parseGpuCountFromConfig", () => {
  it("parses the leading Nx out of a free-text GPU label", () => {
    expect(parseGpuCountFromConfig("1x NVIDIA A100-SXM4 (80GB)")).toBe(1);
    expect(parseGpuCountFromConfig("4x NVIDIA H100 (80GB)")).toBe(4);
  });

  it("defaults to 1 for an unparseable or missing label", () => {
    expect(parseGpuCountFromConfig(undefined)).toBe(1);
    expect(parseGpuCountFromConfig("NVIDIA A100")).toBe(1);
    expect(parseGpuCountFromConfig("0x nothing")).toBe(1);
  });
});

describe("estimateVllmGpuMemoryGiB", () => {
  it("sizes weights + KV + runtime, with extra for a vision encoder", () => {
    expect(estimateVllmGpuMemoryGiB(1, 1, undefined, 4096)).toBe(4);
    expect(estimateVllmGpuMemoryGiB(2, 1, undefined, 4096, ["text", "image"])).toBe(7.5);
    // KV grows with context: 8B at 32k -> 16 + 4*0.48*8 + 1.5.
    expect(estimateVllmGpuMemoryGiB(8, 1, undefined, 32768)).toBe(32.9);
    expect(estimateVllmGpuMemoryGiB(undefined, 1, undefined, 4096)).toBeUndefined();
  });
});

describe("estimateTritonVllmSizing", () => {
  const GiB = 2 ** 30;
  const tree = (files: Array<[string, number]>): typeof fetch =>
    (async () =>
      new Response(JSON.stringify(files.map(([path, size]) => ({ type: "file", path, size, lfs: { size } }))), { status: 200 })) as unknown as typeof fetch;

  it("sizes a 4-bit 7B from its real 5.2 GiB of weights, not 1 byte per parameter", async () => {
    const sizing = await estimateTritonVllmSizing({
      sourceModelId: "Qwen/Qwen2.5-7B-Instruct-AWQ",
      tensorParallelSize: 1,
      quantization: "awq",
      contextLength: 4096,
      options: {
        fetcher: tree([
          ["model-00001-of-00002.safetensors", 3.72 * GiB],
          ["model-00002-of-00002.safetensors", 1.47 * GiB],
          ["config.json", 1_000]
        ])
      }
    });
    // Host: 1.5 x (2 + 0.5 x 5.19) -> 7. GPU: 5.19 + 1.68 KV + 1.5 runtime.
    expect(sizing).toEqual({ memoryGiB: 7, gpuMemoryGiB: 8.4 });
  });

  it("matches the live pods' measured footprint with headroom (1B text, 2B vision)", async () => {
    const oneB = await estimateTritonVllmSizing({
      sourceModelId: "meta-llama/Llama-3.2-1B-Instruct", tensorParallelSize: 1, quantization: undefined, contextLength: 4096,
      options: { fetcher: tree([["model.safetensors", 2.3 * GiB]]) }
    });
    const vision = await estimateTritonVllmSizing({
      sourceModelId: "Qwen/Qwen2-VL-2B-Instruct", tensorParallelSize: 1, quantization: undefined, contextLength: 4096, inputModalities: ["text", "image"],
      options: { fetcher: tree([["model-00001-of-00002.safetensors", 3.71 * GiB], ["model-00002-of-00002.safetensors", 0.4 * GiB]]) }
    });
    expect(oneB.memoryGiB).toBe(5); // measured 2.9 GiB
    expect(vision.memoryGiB).toBe(7); // measured 4.2 GiB
  });

  it("falls back to the parameter-count estimates when the file list can't be read", async () => {
    const sizing = await estimateTritonVllmSizing({
      sourceModelId: "Qwen/Qwen2-VL-2B-Instruct", tensorParallelSize: 1, quantization: undefined, contextLength: 4096, inputModalities: ["text", "image"],
      options: { fetcher: (async () => new Response("", { status: 401 })) as unknown as typeof fetch }
    });
    expect(sizing).toEqual({ memoryGiB: 9, gpuMemoryGiB: 7.5 });
  });
});

describe("estimateDiffusionMemoryGiB", () => {
  const GiB = 2 ** 30;
  const tree = (files: Array<[string, number]>): typeof fetch =>
    (vi.fn(async () =>
      new Response(JSON.stringify(files.map(([path, size]) => ({ type: "file", path, size, lfs: { size } }))), { status: 200 })
    ) as unknown) as typeof fetch;

  it("sums the file each component loads by default — safetensors over .bin, no variants, every shard", async () => {
    const fetcher = tree([
      ["model_index.json", 1_000],
      ["unet/diffusion_pytorch_model-00001-of-00002.safetensors", 2 * GiB],
      ["unet/diffusion_pytorch_model-00002-of-00002.safetensors", 1 * GiB],
      ["unet/diffusion_pytorch_model.fp16.safetensors", 1.5 * GiB],
      ["unet/diffusion_pytorch_model.bin", 3 * GiB],
      ["vae/diffusion_pytorch_model.bin", 0.5 * GiB],
      ["text_encoder/model.safetensors", 0.5 * GiB]
    ]);
    // 4 GiB loaded (3 unet shards + 0.5 vae .bin, no safetensors + 0.5 text
    // encoder) streamed to the GPU: 3 + a quarter of the weights, floor 4.
    expect(await estimateDiffusionMemoryGiB("org/sd", { fetcher })).toBe(4);
  });

  it("falls back to 8Gi when the file list can't be read, and honors egress policy without calling out", async () => {
    const notFound = (vi.fn(async () => new Response("", { status: 404 })) as unknown) as typeof fetch;
    expect(await estimateDiffusionMemoryGiB("org/missing", { fetcher: notFound })).toBe(8);
    const fetcher = vi.fn();
    const denied = { check: () => ({ allowed: false, reason: "sovereign" }) };
    expect(await estimateDiffusionMemoryGiB("org/sd", { fetcher: fetcher as unknown as typeof fetch, egressPolicyEngine: denied })).toBe(8);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("resolveDeploymentEndpoint", () => {
  const baseInput = {
    modelId: "federis-llama-3b-finance",
    sourceModelId: "meta-llama/Meta-Llama-3-8B-Instruct",
    gpuConfig: "2x NVIDIA A100 (80GB)",
    tensorParallelSize: 2,
    contextLength: 16384,
    quantization: undefined as string | undefined
  };

  it("honors an explicit endpointUrl without attempting any real deploy, for any runtime target", async () => {
    const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
    const result = await resolveDeploymentEndpoint(provider, {
      ...baseInput,
      runtimeTarget: "vllm",
      explicitEndpointUrl: "http://already-running.example.com:8000/v1"
    });
    expect(result).toEqual({ endpointUrl: "http://already-running.example.com:8000/v1", realDeploySucceeded: false });
    expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
  });

  it("falls back to a guessed URL with no real deploy in local-demo (provider undefined)", async () => {
    const result = await resolveDeploymentEndpoint(undefined, {
      ...baseInput,
      runtimeTarget: "vllm",
      explicitEndpointUrl: undefined
    });
    expect(result).toEqual({
      endpointUrl: "http://federis-vllm.inference-services.svc.cluster.local:8000/v1",
      realDeploySucceeded: false
    });
  });

  it("without a cluster, deploys vLLM to this machine's runtime: a local port, placed on the local GPU, started after registration", async () => {
    const placeNewModel = vi.fn().mockResolvedValue({ ok: true, nodeName: "mac", mode: "SHARED", cardGiB: 12 });
    const localVllm = new LocalVllmDeploymentTarget({
      // Another local vLLM model already on 8000.
      catalog: async () => [{ id: "federis-other", runtimeTarget: "vllm", endpointUrl: "http://localhost:8000/v1" }],
      isPortFree: async () => true
    });
    const result = await resolveDeploymentEndpoint(undefined, {
      ...baseInput,
      sourceModelId: "ibm-granite/granite-guardian-3.1-2b",
      runtimeTarget: "vllm",
      explicitEndpointUrl: undefined,
      integrationFetcher: (async () => new Response("", { status: 404 })) as typeof fetch,
      gpuScheduler: { placeNewModel } as never,
      localVllm
    });
    expect(result).toMatchObject({ endpointUrl: "http://localhost:8001/v1", realDeploySucceeded: true, localStart: { deployment: "vllm:localhost:8001" } });
    expect(result.localStart?.gpuMemoryGiB).toBeGreaterThan(0);
    expect(placeNewModel).toHaveBeenCalledWith({ deployment: "vllm:localhost:8001", gpuMemoryGiB: result.localStart?.gpuMemoryGiB });
  });

  it("refuses a local vLLM deploy that doesn't fit this machine's GPU", async () => {
    const localVllm = new LocalVllmDeploymentTarget({ catalog: async () => [], isPortFree: async () => true });
    await expect(
      resolveDeploymentEndpoint(undefined, {
        ...baseInput,
        sourceModelId: "ibm-granite/granite-guardian-3.1-2b",
        runtimeTarget: "vllm",
        explicitEndpointUrl: undefined,
        integrationFetcher: (async () => new Response("", { status: 404 })) as typeof fetch,
        gpuScheduler: { placeNewModel: async () => ({ ok: false, reason: "needs 6.0 GiB, 1.2 GiB free" }) } as never,
        localVllm
      })
    ).rejects.toThrow(/doesn't fit on this machine's GPU: needs 6.0 GiB/u);
  });

  it("keeps a redeployed local vLLM model on its own port", async () => {
    const localVllm = new LocalVllmDeploymentTarget({
      catalog: async () => [{ id: "federis-guardian", runtimeTarget: "vllm", endpointUrl: "http://localhost:8003/v1" }],
      isPortFree: async () => false
    });
    expect(await localVllm.assign("federis-guardian")).toEqual({ endpointUrl: "http://localhost:8003/v1", deployment: "vllm:localhost:8003", port: 8003 });
  });

  it("attempts a real deploy for runtimeTarget vllm when no explicit endpoint is given", async () => {
    const deployBaseModelFromHuggingFace = vi
      .fn()
      .mockResolvedValue({ endpointUrl: "http://model-factory-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v1" });
    // k8sClient.listNode() rejects here (undefined k8sClient) — the GPU
    // capability check fails open on a cluster-query error (same posture as
    // gpu-provisioning.ts's own k8s probe), so the deploy still proceeds,
    // just with a capabilityWarning attached instead of a hard failure.
    const provider = {
      deployBaseModelFromHuggingFace,
      k8sClient: undefined
    } as unknown as ModelDeploymentProvider;

    const result = await resolveDeploymentEndpoint(provider, {
      ...baseInput,
      runtimeTarget: "vllm",
      explicitEndpointUrl: undefined,
      // Hugging Face unreadable: no network in this test.
      integrationFetcher: (vi.fn(async () => new Response("not found", { status: 404 })) as unknown) as typeof fetch
    });

    expect(result).toEqual({
      endpointUrl: "http://model-factory-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v1",
      realDeploySucceeded: true,
      capabilityWarning: expect.stringContaining("Could not verify GPU capacity")
    });
    // memoryGiB: a GPU vLLM pod holds the server, not the weights (they go
    // to the GPU) — gpuVllmHostMemoryGiB, measured on an A10G.
    expect(deployBaseModelFromHuggingFace).toHaveBeenCalledWith({
      modelId: "federis-llama-3b-finance",
      sourceModelId: "meta-llama/Meta-Llama-3-8B-Instruct",
      // Weights unreadable: the default 50 GiB weights cache.
      cacheGiB: 50,
      cpuCores: 4,
      // A GPU vLLM pod's host memory: the server itself, measured (the
      // weights go to the GPU, through reclaimable page cache).
      memoryGiB: 5,
      gpuCount: 2,
      tensorParallelSize: 2,
      contextLength: 16384
    });
  });

  describe("GPU budget from the repo's real weights", () => {
    const GiB = 2 ** 30;
    const files = (entries: Array<[string, number]>, config?: Record<string, unknown>): typeof fetch =>
      (vi.fn(async (url: string | URL) =>
        String(url).includes("/tree/main")
          ? new Response(JSON.stringify(entries.map(([path, size]) => ({ type: "file", path, size, lfs: { size } }))), { status: 200 })
          : config && String(url).endsWith("/config.json")
            ? new Response(JSON.stringify(config), { status: 200 })
            : new Response("not found", { status: 404 })
      ) as unknown) as typeof fetch;
    const budgetFor = async (
      sourceModelId: string,
      task: "generate" | "embed",
      entries: Array<[string, number]>,
      extra: { quantization?: string; config?: Record<string, unknown> } = {}
    ) => {
      const placeNewModel = vi.fn().mockResolvedValue({ ok: true, nodeName: "gpu-node", mode: "SHARED", cardGiB: 22.5 });
      const provider = {
        deployBaseModelFromHuggingFace: vi.fn().mockResolvedValue({ endpointUrl: "http://model-factory-x.inference-services.svc.cluster.local:8000/v1" }),
        k8sClient: undefined
      } as unknown as ModelDeploymentProvider;
      await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        sourceModelId,
        task,
        gpuConfig: "1x NVIDIA-A10G@gpu-node",
        tensorParallelSize: 1,
        contextLength: 8192,
        runtimeTarget: "vllm",
        explicitEndpointUrl: undefined,
        integrationFetcher: files(entries, extra.config),
        ...(extra.quantization ? { quantization: extra.quantization } : {}),
        gpuScheduler: { placeNewModel, unloadOthers: vi.fn() } as never
      });
      return placeNewModel.mock.calls[0]?.[0]?.gpuMemoryGiB as number;
    };

    it("halves the weights for FP8 quantized while loading — not for an already-quantized checkpoint", async () => {
      const weights: Array<[string, number]> = [["model.safetensors", 5.07 * GiB]];
      const full = await budgetFor("ibm-granite/granite-guardian-3.1-2b", "generate", weights);
      const fp8 = await budgetFor("ibm-granite/granite-guardian-3.1-2b", "generate", weights, { quantization: "fp8" });
      expect(full - fp8).toBeCloseTo(5.07 * 1.15 * 0.5, 1);
      const prequantized = await budgetFor("someone/granite-guardian-3.1-2b-FP8", "generate", weights, { quantization: "fp8", config: { quantization_config: { quant_method: "fp8" } } });
      expect(prequantized).toBeCloseTo(full, 1);
    });

    it("sizes an embedding model by its weights plus runtime — its name carries no size", async () => {
      // Files × 1.15 on the GPU (measured), + 1.5 GiB runtime.
      expect(await budgetFor("BAAI/bge-m3", "embed", [["model.safetensors", 2.27 * GiB]])).toBeCloseTo(2.27 * 1.15 + 1.5, 1);
    });

    it("gives a pickled .bin model's weights host memory too — safetensors stream through page cache", async () => {
      const hostFor = async (entries: Array<[string, number]>) => {
        const provider = {
          deployBaseModelFromHuggingFace: vi.fn().mockResolvedValue({ endpointUrl: "http://model-factory-x.inference-services.svc.cluster.local:8000/v1" }),
          k8sClient: undefined
        } as unknown as ModelDeploymentProvider & { deployBaseModelFromHuggingFace: ReturnType<typeof vi.fn> };
        await resolveDeploymentEndpoint(provider, {
          ...baseInput, sourceModelId: "BAAI/bge-m3", task: "embed", gpuConfig: "1x NVIDIA-A10G@gpu-node", tensorParallelSize: 1,
          contextLength: 8192, runtimeTarget: "vllm", explicitEndpointUrl: undefined, integrationFetcher: files(entries)
        });
        return (provider.deployBaseModelFromHuggingFace.mock.calls[0]![0] as { memoryGiB: number }).memoryGiB;
      };
      expect(await hostFor([["pytorch_model.bin", 2.27 * GiB]])).toBe(Math.ceil(5 + 2.27));
      expect(await hostFor([["model.safetensors", 2.27 * GiB], ["pytorch_model.bin", 2.27 * GiB]])).toBe(5);
    });

    it("counts a vision tower the name's parameter count leaves out", async () => {
      const real = await budgetFor("Qwen/Qwen3.5-4B", "generate", [["model.safetensors-00001-of-00002.safetensors", 5 * GiB], ["model.safetensors-00002-of-00002.safetensors", 4.3 * GiB]]);
      const byName = await budgetFor("Qwen/Qwen3.5-4B", "generate", []);
      expect(real).toBeGreaterThan(byName);
      expect(real - byName).toBeCloseTo(9.3 * 1.15 - 8, 1);
    });
  });

  describe("CPU-only deploys (no GPU)", () => {
    const GiB = 2 ** 30;
    const treeFetcher = (files: Array<[string, number]>): typeof fetch =>
      (vi.fn(async (url: string | URL) =>
        String(url).includes("/tree/main")
          ? new Response(JSON.stringify(files.map(([path, size]) => ({ type: "file", path, size, lfs: { size } }))), { status: 200 })
          : new Response("not found", { status: 404 })
      ) as unknown) as typeof fetch;
    const cpuDeploy = async (sourceModelId: string, files: Array<[string, number]>) => {
      const deployBaseModelFromHuggingFace = vi.fn().mockResolvedValue({ endpointUrl: "http://model-factory-x.inference-services.svc.cluster.local:8000/v1" });
      const provider = { deployBaseModelFromHuggingFace, k8sClient: undefined } as unknown as ModelDeploymentProvider;
      await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        sourceModelId,
        gpuConfig: "CPU Fallback (llama.cpp)",
        tensorParallelSize: 1,
        contextLength: 8192,
        task: "generate",
        runtimeTarget: "vllm",
        explicitEndpointUrl: undefined,
        integrationFetcher: treeFetcher(files)
      });
      return deployBaseModelFromHuggingFace.mock.calls[0]?.[0] as Record<string, unknown>;
    };

    it("serves an ordinary (safetensors) Hugging Face repo with vLLM's CPU build, sized from its real weights", async () => {
      const call = await cpuDeploy("google/gemma-4-E2B-it", [["model.safetensors", 9.54 * GiB], ["config.json", 4_000]]);
      // Cache: 9.54 GiB × 1.2 + 5 → 17, at least 20.
      expect(call).toMatchObject({ gpuCount: 0, cpuEngine: "vllm_cpu", cpuKvCacheGiB: 1, cpuCores: 2, cacheGiB: 20 });
      // 9.54 GiB weights + 1 KV + 0.5 shared memory + 1.5 runtime.
      expect(call.memoryGiB).toBe(13);
    });

    it("serves a GGUF repo with llama.cpp", async () => {
      const call = await cpuDeploy("Qwen/Qwen2.5-1.5B-Instruct-GGUF", [["qwen2.5-1.5b-instruct-q4_k_m.gguf", 1.1 * GiB]]);
      expect(call).toMatchObject({ gpuCount: 0, cpuEngine: "llama_cpp", cpuCores: 4, cacheGiB: 30 });
    });

    it("detects a GGUF repo by its files when the name doesn't say so", async () => {
      const call = await cpuDeploy("someorg/tiny-chat", [["tiny-chat.Q4_K_M.gguf", 0.6 * GiB]]);
      expect(call.cpuEngine).toBe("llama_cpp");
    });
  });

  it("fails closed for runtimeTarget ray_serve with no real implementation, instead of silently pretending success", async () => {
    const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
    await expect(
      resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget: "ray_serve", explicitEndpointUrl: undefined })
    ).rejects.toThrow(/isn't implemented/u);
    expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
  });

  it("deploys an Ollama model on Ollama itself — pulled when missing, served from /v1, with Ollama's capabilities", async () => {
    const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
    let present = false;
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/api/show")) {
        return present
          ? new Response(JSON.stringify({ capabilities: ["completion", "vision"], license: "Apache License\n  Version 2.0, January 2004" }), { status: 200 })
          : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      present = true;
      return new Response(JSON.stringify({ status: "success" }), { status: 200 });
    });
    const result = await resolveDeploymentEndpoint(provider, {
      ...baseInput,
      sourceModelId: "gemma4:12b-mlx",
      runtimeTarget: "ollama",
      explicitEndpointUrl: undefined,
      ollamaUrl: "http://localhost:11434",
      integrationFetcher: fetcher as unknown as typeof fetch
    });
    expect(result).toMatchObject({
      endpointUrl: "http://localhost:11434/v1",
      realDeploySucceeded: true,
      discovered: { inputModalities: ["text", "image"], task: "generate" },
      // The license the model ships with, recorded instead of the operator's declaration.
      discoveredLicense: "apache-2.0"
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/show", "/api/pull", "/api/show", "/api/create"]);
    expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
  });

  it("registers an Ollama endpoint that's already serving at its real /v1 address, without pulling", async () => {
    const fetcher = vi.fn<(url: string) => Promise<Response>>(async () => new Response(JSON.stringify({ capabilities: ["embedding"] }), { status: 200 }));
    const result = await resolveDeploymentEndpoint(undefined, {
      ...baseInput,
      sourceModelId: "nomic-embed-text",
      runtimeTarget: "ollama",
      explicitEndpointUrl: "http://localhost:11434/v1/chat/completions",
      integrationFetcher: fetcher as unknown as typeof fetch
    });
    expect(result).toMatchObject({ endpointUrl: "http://localhost:11434/v1", realDeploySucceeded: false, discovered: { task: "embed" } });
    // /api/show, then /api/create: served under the model id the gateway calls it by.
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/show", "/api/create"]);
  });

  describe("vllm task/capability compatibility gate (real, confirmed-live incident: task silently mismatched against the actual source model)", () => {
    const fetcherReturning = (pipelineTag: string): typeof fetch =>
      (vi.fn(async (url: string | URL) => {
        const href = String(url);
        if (href.includes("/api/models/")) {
          return new Response(JSON.stringify({ pipeline_tag: pipelineTag }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown) as typeof fetch;

    it("rejects task=embed against a model HF reports as text-generation, before any deploy is attempted", async () => {
      const deployBaseModelFromHuggingFace = vi.fn();
      const provider = { deployBaseModelFromHuggingFace, k8sClient: undefined } as unknown as ModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(provider, {
          ...baseInput,
          runtimeTarget: "vllm",
          explicitEndpointUrl: undefined,
          task: "embed",
          integrationFetcher: fetcherReturning("text-generation")
        })
      ).rejects.toThrow(/discovered as a text-generation model.*task="embed"/su);
      expect(deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
    });

    it("rejects task=generate against a model HF reports as feature-extraction (embedding), before any deploy is attempted", async () => {
      const deployBaseModelFromHuggingFace = vi.fn();
      const provider = { deployBaseModelFromHuggingFace, k8sClient: undefined } as unknown as ModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(provider, {
          ...baseInput,
          sourceModelId: "BAAI/bge-m3",
          runtimeTarget: "vllm",
          explicitEndpointUrl: undefined,
          task: "generate",
          integrationFetcher: fetcherReturning("feature-extraction")
        })
      ).rejects.toThrow(/discovered as an embedding model.*task="generate"/su);
      expect(deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
    });

    it("proceeds when the chosen task matches discovered evidence", async () => {
      const deployBaseModelFromHuggingFace = vi.fn().mockResolvedValue({ endpointUrl: "http://model-factory-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v1" });
      const provider = { deployBaseModelFromHuggingFace, k8sClient: undefined } as unknown as ModelDeploymentProvider;
      const result = await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        runtimeTarget: "vllm",
        explicitEndpointUrl: undefined,
        task: "generate",
        integrationFetcher: fetcherReturning("text-generation")
      });
      expect(result.realDeploySucceeded).toBe(true);
      expect(deployBaseModelFromHuggingFace).toHaveBeenCalled();
    });

    it("proceeds when discovery has no positive evidence either way (fails open, never blocks on mere absence of evidence)", async () => {
      const deployBaseModelFromHuggingFace = vi.fn().mockResolvedValue({ endpointUrl: "http://x:8000/v1" });
      const provider = { deployBaseModelFromHuggingFace, k8sClient: undefined } as unknown as ModelDeploymentProvider;
      const emptyFetcher = (vi.fn(async () => new Response("not found", { status: 404 })) as unknown) as typeof fetch;
      const result = await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        runtimeTarget: "vllm",
        explicitEndpointUrl: undefined,
        task: "embed",
        integrationFetcher: emptyFetcher
      });
      expect(result.realDeploySucceeded).toBe(true);
      expect(deployBaseModelFromHuggingFace).toHaveBeenCalled();
    });
  });

  describe("external endpoint reachability hard-block (real, confirmed-live incident: an endpoint was registered with zero reachability check)", () => {
    it("hard-blocks an unreachable external_openai endpoint before ever returning success", async () => {
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(provider, {
          ...baseInput,
          runtimeTarget: "external_openai",
          explicitEndpointUrl: "http://127.0.0.1:1/nonexistent"
        })
      ).rejects.toThrow(/unreachable/iu);
    });

    it("allows a reachable external_openai endpoint through, unchanged", async () => {
      const reachableFetcher = (vi.fn(async () => new Response("{}", { status: 200 })) as unknown) as typeof fetch;
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      const result = await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        runtimeTarget: "external_openai",
        explicitEndpointUrl: "https://real-endpoint.example.com/v1/chat/completions",
        integrationFetcher: reachableFetcher
      });
      expect(result).toEqual({ endpointUrl: "https://real-endpoint.example.com/v1/chat/completions", realDeploySucceeded: false });
    });

    it("reachability-checks NVIDIA NIM and Ray Serve endpoints too — they're registered, not provisioned", async () => {
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      for (const runtimeTarget of ["nvidia_nim", "ray_serve"] as const) {
        await expect(
          resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget, explicitEndpointUrl: "http://127.0.0.1:1/v1" })
        ).rejects.toThrow(/unreachable/iu);
      }
      const reachableFetcher = (vi.fn(async () => new Response("{}", { status: 200 })) as unknown) as typeof fetch;
      const result = await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        runtimeTarget: "nvidia_nim",
        explicitEndpointUrl: "https://nim.example.com/v1",
        integrationFetcher: reachableFetcher
      });
      expect(result).toEqual({ endpointUrl: "https://nim.example.com/v1", realDeploySucceeded: false });
      expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
    });

    it("refuses an NVIDIA NIM deploy with no endpoint, and registers Bedrock with none", async () => {
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget: "nvidia_nim", explicitEndpointUrl: undefined })
      ).rejects.toThrow(/endpoint URL/u);
      const bedrock = await resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget: "bedrock", explicitEndpointUrl: undefined });
      expect(bedrock).toEqual({ endpointUrl: "", realDeploySucceeded: false });
      expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
    });

    it("does not reachability-check a vllm/triton explicit endpoint (out of scope for this fix — only external_openai/external_anthropic)", async () => {
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      const result = await resolveDeploymentEndpoint(provider, {
        ...baseInput,
        runtimeTarget: "vllm",
        explicitEndpointUrl: "http://127.0.0.1:1/nonexistent"
      });
      expect(result).toEqual({ endpointUrl: "http://127.0.0.1:1/nonexistent", realDeploySucceeded: false });
    });
  });

  describe("runtimeTarget triton", () => {
    // Deterministic HF stand-in — real production code hits huggingface.co
    // directly when no fetcher is injected (capability-discovery.ts fails
    // open on any network error), which is both slow and non-deterministic
    // in a test. Every test below injects one of these instead.
    const fetcherReturning = (pipelineTag: string): typeof fetch =>
      (vi.fn(async (url: string | URL) => {
        const href = String(url);
        if (href.includes("/api/models/")) {
          return new Response(JSON.stringify({ pipeline_tag: pipelineTag }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown) as typeof fetch;

    it("falls back to a guessed /v2/models URL with no real deploy when no tritonProvider is wired (local-demo)", async () => {
      const result = await resolveDeploymentEndpoint(undefined, {
        ...baseInput,
        runtimeTarget: "triton",
        explicitEndpointUrl: undefined,
        tritonBackend: "vllm"
      });
      expect(result).toEqual({
        endpointUrl: "http://triton-model-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3b-finance",
        realDeploySucceeded: false
      });
    });

    it("throws a clear error when tritonBackend is missing and a real tritonProvider is wired", async () => {
      const tritonProvider = {
        k8sClient: undefined,
        deployTritonModel: vi.fn()
      } as unknown as TritonModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(undefined, {
          ...baseInput,
          runtimeTarget: "triton",
          explicitEndpointUrl: undefined,
          tritonProvider
        })
      ).rejects.toThrow(/tritonBackend .* is required/u);
      expect(tritonProvider.deployTritonModel).not.toHaveBeenCalled();
    });

    it("attempts a real Triton deploy and returns its endpoint when a tritonProvider + tritonBackend are given", async () => {
      const deployTritonModel = vi
        .fn()
        .mockResolvedValue({ endpointUrl: "http://triton-model-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3b-finance" });
      const tritonProvider = {
        k8sClient: undefined,
        deployTritonModel
      } as unknown as TritonModelDeploymentProvider;

      const result = await resolveDeploymentEndpoint(undefined, {
        ...baseInput,
        runtimeTarget: "triton",
        explicitEndpointUrl: undefined,
        tritonBackend: "vllm",
        tritonProvider,
        integrationFetcher: fetcherReturning("text-generation")
      });

      // A target with no cluster (a local Triton) has no cluster capacity to check.
      expect(result).toEqual({
        endpointUrl: "http://triton-model-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3b-finance",
        realDeploySucceeded: true
      });
      expect(deployTritonModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelId: "federis-llama-3b-finance",
          sourceModelId: "meta-llama/Meta-Llama-3-8B-Instruct",
          tritonBackend: "vllm",
          gpuCount: 2,
          tensorParallelSize: 2,
          contextLength: 16384
        })
      );
    });

    it("propagates a real Triton deploy failure instead of swallowing it", async () => {
      const tritonProvider = {
        k8sClient: undefined,
        deployTritonModel: vi.fn().mockRejectedValue(new Error("ImagePullBackOff: registry.internal/federis-ai/federis-triton-serve:latest"))
      } as unknown as TritonModelDeploymentProvider;
      await expect(
        resolveDeploymentEndpoint(undefined, {
          ...baseInput,
          runtimeTarget: "triton",
          explicitEndpointUrl: undefined,
          tritonBackend: "vllm",
          tritonProvider,
          integrationFetcher: fetcherReturning("text-generation")
        })
      ).rejects.toThrow(/ImagePullBackOff/u);
    });

    describe("backend/capability compatibility gate", () => {
      it("rejects pytorch_diffusion against a model HF reports as text-generation, before any deploy is attempted", async () => {
        const deployTritonModel = vi.fn();
        const tritonProvider = { k8sClient: undefined, deployTritonModel } as unknown as TritonModelDeploymentProvider;

        await expect(
          resolveDeploymentEndpoint(undefined, {
            ...baseInput,
            runtimeTarget: "triton",
            explicitEndpointUrl: undefined,
            tritonBackend: "pytorch_diffusion",
            tritonProvider,
            integrationFetcher: fetcherReturning("text-generation")
          })
        ).rejects.toThrow(/text-generation model.*pytorch_diffusion.*cannot serve it/u);
        expect(deployTritonModel).not.toHaveBeenCalled();
      });

      it("rejects vllm/pytorch against a model HF reports as text-to-image, before any deploy is attempted", async () => {
        const deployTritonModel = vi.fn();
        const tritonProvider = { k8sClient: undefined, deployTritonModel } as unknown as TritonModelDeploymentProvider;

        await expect(
          resolveDeploymentEndpoint(undefined, {
            ...baseInput,
            sourceModelId: "stabilityai/stable-diffusion-xl-base-1.0",
            runtimeTarget: "triton",
            explicitEndpointUrl: undefined,
            tritonBackend: "vllm",
            tritonProvider,
            integrationFetcher: fetcherReturning("text-to-image")
          })
        ).rejects.toThrow(/image\/video-generation model.*"vllm".*cannot serve it/u);
        expect(deployTritonModel).not.toHaveBeenCalled();
      });

      const visionInput = {
        ...baseInput,
        modelId: "federis-qwen2-vl",
        sourceModelId: "Qwen/Qwen2-VL-2B-Instruct",
        gpuConfig: "1x NVIDIA A10G (24GB)",
        tensorParallelSize: 1,
        contextLength: 4096,
        runtimeTarget: "triton" as const,
        explicitEndpointUrl: undefined,
        inputModalities: ["text", "image"] as Array<"text" | "image">
      };
      const readyTriton = () => {
        const deployTritonModel = vi
          .fn()
          .mockResolvedValue({ endpointUrl: "http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl" });
        return { deployTritonModel, tritonProvider: { k8sClient: undefined, deployTritonModel } as unknown as TritonModelDeploymentProvider };
      };

      it("rejects declared image input on the pytorch backend, before any deploy is attempted", async () => {
        const { deployTritonModel, tritonProvider } = readyTriton();
        await expect(
          resolveDeploymentEndpoint(undefined, {
            ...visionInput,
            tritonBackend: "pytorch",
            tritonProvider,
            integrationFetcher: fetcherReturning("image-text-to-text")
          })
        ).rejects.toThrow(/"pytorch" Triton backend can't take image input — deploy .* on the "vllm" backend/u);
        expect(deployTritonModel).not.toHaveBeenCalled();
      });

      it("rejects a vision model on the pytorch_diffusion backend: it writes text, the backend renders images", async () => {
        const { deployTritonModel, tritonProvider } = readyTriton();
        await expect(
          resolveDeploymentEndpoint(undefined, {
            ...visionInput,
            tritonBackend: "pytorch_diffusion",
            tritonProvider,
            integrationFetcher: fetcherReturning("image-text-to-text")
          })
        ).rejects.toThrow(/text-generation model.*"pytorch_diffusion" backend cannot serve it/u);
        expect(deployTritonModel).not.toHaveBeenCalled();
      });

      it("deploys an image-to-image model declaring image input on the pytorch_diffusion backend (reference-image edits)", async () => {
        const { deployTritonModel, tritonProvider } = readyTriton();
        await resolveDeploymentEndpoint(undefined, {
          ...visionInput,
          modelId: "federis-flux-klein",
          sourceModelId: "black-forest-labs/FLUX.2-klein-4B",
          tritonBackend: "pytorch_diffusion",
          tritonProvider,
          integrationFetcher: fetcherReturning("image-to-image")
        });
        expect(deployTritonModel).toHaveBeenCalledWith(expect.objectContaining({ tritonBackend: "pytorch_diffusion" }));
      });

      it("rejects a discovered vision model on the pytorch backend even when image input isn't declared", async () => {
        const { deployTritonModel, tritonProvider } = readyTriton();
        await expect(
          resolveDeploymentEndpoint(undefined, {
            ...visionInput,
            inputModalities: ["text"],
            tritonBackend: "pytorch",
            tritonProvider,
            integrationFetcher: fetcherReturning("image-text-to-text")
          })
        ).rejects.toThrow(/discovered as a vision model.*"vllm" backend/u);
        expect(deployTritonModel).not.toHaveBeenCalled();
      });

      it("deploys a vision model on the vllm backend with its image input and host-RAM sizing", async () => {
        const { deployTritonModel, tritonProvider } = readyTriton();
        const result = await resolveDeploymentEndpoint(undefined, {
          ...visionInput,
          tritonBackend: "vllm",
          tritonProvider,
          integrationFetcher: fetcherReturning("image-text-to-text")
        });
        expect(result.realDeploySucceeded).toBe(true);
        expect(deployTritonModel).toHaveBeenCalledWith(
          expect.objectContaining({
            tritonBackend: "vllm",
            inputModalities: ["text", "image"],
            // 2B weights (4) + base overhead (4) + Triton's multimodal
            // overhead (1: processor cache disabled in the backend).
            memoryGiB: 9,
            // GPU: 4 weights + 0.5 KV + 1.5 runtime + 1.5 vision profiling —
            // ~0.34 of an A10G, ~0.5 of a T4 once the backend divides it.
            gpuMemoryGiB: 7.5
          })
        );
      });

      it("proceeds when discovery is unreachable (fails open, same posture as the rest of capability discovery)", async () => {
        const deployTritonModel = vi
          .fn()
          .mockResolvedValue({ endpointUrl: "http://triton-model-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3b-finance" });
        const tritonProvider = { k8sClient: undefined, deployTritonModel } as unknown as TritonModelDeploymentProvider;
        const erroringFetcher = (vi.fn(async () => {
          throw new Error("network unreachable");
        }) as unknown) as typeof fetch;

        const result = await resolveDeploymentEndpoint(undefined, {
          ...baseInput,
          runtimeTarget: "triton",
          explicitEndpointUrl: undefined,
          tritonBackend: "pytorch_diffusion",
          tritonProvider,
          integrationFetcher: erroringFetcher
        });
        expect(result.realDeploySucceeded).toBe(true);
        expect(deployTritonModel).toHaveBeenCalled();
      });

      it("proceeds when HF metadata carries no positive evidence either way (no false positives on mere absence of evidence)", async () => {
        const deployTritonModel = vi
          .fn()
          .mockResolvedValue({ endpointUrl: "http://triton-model-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3b-finance" });
        const tritonProvider = { k8sClient: undefined, deployTritonModel } as unknown as TritonModelDeploymentProvider;
        const emptyFetcher = (vi.fn(async () => new Response("not found", { status: 404 })) as unknown) as typeof fetch;

        const result = await resolveDeploymentEndpoint(undefined, {
          ...baseInput,
          runtimeTarget: "triton",
          explicitEndpointUrl: undefined,
          tritonBackend: "pytorch_diffusion",
          tritonProvider,
          integrationFetcher: emptyFetcher
        });
        expect(result.realDeploySucceeded).toBe(true);
        expect(deployTritonModel).toHaveBeenCalled();
      });
    });
  });

  it.each(["mock", "external_openai", "external_anthropic"] as const)(
    "needs no infra for runtimeTarget %s — returns a guessed/default URL without calling the provider",
    async (runtimeTarget) => {
      const provider = { deployBaseModelFromHuggingFace: vi.fn() } as unknown as ModelDeploymentProvider;
      const result = await resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget, explicitEndpointUrl: undefined });
      expect(result.realDeploySucceeded).toBe(false);
      expect(provider.deployBaseModelFromHuggingFace).not.toHaveBeenCalled();
    }
  );

  it("propagates a real deploy failure instead of swallowing it", async () => {
    const provider = {
      deployBaseModelFromHuggingFace: vi.fn().mockRejectedValue(new Error("no matches for kind ScaledObject"))
    } as unknown as ModelDeploymentProvider;
    // No Hugging Face lookups from a unit test: the model's files are "not found".
    const integrationFetcher = vi.fn(async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    await expect(
      resolveDeploymentEndpoint(provider, { ...baseInput, runtimeTarget: "vllm", explicitEndpointUrl: undefined, integrationFetcher })
    ).rejects.toThrow(/no matches for kind ScaledObject/u);
  });
});
