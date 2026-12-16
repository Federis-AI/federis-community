import { rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import type { ApprovedModelRecord } from "@federis/contracts";

import { slug } from "./model-deployment-provider.js";
import { ollamaBaseUrl } from "./ollama-deployment.js";

// What purging a model removes from the engines that served it outside
// Kubernetes (Kubernetes resources are torn down by the purge route itself):
//
//   Ollama      — the model served under its catalog id (the copy the
//                 deploy made with /api/create). The model it was made
//                 from (e.g. "gemma4:e2b") stays: another deploy, or a
//                 person, may be using it, and it shares the same weights.
//   CPU Triton  — the model unloaded from the local Triton server and its
//                 directory removed from that server's model repository.
//
// Best effort, like the Kubernetes teardown: an engine that's down doesn't
// stop the purge; what was and wasn't removed is reported.

export type EngineTeardownOptions = {
  ollamaUrl?: string;
  localTriton?: { url: string; repositoryDir: string };
  fetcher?: typeof fetch;
};

export type EngineTeardownResult = { removed: string[]; failed: string[] };

export const tearDownEngineCopies = async (
  model: Pick<ApprovedModelRecord, "id" | "runtimeTarget" | "endpointUrl">,
  options: EngineTeardownOptions
): Promise<EngineTeardownResult> => {
  const result: EngineTeardownResult = { removed: [], failed: [] };
  const fetcher = options.fetcher ?? fetch;
  const endpoint = model.endpointUrl;
  if (!endpoint) return result;

  const onOllama =
    model.runtimeTarget === "ollama" || (options.ollamaUrl !== undefined && ollamaBaseUrl(endpoint) === ollamaBaseUrl(options.ollamaUrl));
  if (onOllama) {
    const base = ollamaBaseUrl(endpoint);
    try {
      const response = await fetcher(`${base}/api/delete`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model.id }),
        signal: AbortSignal.timeout(30_000)
      });
      // 404: Ollama doesn't have it (already removed) — nothing left to remove.
      if (response.ok || response.status === 404) result.removed.push(`Ollama model ${model.id} at ${base}`);
      else result.failed.push(`Ollama model ${model.id} at ${base}: HTTP ${response.status}`);
    } catch (error) {
      result.failed.push(`Ollama model ${model.id} at ${base}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const triton = options.localTriton;
  const tritonBase = triton?.url.replace(/\/+$/u, "");
  if (triton && tritonBase && endpoint.startsWith(`${tritonBase}/`)) {
    const name = slug(model.id);
    try {
      await fetcher(`${tritonBase}/v2/repository/models/${encodeURIComponent(name)}/unload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(60_000)
      });
    } catch {
      // A stopped server has nothing loaded; the repository entry still goes.
    }
    const repository = resolve(triton.repositoryDir);
    const modelDir = resolve(repository, name);
    const inside = relative(repository, modelDir);
    if (name && inside && !inside.startsWith("..") && inside === name) {
      try {
        await rm(join(repository, name), { recursive: true, force: true });
        result.removed.push(`Triton model ${name} in ${repository}`);
      } catch (error) {
        result.failed.push(`Triton model ${name} in ${repository}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return result;
};
