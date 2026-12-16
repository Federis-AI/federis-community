import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { K8sClient } from "../src/infrastructure/k8s-client.js";
import { perceptionImageFor, TritonModelDeploymentProvider, TritonDeploymentError } from "../src/infrastructure/triton-deployment-provider.js";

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
      // waitForServedPodReady (k8s-serving-helpers.ts, shared with
      // ModelDeploymentProvider) polls this exact GET .../pods path after
      // the Deployment/Service/ScaledObject are created.
      if (req.method === "GET" && path.startsWith("/api/v1/namespaces/") && path.includes("/pods")) {
        res.writeHead(200).end(JSON.stringify({
          items: [{ status: { phase: "Running", containerStatuses: [{ ready: true }] } }]
        }));
        return;
      }
      res.writeHead(201).end(JSON.stringify(body ?? {}));
    });
  });
  const port = await listenLoopback(server);
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

// Extracts and parses the config-writer initContainer's real written file
// content out of the Deployment POST body — same shell-heredoc convention
// model-deployment-provider.ts's fetch-weights initContainer already uses,
// just verifying it here instead of trusting it blindly.
function extractHeredocContent(command: string, filePath: string): string {
  const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`cat > ${escaped} << 'EOF'\\n([\\s\\S]*?)\\nEOF`, "u").exec(command);
  if (!match) throw new Error(`Could not find heredoc content for ${filePath} in: ${command}`);
  return match[1]!;
}

