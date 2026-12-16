import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { K8sClient } from "../src/infrastructure/k8s-client.js";
import { ModelDeploymentProvider, withLoraModuleAttached } from "../src/infrastructure/model-deployment-provider.js";

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startFakeK8sApi(): Promise<{ server: Server; url: string; requests: Array<{ method: string; path: string; body: unknown }> }> {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const path = req.url ?? "";
      requests.push({ method: req.method ?? "", path, body });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "DELETE") {
        res.writeHead(200).end(JSON.stringify({ status: "Success" }));
        return;
      }
      // waitForServedPodReady (added to applyServingResources this
      // session) polls this exact GET .../pods?labelSelector=... path
      // after creating the Deployment/Service/ScaledObject — this fake
      // server never answered it (falling into the generic branch below,
      // which echoes the POST body and returns `{}` for a bodyless GET),
      // so `pods.items[0]` crashed immediately. Answer with a single
      // already-Running, already-ready pod so the wait resolves on its
      // first poll instead of crashing or hanging for real minutes.
      if (req.method === "GET" && path.startsWith("/api/v1/namespaces/") && path.includes("/pods")) {
        res.writeHead(200).end(JSON.stringify({
          items: [
            {
              status: {
                phase: "Running",
                containerStatuses: [{ ready: true }]
              }
            }
          ]
        }));
        return;
      }
      res.writeHead(201).end(JSON.stringify(body ?? {}));
    });
  });
  const port = await listenLoopback(server);
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

