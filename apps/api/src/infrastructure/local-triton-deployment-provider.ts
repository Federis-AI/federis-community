import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { slug } from "./model-deployment-provider.js";
import {
  buildConfigPbtxt,
  buildModelConfigJson,
  TritonDeploymentError,
  type DeployTritonModelInput,
  type TritonDeploymentTarget
} from "./triton-deployment-provider.js";

// Triton without Kubernetes: models are loaded into one running Triton
// server (a CPU Triton build) instead of one Deployment per model. The model is
// written into that server's model repository exactly as the Kubernetes
// provider's config-writer writes it — same config.pbtxt, same
// model_config.json, same backend model.py — and loaded through Triton's
// own model-control API (POST /v2/repository/models/<name>/load), which the
// server runs in explicit mode. Production's backends, on CPU: the vllm
// backend needs CUDA, so it's refused here with the reason.

export type LocalTritonOptions = {
  /** The Triton server, e.g. http://localhost:8010. */
  tritonUrl: string;
  /** Its model repository on this machine (mounted into the server at /models). */
  repositoryDir: string;
  /** Where each backend's model.py lives (FEDERIS_LOCAL_TRITON_BACKENDS_DIR). */
  backendsDir: string;
  fetcher?: typeof fetch;
  /** Loading downloads the model's weights inside the server first. */
  loadTimeoutMs?: number;
};

const BACKEND_DIRS: Record<DeployTritonModelInput["tritonBackend"], string> = {
  vllm: "vllm_backend",
  pytorch: "pytorch_text_backend",
  pytorch_diffusion: "pytorch_diffusion_backend",
  owlv2: "owlv2_backend",
  whisper: "whisper_backend"
};

export class LocalTritonDeploymentProvider implements TritonDeploymentTarget {
  constructor(private readonly options: LocalTritonOptions) {}

  async deployTritonModel(input: DeployTritonModelInput): Promise<{ endpointUrl: string }> {
    const refuse = (details: string, category: "UNSUPPORTED_BACKEND" | "UNSUPPORTED_CAPABILITY" = "UNSUPPORTED_CAPABILITY"): never => {
      throw new TritonDeploymentError({
        category,
        modelId: input.modelId,
        tritonBackend: input.tritonBackend,
        phase: "capability-validation",
        details
      });
    };
    if (input.tritonBackend === "vllm") {
      refuse('The local Triton runs on CPU and its "vllm" backend needs an NVIDIA GPU (CUDA). Deploy on the "pytorch" backend here, or use the vLLM engine directly.', "UNSUPPORTED_BACKEND");
    }
    if (input.gpuCount > 0) {
      refuse('The local Triton has no GPU. Choose the "CPU Fallback" hardware profile.');
    }

    const base = this.options.tritonUrl.replace(/\/+$/u, "");
    const fetcher = this.options.fetcher ?? fetch;
    const name = slug(input.modelId);
    input.onEvent?.("deploymentRequested", { modelId: input.modelId, target: "local-triton" });

    // The model repository entry, as the Kubernetes provider's config-writer writes it.
    const baseRepoDir = resolve(this.options.repositoryDir);
    const modelDir = resolve(baseRepoDir, name);
    if (!modelDir.startsWith(baseRepoDir + sep)) {
      refuse(`Invalid model repository path for "${input.modelId}".`);
    }
    const backendSrc = resolve(this.options.backendsDir, BACKEND_DIRS[input.tritonBackend], "model.py");
    await mkdir(join(modelDir, "1"), { recursive: true });
    await writeFile(join(modelDir, "config.pbtxt"), `${buildConfigPbtxt(input.modelId, input.tritonBackend, 0)}\n`);
    await writeFile(join(modelDir, "1", "model_config.json"), `${buildModelConfigJson({ ...input, gpuCount: 0 })}\n`);
    await copyFile(backendSrc, join(modelDir, "1", "model.py"));
    input.onEvent?.("deploymentSubmitted", { modelId: input.modelId, target: "local-triton" });

    let response: Response;
    try {
      response = await fetcher(`${base}/v2/repository/models/${encodeURIComponent(name)}/load`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(this.options.loadTimeoutMs ?? 30 * 60_000)
      });
    } catch (error) {
      throw new TritonDeploymentError({
        category: "TRITON_NOT_READY",
        modelId: input.modelId,
        tritonBackend: input.tritonBackend,
        phase: "deploy",
        details: `The local Triton at ${base} is not reachable (${error instanceof Error ? error.message : String(error)}). Start a Triton Inference Server there (FEDERIS_LOCAL_TRITON_URL) before deploying.`
      });
    }
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { error?: string }).error;
      input.onEvent?.("deploymentFailed", { modelId: input.modelId, target: "local-triton", detail });
      throw new TritonDeploymentError({
        category: "MODEL_LOAD_FAILED",
        modelId: input.modelId,
        tritonBackend: input.tritonBackend,
        phase: "deploy",
        details: `Triton could not load ${input.modelId}: ${detail ?? `HTTP ${response.status}`}`
      });
    }
    input.onEvent?.("deploymentReady", { modelId: input.modelId, target: "local-triton" });
    return { endpointUrl: `${base}/v2/models/${input.modelId}` };
  }
}