describe("TritonModelDeploymentProvider", () => {
  let api: Awaited<ReturnType<typeof startFakeK8sApi>>;
  let provider: TritonModelDeploymentProvider;

  beforeEach(async () => {
    api = await startFakeK8sApi();
    provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));
  });

  afterEach(async () => {
    await closeServer(api.server);
  });

  describe("deployTritonModel", () => {
    it("writes a real config.pbtxt with the vllm flavor's lora_name input, and returns a real /v2/models endpoint", async () => {
      const result = await provider.deployTritonModel({
        modelId: "federis-qwen2-vl",
        sourceModelId: "Qwen/Qwen2-VL-7B-Instruct",
        tritonBackend: "vllm",
        cpuCores: 4,
        memoryGiB: 24,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });

      expect(result.endpointUrl).toBe(
        "http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl"
      );

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as {
        spec: { template: { spec: { initContainers: Array<{ name: string; command: string[] }>; containers: Array<{ name: string; env: Array<{ name: string; value?: string }> }> } } };
      };
      const configWriter = body.spec.template.spec.initContainers.find((c) => c.name === "config-writer")!;
      const command = configWriter.command[configWriter.command.length - 1]!;

      const configPbtxt = extractHeredocContent(command, "/models/federis-qwen2-vl/config.pbtxt");
      expect(configPbtxt).toContain('name: "federis-qwen2-vl"');
      expect(configPbtxt).toContain('backend: "python"');
      expect(configPbtxt).toContain('name: "lora_name"');
      // Chat messages (system + user) so the backend can apply the model's
      // own chat template the way vLLM's OpenAI server does.
      expect(configPbtxt).toContain('{ name: "messages", data_type: TYPE_STRING, dims: [ 1 ], optional: true }');
      // Constrained decoding (vLLM structured outputs) — vllm backend only.
      expect(configPbtxt).toContain('{ name: "json_schema", data_type: TYPE_STRING, dims: [ 1 ], optional: true }');
      expect(configPbtxt).toContain("KIND_GPU");
      // Unbatched: `dims: [ 1 ]` must be the full request shape. The gateway
      // (triton-protocol.ts) sends shape [1] and every backend reads
      // as_numpy()[0] as a scalar; a non-zero max_batch_size makes Triton
      // demand [-1,1] and reject every request with HTTP 400.
      expect(configPbtxt).toContain("max_batch_size: 0");

      const modelConfigJson = extractHeredocContent(command, "/models/federis-qwen2-vl/1/model_config.json");
      const modelConfig = JSON.parse(modelConfigJson);
      expect(modelConfig.source_model_id).toBe("Qwen/Qwen2-VL-7B-Instruct");
      expect(modelConfig.tensor_parallel_size).toBe(1);

      const tritonContainer = body.spec.template.spec.containers.find((c) => c.name === "triton")!;
      expect(tritonContainer.env.find((e) => e.name === "FEDERIS_TRITON_BACKEND")?.value).toBe("vllm");
      expect(tritonContainer.env.find((e) => e.name === "FEDERIS_MODEL_SLUG")?.value).toBe("federis-qwen2-vl");
    });

    it("names the Triton model after the catalog id, dots included, so its directory matches config.pbtxt and the served path", async () => {
      const { endpointUrl } = await provider.deployTritonModel({
        modelId: "federis-qwen3.5-4b",
        sourceModelId: "Qwen/Qwen3.5-4B",
        tritonBackend: "vllm",
        cpuCores: 2,
        memoryGiB: 12,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 4096
      });
      expect(endpointUrl).toBe("http://triton-model-federis-qwen3-5-4b.inference-services.svc.cluster.local:8000/v2/models/federis-qwen3.5-4b");
      const body = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!.body as {
        metadata: { name: string };
        spec: { template: { spec: { initContainers: Array<{ name: string; command: string[] }>; containers: Array<{ name: string; env: Array<{ name: string; value?: string }> }> } } };
      };
      expect(body.metadata.name).toBe("triton-model-federis-qwen3-5-4b");
      const command = body.spec.template.spec.initContainers.find((c) => c.name === "config-writer")!.command.at(-1)!;
      expect(extractHeredocContent(command, "/models/federis-qwen3.5-4b/config.pbtxt")).toContain('name: "federis-qwen3.5-4b"');
      const triton = body.spec.template.spec.containers.find((c) => c.name === "triton")!;
      expect(triton.env.find((e) => e.name === "FEDERIS_MODEL_SLUG")?.value).toBe("federis-qwen3.5-4b");
    });

    it("records image input in model_config.json and requests less CPU than its limit on a GPU pod", async () => {
      await provider.deployTritonModel({
        modelId: "federis-qwen2-vl-2b",
        sourceModelId: "Qwen/Qwen2-VL-2B-Instruct",
        tritonBackend: "vllm",
        cpuCores: 2,
        memoryGiB: 9,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 4096,
        inputModalities: ["text", "image"],
        gpuMemoryGiB: 7.5
      });
      const body = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!.body as {
        spec: { template: { spec: { initContainers: Array<{ name: string; command: string[] }>; containers: Array<{ name: string; resources: { requests: Record<string, string>; limits: Record<string, string> } }> } } };
      };
      const configWriter = body.spec.template.spec.initContainers.find((c) => c.name === "config-writer")!;
      const modelConfig = JSON.parse(
        extractHeredocContent(configWriter.command[configWriter.command.length - 1]!, "/models/federis-qwen2-vl-2b/1/model_config.json")
      );
      expect(modelConfig.input_modalities).toEqual(["text", "image"]);
      expect(modelConfig.gpu_memory_gib).toBe(7.5);
      const resources = body.spec.template.spec.containers.find((c) => c.name === "triton")!.resources;
      // A second model fits on a 4-vCPU GPU node shared by time-slicing.
      expect(resources.requests.cpu).toBe("1");
      expect(resources.limits.cpu).toBe("2");
      expect(resources.requests["nvidia.com/gpu"]).toBe("1");
      // Liveness waits for a slow first model load instead of killing it.
      const container = (body.spec.template.spec.containers as unknown as Array<{ name: string; startupProbe?: { failureThreshold: number; periodSeconds: number } }>).find((c) => c.name === "triton")!;
      expect(container.startupProbe).toMatchObject({ failureThreshold: 90, periodSeconds: 10 });
    });

    it("pins a GPU model to the node it was placed on, records its budget, and holds it at one replica", async () => {
      await provider.deployTritonModel({
        modelId: "federis-flux",
        sourceModelId: "black-forest-labs/FLUX.2-klein-4B",
        tritonBackend: "pytorch_diffusion",
        cpuCores: 2,
        memoryGiB: 7,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 4096,
        placement: { nodeName: "gpu-node-1", gpuMemoryGiB: 20.6 }
      });
      const deployment = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!.body as { metadata: { annotations: Record<string, string> }; spec: { template: { spec: { nodeSelector?: Record<string, string> } } } };
      expect(deployment.metadata.annotations).toMatchObject({ "federis.ai/model-id": "federis-flux", "federis.ai/gpu-memory-gib": "20.6" });
      expect(deployment.spec.template.spec.nodeSelector).toEqual({ "kubernetes.io/hostname": "gpu-node-1" });
      const scaledObject = api.requests.find((r) => r.method === "POST" && r.path.endsWith("/scaledobjects"))!.body as {
        spec: { minReplicaCount: number; maxReplicaCount: number };
      };
      // A second replica would need a second copy of the weights in GPU memory.
      expect(scaledObject.spec).toMatchObject({ minReplicaCount: 1, maxReplicaCount: 1 });
    });

    it("defaults model_config.json input_modalities to text", async () => {
      await provider.deployTritonModel({
        modelId: "federis-text",
        sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
        tritonBackend: "vllm",
        cpuCores: 2,
        memoryGiB: 6,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 4096
      });
      const body = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!.body as { spec: { template: { spec: { initContainers: Array<{ name: string; command: string[] }> } } } };
      const configWriter = body.spec.template.spec.initContainers.find((c) => c.name === "config-writer")!;
      const modelConfig = JSON.parse(
        extractHeredocContent(configWriter.command[configWriter.command.length - 1]!, "/models/federis-text/1/model_config.json")
      );
      expect(modelConfig.input_modalities).toEqual(["text"]);
      expect(modelConfig.gpu_memory_gib).toBeUndefined();
    });

    it("omits lora_name from config.pbtxt for the pytorch (text) backend", async () => {
      await provider.deployTritonModel({
        modelId: "federis-text-model",
        sourceModelId: "meta-llama/Llama-3.2-3B-Instruct",
        tritonBackend: "pytorch",
        cpuCores: 4,
        memoryGiB: 16,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as { spec: { template: { spec: { initContainers: Array<{ command: string[] }> } } } };
      const command = body.spec.template.spec.initContainers[0]!.command[2]!;
      const configPbtxt = extractHeredocContent(command, "/models/federis-text-model/config.pbtxt");
      expect(configPbtxt).not.toContain("lora_name");
      expect(configPbtxt).toContain('name: "stream"');
      expect(configPbtxt).toContain('name: "messages"');
      expect(configPbtxt).not.toContain('name: "json_schema"');
    });

    it("omits both stream and lora_name from config.pbtxt for the pytorch_diffusion backend", async () => {
      await provider.deployTritonModel({
        modelId: "federis-diffusion-model",
        sourceModelId: "stabilityai/stable-diffusion-xl-base-1.0",
        tritonBackend: "pytorch_diffusion",
        cpuCores: 4,
        memoryGiB: 24,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as { spec: { template: { spec: { initContainers: Array<{ command: string[] }> } } } };
      const command = body.spec.template.spec.initContainers[0]!.command[2]!;
      const configPbtxt = extractHeredocContent(command, "/models/federis-diffusion-model/config.pbtxt");
      expect(configPbtxt).not.toContain("lora_name");
      expect(configPbtxt).not.toContain('name: "stream"');
      expect(configPbtxt).not.toContain('name: "messages"');
      expect(configPbtxt).toContain('name: "text_input"');
      expect(configPbtxt).toContain('{ name: "reference_image", data_type: TYPE_STRING, dims: [ 1 ], optional: true }');
      expect(configPbtxt).toContain('{ name: "aspect_ratio", data_type: TYPE_STRING, dims: [ 1 ], optional: true }');
    });

    it("deploys an owlv2 detection model on the perception image with text_input only", async () => {
      await provider.deployTritonModel({
        modelId: "federis-owlv2",
        sourceModelId: "google/owlv2-base-patch16-ensemble",
        tritonBackend: "owlv2",
        cpuCores: 2,
        memoryGiB: 8,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 512
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as {
        spec: { template: { spec: { initContainers: Array<{ command: string[] }>; containers: Array<{ image: string; env: Array<{ name: string; value: string }> }> } } };
      };
      const container = body.spec.template.spec.containers[0]!;
      expect(container.image).toBe("registry.internal/federis-ai/federis-triton-serve-perception:latest");
      expect(container.env).toContainEqual({ name: "FEDERIS_TRITON_BACKEND", value: "owlv2" });
      const configPbtxt = extractHeredocContent(body.spec.template.spec.initContainers[0]!.command[2]!, "/models/federis-owlv2/config.pbtxt");
      expect(configPbtxt).toContain('name: "text_input"');
      expect(configPbtxt).not.toContain('name: "messages"');
      expect(configPbtxt).not.toContain('name: "temperature"');
    });

    it("names the perception image after the serving image, same registry and tag", () => {
      expect(perceptionImageFor("registry.federis.internal/federis-triton-serve:latest")).toBe("registry.federis.internal/federis-triton-serve-perception:latest");
      expect(perceptionImageFor("acr.io:5000/federis-ai/federis-triton-serve:triton-abc123")).toBe("acr.io:5000/federis-ai/federis-triton-serve-perception:triton-abc123");
      expect(perceptionImageFor("registry.internal/federis-ai/federis-triton-serve")).toBe("registry.internal/federis-ai/federis-triton-serve-perception");
    });

    it("omits the GPU toleration/runtimeClass and requests KIND_CPU when gpuCount is 0", async () => {
      await provider.deployTritonModel({
        modelId: "federis-cpu-model",
        sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
        tritonBackend: "pytorch",
        cpuCores: 4,
        memoryGiB: 8,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 4096
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as {
        spec: { template: { spec: { runtimeClassName?: string; tolerations?: unknown[]; initContainers: Array<{ command: string[] }> } } };
      };
      expect(body.spec.template.spec.runtimeClassName).toBeUndefined();
      expect(body.spec.template.spec.tolerations).toBeUndefined();
      const command = body.spec.template.spec.initContainers[0]!.command[2]!;
      const configPbtxt = extractHeredocContent(command, "/models/federis-cpu-model/config.pbtxt");
      expect(configPbtxt).toContain("KIND_CPU");
    });

    it("DeploymentContract.deployBaseModelFromHuggingFace defaults to the vllm Triton backend", async () => {
      await provider.deployBaseModelFromHuggingFace({
        modelId: "federis-default-vllm",
        sourceModelId: "meta-llama/Llama-3.2-3B-Instruct",
        cpuCores: 4,
        memoryGiB: 16,
        gpuCount: 1,
        tensorParallelSize: 1,
        contextLength: 8192
      });

      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as { spec: { template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string }> }> } } } };
      const env = body.spec.template.spec.containers[0]!.env;
      expect(env.find((e) => e.name === "FEDERIS_TRITON_BACKEND")?.value).toBe("vllm");
    });

    it("exposes grpc/metrics as additional named Service ports alongside the primary HTTP port", async () => {
      await provider.deployTritonModel({
        modelId: "federis-metrics-check",
        sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
        tritonBackend: "vllm",
        cpuCores: 4,
        memoryGiB: 8,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 4096
      });
      const serviceCreate = api.requests.find((r) => r.method === "POST" && r.path === "/api/v1/namespaces/inference-services/services")!;
      const body = serviceCreate.body as { spec: { ports: Array<{ name?: string; port: number }> } };
      expect(body.spec.ports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "primary", port: 8000 }),
          expect.objectContaining({ name: "grpc", port: 8001 }),
          expect.objectContaining({ name: "metrics", port: 8002 })
        ])
      );
    });

    it("includes gpu_count and source_model_revision in model_config.json, dynamically from the deploy input", async () => {
      await provider.deployTritonModel({
        modelId: "federis-revision-check",
        sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
        tritonBackend: "pytorch",
        cpuCores: 4,
        memoryGiB: 8,
        gpuCount: 2,
        tensorParallelSize: 2,
        contextLength: 4096,
        sourceModelRevision: "v3.1.0"
      });
      const deploymentCreate = api.requests.find(
        (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
      )!;
      const body = deploymentCreate.body as { spec: { template: { spec: { initContainers: Array<{ command: string[] }> } } } };
      const command = body.spec.template.spec.initContainers[0]!.command[2]!;
      const modelConfig = JSON.parse(extractHeredocContent(command, "/models/federis-revision-check/1/model_config.json"));
      expect(modelConfig.gpu_count).toBe(2);
      expect(modelConfig.source_model_revision).toBe("v3.1.0");
    });

    it("declares optional temperature/max_tokens input tensors for vllm and pytorch backends, but not pytorch_diffusion", async () => {
      for (const [backend, expectPresent] of [
        ["vllm", true],
        ["pytorch", true],
        ["pytorch_diffusion", false]
      ] as const) {
        api.requests.length = 0;
        await provider.deployTritonModel({
          modelId: `federis-gen-params-${backend.replace(/_/g, "-")}`,
          sourceModelId: "some-org/some-model",
          tritonBackend: backend,
          cpuCores: 4,
          memoryGiB: 8,
          gpuCount: 0,
          tensorParallelSize: 1,
          contextLength: 4096
        });
        const deploymentCreate = api.requests.find(
          (r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
        )!;
        const body = deploymentCreate.body as { spec: { template: { spec: { initContainers: Array<{ command: string[] }> } } } };
        const command = body.spec.template.spec.initContainers[0]!.command[2]!;
        const configPbtxt = extractHeredocContent(command, `/models/federis-gen-params-${backend.replace(/_/g, "-")}/config.pbtxt`);
        expect(configPbtxt.includes('name: "temperature"')).toBe(expectPresent);
        expect(configPbtxt.includes('name: "max_tokens"')).toBe(expectPresent);
      }
    });

    it("emits deploymentRequested/deploymentSubmitted/deploymentReady lifecycle events on success", async () => {
      const events: Array<{ event: string; meta: Record<string, unknown> }> = [];
      await provider.deployTritonModel({
        modelId: "federis-lifecycle-check",
        sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
        tritonBackend: "vllm",
        cpuCores: 4,
        memoryGiB: 8,
        gpuCount: 0,
        tensorParallelSize: 1,
        contextLength: 4096,
        onEvent: (event, meta) => events.push({ event, meta })
      });
      expect(events.map((e) => e.event)).toEqual(["deploymentRequested", "deploymentSubmitted", "deploymentReady"]);
      expect(events[0]!.meta).toMatchObject({ modelId: "federis-lifecycle-check", tritonBackend: "vllm" });
      expect(events[2]!.meta).toMatchObject({ endpointUrl: expect.stringContaining("federis-lifecycle-check") });
    });

    it("wraps a k8s API failure in a structured TritonDeploymentError with category K8S_DEPLOYMENT_FAILED and emits deploymentFailed", async () => {
      await closeServer(api.server);
      const failingServer = createServer((req, res) => {
        res.writeHead(500).end(JSON.stringify({ message: "internal server error" }));
      });
      const port = await listenLoopback(failingServer);
      const failingProvider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: `http://127.0.0.1:${port}`, bearerToken: "test-token" }));

      const events: Array<{ event: string; meta: Record<string, unknown> }> = [];
      try {
        await expect(
          failingProvider.deployTritonModel({
            modelId: "federis-failure-check",
            sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
            tritonBackend: "vllm",
            cpuCores: 4,
            memoryGiB: 8,
            gpuCount: 0,
            tensorParallelSize: 1,
            contextLength: 4096,
            onEvent: (event, meta) => events.push({ event, meta })
          })
        ).rejects.toMatchObject({ category: "K8S_DEPLOYMENT_FAILED" });
        await expect(
          failingProvider.deployTritonModel({
            modelId: "federis-failure-check-2",
            sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
            tritonBackend: "vllm",
            cpuCores: 4,
            memoryGiB: 8,
            gpuCount: 0,
            tensorParallelSize: 1,
            contextLength: 4096
          })
        ).rejects.toBeInstanceOf(TritonDeploymentError);
        expect(events.some((e) => e.event === "deploymentFailed" && e.meta["category"] === "K8S_DEPLOYMENT_FAILED")).toBe(true);
      } finally {
        await closeServer(failingServer);
      }
    });

    it("redeploy: a 409-conflict on an existing Deployment name replaces it wholesale (old resources deleted, new revision actually submitted) instead of failing outright", async () => {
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
              // Simulates "a Deployment with this name already exists" —
              // revision A was already deployed in an earlier, separate
              // call this fake server has no other memory of.
              res.writeHead(409).end(JSON.stringify({ message: "deployments.apps \"triton-model-federis-revision-redeploy\" already exists" }));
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
      const redeployProvider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: `http://127.0.0.1:${port}`, bearerToken: "test-token" }));

      try {
        const result = await redeployProvider.deployTritonModel({
          modelId: "federis-revision-redeploy",
          sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
          tritonBackend: "vllm",
          cpuCores: 4,
          memoryGiB: 8,
          gpuCount: 0,
          tensorParallelSize: 1,
          contextLength: 4096,
          sourceModelRevision: "v2.0.0"
        });

        expect(deploymentPostCount).toBe(2); // the 409'd attempt, then the real replace
        expect(result.endpointUrl).toContain("federis-revision-redeploy");

        // The old Deployment/Service/ScaledObject were actually deleted
        // between the two POST attempts — not left running alongside a
        // half-created new one.
        const deleteIndex = requests.findIndex((r) => r.method === "DELETE" && r.path.includes("deployments/triton-model-federis-revision-redeploy"));
        const firstPostIndex = requests.findIndex((r) => r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments");
        const secondPostIndex = requests.findIndex(
          (r, i) => i > firstPostIndex && r.method === "POST" && r.path === "/apis/apps/v1/namespaces/inference-services/deployments"
        );
        expect(deleteIndex).toBeGreaterThan(firstPostIndex);
        expect(secondPostIndex).toBeGreaterThan(deleteIndex);

        // "B is actually loaded" — the successful (second) POST really did
        // carry the new revision's config, not a stale/cached copy of A's.
        const secondPostBody = requests[secondPostIndex]!.body as {
          spec: { template: { spec: { initContainers: Array<{ command: string[] }> } } };
        };
        const command = secondPostBody.spec.template.spec.initContainers[0]!.command[2]!;
        expect(command).toContain('"source_model_revision":"v2.0.0"');
      } finally {
        await closeServer(redeployServer);
      }
    });
  });

  describe("removeBaseModelFromHuggingFace", () => {
    it("deletes the Deployment, Service, and ScaledObject under the triton-model- prefix", async () => {
      await provider.removeBaseModelFromHuggingFace("federis-qwen2-vl");
      const deleted = api.requests.filter((r) => r.method === "DELETE").map((r) => r.path);
      expect(deleted).toContain("/apis/apps/v1/namespaces/inference-services/deployments/triton-model-federis-qwen2-vl");
      expect(deleted).toContain("/api/v1/namespaces/inference-services/services/triton-model-federis-qwen2-vl");
      expect(deleted.some((p) => p.includes("scaledobjects/triton-model-federis-qwen2-vl"))).toBe(true);
    });
  });

  describe("attachStaticLoraModule", () => {
    async function startFakeK8sApiForLoraAttach(options: {
      tritonBackend: string;
      existingRegistry?: Array<{ name: string; path: string }>;
    }): Promise<{ server: Server; url: string; requests: Array<{ method: string; path: string; body: unknown }> }> {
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

          if (req.method === "GET" && path === "/apis/apps/v1/namespaces/inference-services/deployments/triton-model-federis-base-triton") {
            res.writeHead(200).end(JSON.stringify({
              spec: {
                template: {
                  metadata: {
                    annotations: options.existingRegistry
                      ? { "federis.ai/lora-registry": JSON.stringify(options.existingRegistry) }
                      : {}
                  },
                  spec: {
                    containers: [
                      { name: "triton", env: [{ name: "FEDERIS_TRITON_BACKEND", value: options.tritonBackend }] }
                    ]
                  }
                }
              }
            }));
            return;
          }

          if (req.method === "PATCH" && path === "/apis/apps/v1/namespaces/inference-services/deployments/triton-model-federis-base-triton") {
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

    it("rejects an empty loraName/loraPath before making any k8s API call, with category LORA_UNSUPPORTED", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach({ tritonBackend: "vllm" });
      provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await expect(
        provider.attachStaticLoraModule({ baseModelId: "federis-base-triton", loraName: "  ", loraPath: "/loras/x", artifactBucket: "b" })
      ).rejects.toMatchObject({ category: "LORA_UNSUPPORTED" });
      expect(api.requests.length).toBe(0);
    });

    it("rejects LoRA attachment against a pytorch (non-vllm) Triton backend with a clear error", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach({ tritonBackend: "pytorch" });
      provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await expect(
        provider.attachStaticLoraModule({
          baseModelId: "federis-base-triton",
          loraName: "my-finetune-v1",
          loraPath: "/loras/my-finetune-v1",
          artifactBucket: "federis-lora-adapters"
        })
      ).rejects.toThrow(/only implemented for the "vllm" Triton backend/u);
    });

    it("rejects LoRA attachment against a pytorch_diffusion Triton backend with a clear error", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach({ tritonBackend: "pytorch_diffusion" });
      provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await expect(
        provider.attachStaticLoraModule({
          baseModelId: "federis-base-triton",
          loraName: "my-finetune-v1",
          loraPath: "/loras/my-finetune-v1",
          artifactBucket: "federis-lora-adapters"
        })
      ).rejects.toThrow(/only implemented for the "vllm" Triton backend/u);
    });

    it("registers the adapter in the lora-registry annotation, preserving any already-attached adapter, then swaps the old pod for the new one", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach({
        tritonBackend: "vllm",
        existingRegistry: [{ name: "already-attached", path: "/loras/already-attached" }]
      });
      provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-triton",
        loraName: "my-finetune-v1",
        loraPath: "/loras/my-finetune-v1",
        artifactBucket: "federis-lora-adapters"
      });

      const patchRequest = api.requests.find((r) => r.method === "PATCH")!;
      const patchBody = patchRequest.body as {
        spec: { template: { metadata: { annotations: Record<string, string> } } };
      };
      const registry = JSON.parse(patchBody.spec.template.metadata.annotations["federis.ai/lora-registry"]!);
      expect(registry).toEqual(
        expect.arrayContaining([
          { name: "already-attached", path: "/loras/already-attached" },
          { name: "my-finetune-v1", path: "/loras/my-finetune-v1" }
        ])
      );
    });

    it("short-circuits (no patch) when re-attaching an adapter already registered at the same path against an already-healthy pod", async () => {
      await closeServer(api.server);
      api = await startFakeK8sApiForLoraAttach({
        tritonBackend: "vllm",
        existingRegistry: [{ name: "my-finetune-v1", path: "/loras/my-finetune-v1" }]
      });
      provider = new TritonModelDeploymentProvider(new K8sClient({ apiServerUrl: api.url, bearerToken: "test-token" }));

      await provider.attachStaticLoraModule({
        baseModelId: "federis-base-triton",
        loraName: "my-finetune-v1",
        loraPath: "/loras/my-finetune-v1",
        artifactBucket: "federis-lora-adapters"
      });

      expect(api.requests.some((r) => r.method === "PATCH")).toBe(false);
    });
  });
});
