// Deploying a model on Ollama (an external engine the platform integrates
// with over its HTTP API, not a bundled component): make sure the model is
// present — pulled through Ollama's own /api/pull when it isn't — read what
// it can do from Ollama itself (/api/show "capabilities"), and register its
// OpenAI-compatible endpoint, `<ollama>/v1`, which the platform's vLLM /
// OpenAI-compatible client calls as `<endpoint>/chat/completions`.
//
// The gateway calls a model with its own endpoint by its catalog id (a
// per-model vLLM deploy runs `--served-model-name <catalog id>`), so the
// model is also served under that name here: Ollama's /api/create makes
// that name from the model — the same weights and defaults, nothing
// downloaded — with the deployment's context length (num_ctx), as vLLM's
// --max-model-len does. Without it Ollama loads a model at its full
// trained context (131072 for gemma4), gigabytes more memory per model.
//
// Previously an Ollama deploy recorded `http://localhost:11434` (no /v1 —
// every chat call 404'd) as "SUCCEEDED" without touching Ollama at all.

import { fetchAdminEndpoint } from "./admin-endpoint-fetch.js";

export type OllamaCapabilities = {
  /** Ollama's own list, e.g. ["completion", "vision", "tools"] or ["embedding"]. */
  capabilities: string[];
  inputModalities: Array<"text" | "image">;
  task: "generate" | "embed";
};

export type OllamaDeployment = OllamaCapabilities & { endpointUrl: string; pulled: boolean; licenseTexts: string[] };

/** The license text(s) a model ships with, from Ollama's /api/show (one string, or several). */
export const licenseTextsOf = (license: unknown): string[] =>
  typeof license === "string" ? [license] : Array.isArray(license) ? license.filter((text): text is string => typeof text === "string") : [];

type EgressCheck = { check(url: string): { allowed: boolean; reason: string } };

export class OllamaDeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OllamaDeploymentError";
  }
}

/** Ollama's base address from any of its URLs: `…/`, `…/v1`, `…/v1/chat/completions`, `…/api/…`. */
export const ollamaBaseUrl = (url: string): string => {
  let trimmed = url.trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  for (const marker of ["/v1/", "/api/"]) {
    const idx = trimmed.indexOf(marker);
    if (idx !== -1) return trimmed.slice(0, idx);
  }
  if (trimmed.endsWith("/v1") || trimmed.endsWith("/api")) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
};