describe("ModelDeploymentProvider", () => {
  let api: Awaited<ReturnType<typeof startFakeK8sApi>>;
  let provider: ModelDeploymentProvider;

  beforeEach(async () => {
    api = await startFakeK8sApi();
    provider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));
  });

  afterEach(async () => {
    await closeServer(api.server);
  });

  it("rejects a non-S3 artifact URI rather than silently no-op'ing", async () => {
    await expect(
      provider.deployMergedModel({
        modelId: "compliance-assistant",
        artifactUri: "https://example.com/artifact.tar.gz",
        cpuCores: 8,
        memoryGiB: 32,
        gpuCount: 1
      })
    ).rejects.toThrow(/Only s3:\/\/ artifact URIs/u);
  });

  it("deploys a real Deployment+Service+KEDA ScaledObject that downloads the trainer's artifact", async () => {
    const result = await provider.deployMergedModel({
      modelId: "compliance-assistant",
      artifactUri: "s3://private-ai-studio/models/compliance-assistant/1.0.0/artifact.tar.gz",
      cpuCores: 8,
      memoryGiB: 32,
      gpuCount: 1
    });
    expect(result.endpointUrl).toBe(
      "http://ai-studio-model-compliance-assistant.inference-services.svc.cluster.local:8000/v1"
    );

    const deploymentCreate = api.requests.find(
      (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
    )!;
    const initContainer = (
      deploymentCreate.body as {
        spec: {
          template: {
            spec: {
              initContainers: Array<{
                command: string[];
                env?: Array<{ name: string; valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } } }>;
              }>;
            };
          };
        };
      }
    ).spec.template.spec.initContainers[0];
    expect(initContainer?.command.join(" ")).toContain(
      "aws s3 cp s3://private-ai-studio/models/compliance-assistant/1.0.0/artifact.tar.gz"
    );
    // Real gap closed: this initContainer had no AWS credentials wired at
    // all before — on an Azure AKS pod, `aws s3 cp` would fail outright.
    const initAccessKey = initContainer?.env?.find((e) => e.name === "AWS_ACCESS_KEY_ID");
    expect(initAccessKey?.valueFrom?.secretKeyRef).toEqual({
      name: "federis-ai-studio-aws-credentials",
      key: "access-key-id",
      optional: true
    });
    const initSessionToken = initContainer?.env?.find((e) => e.name === "AWS_SESSION_TOKEN");
    expect(initSessionToken?.valueFrom?.secretKeyRef).toEqual({
      name: "federis-ai-studio-aws-credentials",
      key: "session-token",
      optional: true
    });

    expect(
      api.requests.some((r) => r.method === "POST" && r.path === "/api/v1/namespaces/inference-services/services")
    ).toBe(true);
    expect(
      api.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/apis/keda.sh/v1alpha1/namespaces/inference-services/scaledobjects"
      )
    ).toBe(true);
  });

  it("removes the Deployment, Service, and ScaledObject on removeMergedModel", async () => {
    await provider.removeMergedModel("compliance-assistant");
    const deletedPaths = api.requests.filter((r) => r.method === "DELETE").map((r) => r.path);
    expect(deletedPaths).toEqual(
      expect.arrayContaining([
        "/apis/keda.sh/v1alpha1/namespaces/inference-services/scaledobjects/ai-studio-model-compliance-assistant",
        "/api/v1/namespaces/inference-services/services/ai-studio-model-compliance-assistant",
        "/apis/apps/v1/namespaces/inference-services/deployments/ai-studio-model-compliance-assistant"
      ])
    );
  });

  // PRD gap: the Model Factory "Pull & Deploy" UI/route previously only
  // wrote a guessed catalog endpointUrl, never provisioning anything real —
  // this is the real path closing that, for runtimeTarget "vllm".
  describe("deployBaseModelFromHuggingFace", () => {
    it("deploys a real Deployment+Service+ScaledObject that pulls a real HF repo id directly, no S3 step", async () => {
      const result = await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-llama-3b-finance",
        sourceModelId: "meta-llama/Meta-Llama-3-8B-Instruct",
        cpuCores: 4,
        memoryGiB: 32,
        gpuCount: 2,
        tensorParallelSize: 2,
        contextLength: 16384,
        quantization: "awq"
      });
      expect(result.endpointUrl).toBe(
        "http://model-factory-federis-llama-3b-finance.inference-services.svc.cluster.local:8000/v1"
      );

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const spec = (
        deploymentCreate.body as {
          spec: {
            template: {
              spec: {
                initContainers?: unknown[];
                containers: Array<{ args: string[]; env: Array<{ name: string; valueFrom?: { secretKeyRef?: { name: string; key: string; optional: boolean } } }>; resources: { requests: Record<string, string> } }>;
              };
            };
          };
        }
      ).spec.template.spec;

      // No S3 fetch-weights initContainer for this path — vLLM pulls live.
      expect(spec.initContainers ?? []).toHaveLength(0);

      const container = spec.containers[0]!;
      expect(container.args).toEqual([
        "meta-llama/Meta-Llama-3-8B-Instruct",
        "--served-model-name", "federis-llama-3b-finance",
        "--tensor-parallel-size", "2",
        "--max-model-len", "16384",
        "--download-dir", "/models/cache",
        "--enable-lora",
        "--max-loras", "4",
        "--max-lora-rank", "64",
        "--quantization", "awq"
      ]);
      expect(container.resources.requests["nvidia.com/gpu"]).toBe("2");

      const hfTokenEnv = container.env.find((e) => e.name === "HF_TOKEN")!;
      expect(hfTokenEnv.valueFrom?.secretKeyRef).toEqual({ name: "vllm-hf-token", key: "token", optional: true });

      expect(
        api.requests.some((r) => r.method === "POST" && r.path === "/api/v1/namespaces/inference-services/services")
      ).toBe(true);
      expect(
        api.requests.some(
          (r) => r.method === "POST" && r.path === "/apis/keda.sh/v1alpha1/namespaces/inference-services/scaledobjects"
        )
      ).toBe(true);
    });

    it("launches vLLM with --runner pooling and omits LoRA flags for an embedding deploy", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-bge-embed",
        sourceModelId: "BAAI/bge-large-en-v1.5",
        cpuCores: 2,
        memoryGiB: 8,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 512,
        task: "embed"
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const container = (
        deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;

      expect(container.args).toEqual([
        "BAAI/bge-large-en-v1.5",
        "--served-model-name", "federis-bge-embed",
        "--tensor-parallel-size", "1",
        "--max-model-len", "512",
        "--download-dir", "/models/cache",
        "--runner", "pooling"
      ]);
      expect(container.args).not.toContain("--enable-lora");
    });

    it("caps concurrent sequences on a shared GPU share, and leaves an exclusive GPU at vLLM's defaults", async () => {
      const argsFor = async (placement: { nodeName: string; gpuMemoryGiB: number; sharedCardGiB?: number }) => {
        api.requests.length = 0;
        await provider.deployBaseModelFromHuggingFace({
          modelId: "federis-qwen-4b", sourceModelId: "Qwen/Qwen3.5-4B", cpuCores: 2, memoryGiB: 9, gpuCount: 1, tensorParallelSize: 1, contextLength: 8192, placement
        });
        const create = api.requests.find((r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments")!;
        return (create.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }).spec.template.spec.containers[0]!.args;
      };
      const shared = await argsFor({ nodeName: "gpu", gpuMemoryGiB: 14.4, sharedCardGiB: 22.5 });
      expect(shared.slice(shared.indexOf("--gpu-memory-utilization"), shared.indexOf("--gpu-memory-utilization") + 4)).toEqual([
        "--gpu-memory-utilization", "0.64", "--max-num-seqs", "32"
      ]);
      const exclusive = await argsFor({ nodeName: "gpu", gpuMemoryGiB: 14.4 });
      expect(exclusive).not.toContain("--max-num-seqs");
      expect(exclusive).not.toContain("--gpu-memory-utilization");
    });

    it("requests a CPU core per GPU shard and bursts to the limit, so models share a small GPU node", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-qwen-4b",
        sourceModelId: "Qwen/Qwen3.5-4B",
        cpuCores: 2,
        memoryGiB: 9,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });
      const create = api.requests.find((r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments")!;
      const resources = (create.body as { spec: { template: { spec: { containers: Array<{ resources: { requests: Record<string, string>; limits: Record<string, string> } }> } } } }).spec.template.spec.containers[0]!.resources;
      expect(resources.requests.cpu).toBe("1");
      expect(resources.limits.cpu).toBe("2");
      // Memory: its steady state requested, load headroom in the limit.
      expect(resources.requests.memory).toBe("6Gi");
      expect(resources.limits.memory).toBe("9Gi");
      expect(resources.requests["nvidia.com/gpu"]).toBe("1");
    });

    it("enables tool calling with the model's parser on a chat deploy, never on an embedding deploy", async () => {
      const argsOf = async (task?: "embed") => {
        api.requests.length = 0;
        await provider.deployBaseModelFromHuggingFace({
          modelId: task ? "federis-embed" : "federis-qwen-4b",
          sourceModelId: task ? "BAAI/bge-m3" : "Qwen/Qwen3.5-4B",
          cpuCores: 2,
          memoryGiB: 12,
          gpuCount: 1,
          tensorParallelSize: 1,
          contextLength: 8192,
          toolCallParser: "qwen3_coder",
          reasoningParser: "qwen3",
          chatTemplateKwargs: { enable_thinking: false },
          ...(task ? { task } : {})
        });
        const create = api.requests.find((r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments")!;
        return (create.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }).spec.template.spec.containers[0]!.args;
      };
      const chat = await argsOf();
      expect(chat.slice(chat.indexOf("--enable-auto-tool-choice"), chat.indexOf("--enable-auto-tool-choice") + 3)).toEqual([
        "--enable-auto-tool-choice", "--tool-call-parser", "qwen3_coder"
      ]);
      expect(chat.slice(chat.indexOf("--reasoning-parser"), chat.indexOf("--reasoning-parser") + 2)).toEqual(["--reasoning-parser", "qwen3"]);
      expect(await argsOf("embed")).not.toContain("--tool-call-parser");
      expect(await argsOf("embed")).not.toContain("--reasoning-parser");
      expect(chat.slice(chat.indexOf("--default-chat-template-kwargs"), chat.indexOf("--default-chat-template-kwargs") + 2)).toEqual([
        "--default-chat-template-kwargs", '{"enable_thinking":false}'
      ]);
    });

    it("adds --limit-mm-per-prompt and --trust-remote-code for a vision deploy, and keeps LoRA flags since it's still a generate/chat model", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-qwen2-vl",
        sourceModelId: "Qwen/Qwen2-VL-7B-Instruct",
        cpuCores: 4,
        memoryGiB: 24,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192,
        inputModalities: ["text", "image"]
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const container = (
        deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;

      expect(container.args).toContain("--limit-mm-per-prompt");
      expect(container.args[container.args.indexOf("--limit-mm-per-prompt") + 1]).toBe(JSON.stringify({ image: 4 }));
      expect(container.args).toContain("--trust-remote-code");
      expect(container.args).toContain("--enable-lora");
    });

    it("omits multimodal flags for a text-only deploy", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-text-only",
        sourceModelId: "Qwen/Qwen2.5-7B-Instruct",
        cpuCores: 4,
        memoryGiB: 16,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const container = (
        deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;

      expect(container.args).not.toContain("--limit-mm-per-prompt");
      expect(container.args).not.toContain("--trust-remote-code");
    });

    it("passes --embedding to the CPU-fallback (llama.cpp) path for an embedding deploy", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-cpu-embed",
        sourceModelId: "nomic-ai/nomic-embed-text-v1.5-GGUF",
        cpuCores: 2,
        memoryGiB: 8,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 512,
        task: "embed"
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const container = (
        deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;

      expect(container.args).toContain("--embedding");
    });

    it("serves an ordinary Hugging Face repo on CPU with vLLM's CPU build — no GPU, no LoRA, sized KV cache", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-gemma4-e2b",
        sourceModelId: "google/gemma-4-E2B-it",
        cpuEngine: "vllm_cpu",
        cpuKvCacheGiB: 1,
        cpuCores: 2,
        memoryGiB: 13,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 8192,
        inputModalities: ["text", "image"]
      });
      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const pod = (deploymentCreate.body as {
        spec: { template: { spec: { runtimeClassName?: string; volumes: Array<{ name: string }>; containers: Array<{ image: string; command?: string[]; args: string[]; env: Array<{ name: string; value?: string }>; resources: { limits: Record<string, string> } }> } } };
      }).spec.template.spec;
      const container = pod.containers[0]!;
      expect(container.image).toMatch(/vllm-cpu-release-repo:v0\.29\.0$/u);
      expect(container.command).toEqual(["vllm", "serve"]);
      expect(container.args.slice(0, 3)).toEqual(["google/gemma-4-E2B-it", "--served-model-name", "federis-gemma4-e2b"]);
      expect(container.args).toEqual(expect.arrayContaining(["--dtype", "bfloat16", "--limit-mm-per-prompt", "{\"image\":4}"]));
      expect(container.args).not.toContain("--enable-lora");
      expect(container.args).not.toContain("--tensor-parallel-size");
      expect(container.env).toContainEqual({ name: "VLLM_CPU_KVCACHE_SPACE", value: "1" });
      expect(container.resources.limits).toEqual({ cpu: "2", memory: "13Gi" });
      expect(pod.runtimeClassName).toBeUndefined();
      expect(pod.volumes.map((v) => v.name)).toEqual(["model-cache", "dshm"]);
    });

    it("keeps the weights in a persistent per-model cache, created before the Deployment, and recreates pods instead of rolling them", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-gemma4-e2b",
        sourceModelId: "google/gemma-4-E2B-it",
        cpuEngine: "vllm_cpu",
        cacheGiB: 20,
        cpuCores: 2,
        memoryGiB: 13,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 8192
      });
      const claimIndex = api.requests.findIndex(
        (r) => r.method === "POST" && r.path === "/api/v1/namespaces/inference-services/persistentvolumeclaims"
      );
      const deploymentIndex = api.requests.findIndex(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      );
      expect(claimIndex).toBeGreaterThanOrEqual(0);
      expect(claimIndex).toBeLessThan(deploymentIndex);
      const claim = api.requests[claimIndex]!.body as { metadata: { name: string }; spec: { accessModes: string[]; resources: { requests: { storage: string } } } };
      expect(claim.metadata.name).toBe("model-factory-federis-gemma4-e2b-model-cache");
      expect(claim.spec).toMatchObject({ accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "20Gi" } } });
      const deployment = api.requests[deploymentIndex]!.body as {
        spec: { strategy?: { type: string }; template: { spec: { volumes: Array<{ name: string; persistentVolumeClaim?: { claimName: string } }> } } };
      };
      expect(deployment.spec.strategy).toEqual({ type: "Recreate" });
      expect(deployment.spec.template.spec.volumes.find((v) => v.name === "model-cache")?.persistentVolumeClaim?.claimName).toBe(
        "model-factory-federis-gemma4-e2b-model-cache"
      );
    });

    it("honors a custom HF token secret name", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "custom-secret-model",
        sourceModelId: "org/some-model",
        cpuCores: 2,
        memoryGiB: 16,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192,
        hfTokenSecretName: "my-custom-hf-secret"
      });
      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const container = (
        deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; valueFrom?: { secretKeyRef?: { name: string } } }> }> } } } }
      ).spec.template.spec.containers[0]!;
      const hfTokenEnv = container.env.find((e) => e.name === "HF_TOKEN")!;
      expect(hfTokenEnv.valueFrom?.secretKeyRef?.name).toBe("my-custom-hf-secret");
    });

    it("redeploy: a 409-conflict on an existing Deployment name replaces it wholesale instead of failing outright (shared k8s-serving-helpers.ts fix, verified for the vLLM path too)", async () => {
      await closeServer(api.server);
      let deploymentPostCount = 0;
      const requests: Array<{ method: string; path: string; body: unknown }> = [];
      const redeployServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = raw ? JSON.parse(raw) : undefined;
          const path = req.url ?? "";
          requests.push({ method: req.method ?? "", path, body });
          res.setHeader("Content-Type", "application/json");
          if (req.method === "POST" && path === "/apis/apps/v1/namespaces/inference-services/deployments") {
            deploymentPostCount += 1;
            if (deploymentPostCount === 1) {
              res.writeHead(409).end(JSON.stringify({ message: "deployments.apps \"model-factory-federis-vllm-redeploy\" already exists" }));
              return;
            }
            res.writeHead(201).end(JSON.stringify(body ?? {}));
            return;
          }
          if (req.method === "DELETE") {
            res.writeHead(200).end(JSON.stringify({ status: "Success" }));
            return;
          }
          if (req.method === "GET" && path.startsWith("/api/v1/namespaces/") && path.includes("/pods")) {
            res.writeHead(200).end(JSON.stringify({ items: [{ status: { phase: "Running", containerStatuses: [{ ready: true }] } }] }));
            return;
          }
          res.writeHead(201).end(JSON.stringify(body ?? {}));
        });
      });
      const port = await listenLoopback(redeployServer);
      const redeployProvider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: `http://127.0.0.1:${port}`, bearerToken: "test-token" }));

      try {
        const result = await redeployProvider.deployBaseModelFromHuggingFace({
          modelId: "federis-vllm-redeploy",
          sourceModelId: "meta-llama/Llama-3.2-3B-Instruct",
          cpuCores: 4,
          memoryGiB: 16,
          gpuCount: 1,
          tensorParallelSize: 1,
          contextLength: 8192
        });

        expect(deploymentPostCount).toBe(2);
        expect(result.endpointUrl).toContain("federis-vllm-redeploy");
        const deleteIndex = requests.findIndex((r) => r.method === "DELETE" && r.path.includes("deployments/model-factory-federis-vllm-redeploy"));
        const firstPostIndex = requests.findIndex((r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments");
        const secondPostIndex = requests.findIndex(
          (r, i) => i > firstPostIndex && r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
        );
        expect(deleteIndex).toBeGreaterThan(firstPostIndex);
        expect(secondPostIndex).toBeGreaterThan(deleteIndex);
      } finally {
        await closeServer(redeployServer);
      }
    });
  });

  describe("removeBaseModelFromHuggingFace", () => {
    it("removes the Deployment, Service, and ScaledObject under the model-factory- prefix", async () => {
      await provider.removeBaseModelFromHuggingFace("federis-llama-3b-finance");
      const deletedPaths = api.requests.filter((r) => r.method === "DELETE").map((r) => r.path);
      expect(deletedPaths).toEqual(
        expect.arrayContaining([
          "/apis/keda.sh/v1alpha1/namespaces/inference-services/scaledobjects/model-factory-federis-llama-3b-finance",
          "/api/v1/namespaces/inference-services/services/model-factory-federis-llama-3b-finance",
          "/apis/apps/v1/namespaces/inference-services/deployments/model-factory-federis-llama-3b-finance"
        ])
      );
    });
  });

  // The static --lora-modules path replacing vLLM's dynamic
  // /v1/load_lora_adapter HTTP endpoint — see attachStaticLoraModule's own
  // doc comment for why (that endpoint is explicitly "ONLY for local
  // development" per vLLM's own startup log, and left a real deployment
  // crash-looping after one real use). Needs its own fake K8s server: the
  // shared one above answers every GET .../pods with a single nameless
  // already-ready pod, which can't distinguish "old" from "new" the way
  // this method's replacement-pod wait needs to.
  describe("attachStaticLoraModule", () => {
    async function startFakeK8sApiForLoraAttach(existingLoraModules: string[] = ["already-attached=/loras/already-attached"]): Promise<{
      server: Server;
      url: string;
      requests: Array<{ method: string; path: string; body: unknown }>;
    }> {
      const requests: Array<{ method: string; path: string; body: unknown }> = [];
      let patched = false;
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = raw ? JSON.parse(raw) : undefined;
          const path = req.url ?? "";
          requests.push({ method: req.method ?? "", path, body });
          res.setHeader("Content-Type", "application/json");

          if (req.method === "GET" && path === "/apis/apps/v1/namespaces/inference-services/deployments/model-factory-federis-base-vllm") {
            res.writeHead(200).end(JSON.stringify({
              spec: {
                template: {
                  spec: {
                    containers: [
                      {
                        name: "vllm",
                        args: [
                          "--model", "meta-llama/Llama-3.2-3B-Instruct",
                          "--served-model-name", "federis-base-vllm",
                          "--enable-lora", "--max-loras", "4", "--max-lora-rank", "64",
                          // Pre-existing adapter(s) — attaching a new one must
                          // preserve these, not silently drop them (unless
                          // eviction kicks in — see the eviction test below).
                          ...(existingLoraModules.length > 0 ? ["--lora-modules", ...existingLoraModules] : [])
                        ]
                      }
                    ]
                  }
                }
              }
            }));
            return;
          }

          if (req.method === "PATCH" && path === "/apis/apps/v1/namespaces/inference-services/deployments/model-factory-federis-base-vllm") {
            patched = true;
            res.writeHead(200).end(JSON.stringify({}));
            return;
          }

          if (req.method === "GET" && path.startsWith("/api/v1/namespaces/inference-services/pods")) {
            const items = patched
              ? [
                  { metadata: { name: "old-pod-1" }, status: { phase: "Running", containerStatuses: [{ ready: true }] } },
                  { metadata: { name: "new-pod-1" }, status: { phase: "Running", containerStatuses: [{ ready: true }] } }
                ]
              : [{ metadata: { name: "old-pod-1" }, status: { phase: "Running", containerStatuses: [{ ready: true }] } }];
            res.writeHead(200).end(JSON.stringify({ items }));
            return;
          }

          if (req.method === "DELETE") {
            res.writeHead(200).end(JSON.stringify({ status: "Success" }));
            return;
          }

          res.writeHead(201).end(JSON.stringify(body ?? {}));
        });
      });
      const port = await listenLoopback(server);
      return { server, url: `http://127.0.0.1:${port}`, requests };
    }

    it("registers the adapter as a static --lora-modules entry, preserving any already-attached adapter, then swaps the old pod for the new one", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach();
      provider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-vllm",
        loraName: "compliance-assistant",
        loraPath: "/loras/compliance-assistant",
        artifactBucket: "private-ai-studio"
      });

      const patch = api.requests.find(
        (r) => r.method === "PATCH" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments/model-factory-federis-base-vllm"
      )!;
      const patchSpec = (
        patch.body as {
          spec: {
            template: {
              spec: {
                volumes?: Array<{ name: string }>;
                initContainers?: Array<{ name: string; image: string; command: string[] }>;
                containers: Array<{ name: string; args: string[]; volumeMounts?: Array<{ name: string; mountPath: string }> }>;
              };
            };
          };
        }
      ).spec.template.spec;
      const container = patchSpec.containers[0]!;
      expect(container.name).toBe("vllm");
      const loraFlagIndex = container.args.indexOf("--lora-modules");
      expect(loraFlagIndex).toBeGreaterThanOrEqual(0);
      expect(container.args.slice(loraFlagIndex + 1)).toEqual(
        expect.arrayContaining(["already-attached=/loras/already-attached", "compliance-assistant=/loras/compliance-assistant"])
      );
      expect(container.volumeMounts).toEqual(expect.arrayContaining([{ name: "loras", mountPath: "/loras" }]));

      // The lora-sync init container is what actually gets the artifact
      // onto local disk before vLLM starts — without it, --lora-modules
      // points at a path nothing populated (confirmed live: vLLM
      // crash-loops trying to load a nonexistent adapter path). It must
      // sync BOTH the pre-existing and the newly-attached adapter, not
      // just the one just attached.
      expect(patchSpec.volumes).toEqual(expect.arrayContaining([{ name: "loras", emptyDir: {} }]));
      const initContainer = patchSpec.initContainers?.find((c) => c.name === "lora-sync");
      expect(initContainer).toBeDefined();
      expect(initContainer?.image).toBe("amazon/aws-cli:2.17.62");
      const syncScript = initContainer!.command.join(" ");
      expect(syncScript).toContain("s3://private-ai-studio/lora-adapters/already-attached/artifact.tar.gz");
      expect(syncScript).toContain("s3://private-ai-studio/lora-adapters/compliance-assistant/artifact.tar.gz");
      expect(syncScript).toContain("mkdir -p /loras/compliance-assistant");

      // The old pod is deleted only once the replacement exists — never both alive at once (this cluster's single GPU can't schedule two).
      const deletedPods = api.requests.filter((r) => r.method === "DELETE" && r.path.includes("/pods/")).map((r) => r.path);
      expect(deletedPods).toEqual(["/api/v1/namespaces/inference-services/pods/old-pod-1"]);
    });

    it("re-attaching the same lora name updates its path rather than duplicating the entry", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach();
      provider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-vllm",
        loraName: "already-attached",
        loraPath: "/loras/already-attached-v2",
        artifactBucket: "private-ai-studio"
      });

      const patch = api.requests.find((r) => r.method === "PATCH")!;
      const container = (
        patch.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;
      const loraFlagIndex = container.args.indexOf("--lora-modules");
      const entries = container.args.slice(loraFlagIndex + 1);
      expect(entries).toEqual(["already-attached=/loras/already-attached-v2"]);
    });

    // Confirmed live: re-clicking "Attach as LoRA" on a model already
    // serving via the same adapter name+path produces a byte-identical
    // Deployment patch — Kubernetes never creates a new pod for an
    // unchanged template, so the old (pre-fix) code waited the full
    // 10-minute timeout for a replacement pod that would never appear,
    // then failed with "did not become ready" even though the adapter
    // was already healthy and serving.
    it("is a no-op when the adapter is already registered at the same path and the pod is healthy", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach();
      provider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-vllm",
        loraName: "already-attached",
        loraPath: "/loras/already-attached",
        artifactBucket: "private-ai-studio"
      });

      expect(api.requests.some((r) => r.method === "PATCH")).toBe(false);
      expect(api.requests.some((r) => r.method === "DELETE")).toBe(false);
    });

    // Each fine-tune version now registers under its own version-scoped
    // loraName (ai-studio-serving.ts's deriveLoraRegistrationName), so
    // versions accumulate here across repeated attaches instead of one
    // always overwriting the same slot — exercised end-to-end (real
    // Deployment patch, not just the pure eviction function) with a
    // capacity-crossing attach.
    it("evicts the least-recently-attached adapter once --max-loras capacity would be exceeded", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach([
        "model-v1=/loras/model-v1",
        "model-v2=/loras/model-v2",
        "model-v3=/loras/model-v3",
        "model-v4=/loras/model-v4"
      ]);
      provider = new ModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-vllm",
        loraName: "model-v5",
        loraPath: "/loras/model-v5",
        artifactBucket: "private-ai-studio"
      });

      const patch = api.requests.find((r) => r.method === "PATCH")!;
      const container = (
        patch.body as { spec: { template: { spec: { containers: Array<{ args: string[] }> } } } }
      ).spec.template.spec.containers[0]!;
      const loraFlagIndex = container.args.indexOf("--lora-modules");
      const entries = container.args.slice(loraFlagIndex + 1);

      // v1 was the oldest (least-recently-attached) and must be evicted;
      // v2-v4 (still within capacity) and the newly-attached v5 remain.
      expect(entries).toHaveLength(4);
      expect(entries).not.toContain("model-v1=/loras/model-v1");
      expect(entries).toEqual(
        expect.arrayContaining(["model-v2=/loras/model-v2", "model-v3=/loras/model-v3", "model-v4=/loras/model-v4", "model-v5=/loras/model-v5"])
      );
    });
  });
});

