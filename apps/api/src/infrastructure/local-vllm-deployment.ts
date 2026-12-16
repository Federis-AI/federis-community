import { createServer } from "node:net";

import type { ApprovedModelRecord } from "@federis/contracts";

/**
 * Model Factory's vLLM deploy target on a machine without Kubernetes (the
 * local stack): the model is served by this machine's vLLM runtime
 * (scripts/local/run-vllm-runtime.sh — vLLM-Metal on Apple Silicon, the vLLM
 * image elsewhere), one server per model on its own localhost port, started
 * and stopped by local GPU scheduling (local-gpu-scheduling.ts), which
 * recognises a vLLM model by its localhost endpoint. Selected when
 * FEDERIS_MODEL_DEPLOYMENT_MODE isn't "kubernetes" and local GPU scheduling
 * is enabled — the clusters' path is unchanged.
 */
export type LocalVllmAssignment = {
  endpointUrl: string;
  /** The local GPU scheduling deployment key for this server. */
  deployment: string;
  port: number;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FIRST_PORT = 8000;
const LAST_PORT = 8099;

const localVllmPort = (model: Pick<ApprovedModelRecord, "runtimeTarget" | "endpointUrl">): number | undefined => {
  if (model.runtimeTarget !== "vllm" || !model.endpointUrl) return undefined;
  try {
    const url = new URL(model.endpointUrl);
    return LOCAL_HOSTS.has(url.hostname) ? Number(url.port || 80) : undefined;
  } catch {
    return undefined;
  }
};

/** Whether nothing listens on this port on this machine. */
export const portIsFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });

// vLLM-Metal's GPU memory beyond weights and KV cache (MLX activations,
// profiling at max_num_batched_tokens 2048), measured on an M3 Pro: a 3.6
// GiB reservation left 0.41 GiB of KV cache next to 1.33 GiB of weights.
const METAL_RUNTIME_GIB = 1.9;

export class LocalVllmDeploymentTarget {
  /** GPU memory the local runtime needs beyond weights and KV cache; undefined = the CUDA default. */
  readonly runtimeGiB: number | undefined = process.platform === "darwin" && process.arch === "arm64" ? METAL_RUNTIME_GIB : undefined;

  constructor(
    private readonly options: {
      catalog: () => Promise<Array<Pick<ApprovedModelRecord, "id" | "runtimeTarget" | "endpointUrl">>>;
      isPortFree?: (port: number) => Promise<boolean>;
    }
  ) {}

  /**
   * The model's localhost endpoint: its existing port on a redeploy, else
   * the first port no other local vLLM model is registered on and nothing
   * is listening on.
   */
  async assign(modelId: string): Promise<LocalVllmAssignment> {
    const catalog = await this.options.catalog();
    const own = catalog.find((model) => model.id === modelId);
    const ownPort = own ? localVllmPort(own) : undefined;
    const taken = new Set(catalog.filter((model) => model.id !== modelId).map(localVllmPort).filter((port): port is number => port !== undefined));
    const isFree = this.options.isPortFree ?? portIsFree;
    let port = ownPort;
    for (let candidate = FIRST_PORT; port === undefined && candidate <= LAST_PORT; candidate += 1) {
      if (!taken.has(candidate) && (await isFree(candidate))) port = candidate;
    }
    if (port === undefined) throw new Error(`No free local port for a vLLM server in ${FIRST_PORT}–${LAST_PORT}.`);
    return { endpointUrl: `http://localhost:${port}/v1`, deployment: `vllm:localhost:${port}`, port };
  }
}
