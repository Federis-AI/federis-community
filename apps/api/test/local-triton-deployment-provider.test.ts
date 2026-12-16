import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LocalTritonDeploymentProvider } from "../src/infrastructure/local-triton-deployment-provider.js";

const setup = (respond: () => Response) => {
  const repositoryDir = mkdtempSync(join(tmpdir(), "federis-triton-repo-"));
  const backendsDir = mkdtempSync(join(tmpdir(), "federis-triton-backends-"));
  for (const backend of ["pytorch_text_backend", "pytorch_diffusion_backend"]) {
    mkdirSync(join(backendsDir, backend));
    writeFileSync(join(backendsDir, backend, "model.py"), `# ${backend}\n`);
  }
  const fetcher = vi.fn(async () => respond());
  const provider = new LocalTritonDeploymentProvider({ tritonUrl: "http://localhost:8010/", repositoryDir, backendsDir, fetcher: fetcher as unknown as typeof fetch });
  return { provider, repositoryDir, fetcher };
};

const input = {
  modelId: "federis-qwen-cpu",
  sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
  tritonBackend: "pytorch" as const,
  cpuCores: 4,
  memoryGiB: 4,
  gpuCount: 0,
  tensorParallelSize: 1,
  contextLength: 4096
};

describe("LocalTritonDeploymentProvider", () => {
  it("writes the model into the repository as the Kubernetes provider does, then loads it through Triton", async () => {
    const { provider, repositoryDir, fetcher } = setup(() => new Response("{}", { status: 200 }));
    const result = await provider.deployTritonModel(input);

    expect(result).toEqual({ endpointUrl: "http://localhost:8010/v2/models/federis-qwen-cpu" });
    const config = readFileSync(join(repositoryDir, "federis-qwen-cpu", "config.pbtxt"), "utf8");
    expect(config).toContain('name: "federis-qwen-cpu"');
    expect(config).toContain("kind: KIND_CPU");
    expect(JSON.parse(readFileSync(join(repositoryDir, "federis-qwen-cpu", "1", "model_config.json"), "utf8"))).toMatchObject({
      source_model_id: "Qwen/Qwen2.5-0.5B-Instruct",
      gpu_count: 0
    });
    expect(readFileSync(join(repositoryDir, "federis-qwen-cpu", "1", "model.py"), "utf8")).toContain("pytorch_text_backend");
    expect(fetcher).toHaveBeenCalledWith("http://localhost:8010/v2/repository/models/federis-qwen-cpu/load", expect.objectContaining({ method: "POST" }));
  });

  it("refuses the CUDA-only vllm backend and GPU profiles with the reason", async () => {
    const { provider, fetcher } = setup(() => new Response("{}"));
    await expect(provider.deployTritonModel({ ...input, tritonBackend: "vllm" })).rejects.toThrow(/needs an NVIDIA GPU \(CUDA\)/u);
    await expect(provider.deployTritonModel({ ...input, gpuCount: 1 })).rejects.toThrow(/no GPU.*CPU Fallback/u);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports Triton's own load error, and an unreachable server", async () => {
    const failing = setup(() => new Response(JSON.stringify({ error: "failed to load 'federis-qwen-cpu'" }), { status: 400 }));
    await expect(failing.provider.deployTritonModel(input)).rejects.toThrow(/Triton could not load federis-qwen-cpu: failed to load/u);
    const down = setup(() => {
      throw new Error("ECONNREFUSED");
    });
    await expect(down.provider.deployTritonModel(input)).rejects.toThrow(/not reachable.*FEDERIS_LOCAL_TRITON_URL/u);
  });
});