/** Serve `model` under `servedAs` too, with its context length. */
const serveAs = async (
  base: string,
  model: string,
  servedAs: string | undefined,
  contextLength: number | undefined,
  fetcher: typeof fetch
): Promise<{ ok: boolean; detail?: string }> => {
  if (!servedAs || servedAs === model) return { ok: true };
  const response = await fetchAdminEndpoint(`${base}/api/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: servedAs,
      from: model,
      ...(contextLength ? { parameters: { num_ctx: contextLength } } : {}),
      stream: false
    }),
    signal: AbortSignal.timeout(60_000)
  }, fetcher);
  if (response.ok) {
    await response.body?.cancel();
    return { ok: true };
  }
  const detail = ((await response.json().catch(() => ({}))) as { error?: string }).error;
  return { ok: false, detail: detail ?? `HTTP ${response.status}` };
};

/** A model's capabilities as the platform declares them. */
export const capabilitiesFromOllama = (capabilities: string[]): OllamaCapabilities => ({
  capabilities,
  inputModalities: capabilities.includes("vision") ? ["text", "image"] : ["text"],
  task: capabilities.includes("embedding") && !capabilities.includes("completion") ? "embed" : "generate"
});

/**
 * An Ollama model that's already there, registered by its address: the
 * platform's endpoint for it, and its capabilities when Ollama answers
 * (undefined otherwise — the operator's declaration then stands).
 */
export const registerOllamaEndpoint = async (input: {
  model: string;
  endpointUrl: string;
  /** The name the gateway calls it by — the platform's model id. */
  servedAs?: string;
  /** The deployment's context length (Ollama's num_ctx). */
  contextLength?: number;
  fetcher?: typeof fetch;
  egressPolicyEngine?: EgressCheck;
}): Promise<{ endpointUrl: string; capabilities?: OllamaCapabilities; licenseTexts?: string[] }> => {
  const base = ollamaBaseUrl(input.endpointUrl);
  if (input.egressPolicyEngine && !input.egressPolicyEngine.check(base).allowed) return { endpointUrl: `${base}/v1` };
  try {
    const response = await fetchAdminEndpoint(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: input.model }),
      signal: AbortSignal.timeout(10_000)
    }, input.fetcher);
    if (!response.ok) {
      await response.body?.cancel();
      return { endpointUrl: `${base}/v1` };
    }
    const info = (await response.json()) as { capabilities?: unknown; license?: unknown };
    const capabilities = Array.isArray(info.capabilities) ? info.capabilities.filter((c): c is string => typeof c === "string") : [];
    await serveAs(base, input.model, input.servedAs, input.contextLength, input.fetcher ?? fetch).catch(() => undefined);
    return {
      endpointUrl: `${base}/v1`,
      licenseTexts: licenseTextsOf(info.license),
      ...(capabilities.length > 0 ? { capabilities: capabilitiesFromOllama(capabilities) } : {})
    };
  } catch {
    return { endpointUrl: `${base}/v1` };
  }
};

export const deployOllamaModel = async (input: {
  model: string;
  ollamaUrl: string;
  /** The name the gateway calls it by — the platform's model id. */
  servedAs?: string;
  /** The deployment's context length (Ollama's num_ctx). */
  contextLength?: number;
  fetcher?: typeof fetch;
  egressPolicyEngine?: EgressCheck;
  /** A pull downloads the model (gigabytes); allowed this long. */
  pullTimeoutMs?: number;
}): Promise<OllamaDeployment> => {
  const base = ollamaBaseUrl(input.ollamaUrl);
  const fetcher = input.fetcher ?? fetch;
  const egress = input.egressPolicyEngine?.check(base);
  if (egress && !egress.allowed) {
    throw new OllamaDeploymentError(`Ollama at ${base} is blocked by egress policy: ${egress.reason}`);
  }
  const call = async (path: string, init: RequestInit, timeoutMs: number): Promise<Response> => {
    try {
      return await fetchAdminEndpoint(`${base}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) }, fetcher);
    } catch (error) {
      throw new OllamaDeploymentError(
        `Ollama is not reachable at ${base} (${error instanceof Error ? error.message : String(error)}). Start it (ollama serve) or set FEDERIS_OLLAMA_URL.`
      );
    }
  };
  const show = () =>
    call("/api/show", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: input.model }) }, 15_000);

  let pulled = false;
  let shown = await show();
  if (shown.status === 404) {
    const pull = await call(
      "/api/pull",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: input.model, stream: false }) },
      input.pullTimeoutMs ?? 60 * 60_000
    );
    const result = (await pull.json().catch(() => ({}))) as { status?: string; error?: string };
    if (!pull.ok || result.status !== "success") {
      throw new OllamaDeploymentError(`Ollama could not pull "${input.model}": ${result.error ?? `HTTP ${pull.status}`}.`);
    }
    pulled = true;
    shown = await show();
  }
  if (!shown.ok) {
    const detail = ((await shown.json().catch(() => ({}))) as { error?: string }).error;
    throw new OllamaDeploymentError(`Ollama has no model "${input.model}": ${detail ?? `HTTP ${shown.status}`}.`);
  }
  const info = (await shown.json()) as { capabilities?: unknown; license?: unknown };
  const capabilities = Array.isArray(info.capabilities) ? info.capabilities.filter((c): c is string => typeof c === "string") : [];
  const served = await serveAs(base, input.model, input.servedAs, input.contextLength, fetcher).catch((error: unknown) => ({
    ok: false,
    detail: error instanceof Error ? error.message : String(error)
  }));
  if (!served.ok) {
    throw new OllamaDeploymentError(`Ollama could not serve "${input.model}" as "${input.servedAs}": ${served.detail}.`);
  }
  return { endpointUrl: `${base}/v1`, pulled, licenseTexts: licenseTextsOf(info.license), ...capabilitiesFromOllama(capabilities) };
};