describe("withLoraModuleAttached", () => {
  it("inserts a new entry and preserves existing ones under capacity", () => {
    const existing = new Map([["a", "/loras/a"]]);
    const result = withLoraModuleAttached(existing, "b", "/loras/b", 4);
    expect([...result.entries()]).toEqual([
      ["a", "/loras/a"],
      ["b", "/loras/b"]
    ]);
  });

  it("evicts the least-recently-attached entry once capacity is exceeded", () => {
    const existing = new Map([
      ["v1", "/loras/v1"],
      ["v2", "/loras/v2"],
      ["v3", "/loras/v3"],
      ["v4", "/loras/v4"]
    ]);
    const result = withLoraModuleAttached(existing, "v5", "/loras/v5", 4);
    expect(result.has("v1")).toBe(false);
    expect([...result.keys()]).toEqual(["v2", "v3", "v4", "v5"]);
  });

  it("re-attaching an existing entry moves it to most-recently-attached instead of being evicted next", () => {
    const existing = new Map([
      ["v1", "/loras/v1"],
      ["v2", "/loras/v2"],
      ["v3", "/loras/v3"],
      ["v4", "/loras/v4"]
    ]);
    // v1 re-attached at a different path (content changed) — must move to
    // the end (most-recently-attached), not stay at its original position.
    const afterReattach = withLoraModuleAttached(existing, "v1", "/loras/v1-refreshed", 4);
    expect([...afterReattach.keys()]).toEqual(["v2", "v3", "v4", "v1"]);

    // A new v5 now correctly evicts v2 (the real oldest), not v1.
    const afterNewAttach = withLoraModuleAttached(afterReattach, "v5", "/loras/v5", 4);
    expect(afterNewAttach.has("v2")).toBe(false);
    expect([...afterNewAttach.keys()]).toEqual(["v3", "v4", "v1", "v5"]);
    expect(afterNewAttach.get("v1")).toBe("/loras/v1-refreshed");
  });
});
