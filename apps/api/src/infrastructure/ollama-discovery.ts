import { capabilitiesFromOllama, licenseTextsOf, ollamaBaseUrl } from "./ollama-deployment.js";

// What an Ollama model can do, before it's deployed — for the deploy
// form's pre-fill (POST /api/admin/models/discover-capabilities), from the
// same evidence Ollama itself decides capabilities from:
//
//   Pulled already — Ollama's /api/show: its capabilities list, license
//   text and model_info (<arch>.context_length).
//
//   Not pulled — the model's manifest in the Ollama registry, without
//   downloading the weights: the license layer, a vision projector layer,
//   and the GGUF metadata at the start of the weights file (a ranged read
//   of its first 2 MiB), where Ollama reads <arch>.pooling_type (an
//   embedding model), <arch>.vision.* (accepts images) and
//   <arch>.context_length.
//
// Every registry request goes through the egress policy, hop by hop
// (blobs redirect to the registry's storage host); blocked or unreachable
// (an air-gapped install) is no evidence — the form stays manual.

export type OllamaDiscovery = {
  source: "ollama" | "ollama-registry" | "none";
  task?: "generate" | "embed";
  inputModalities: Array<"text" | "image">;
  /** Normalized license id(s), e.g. "apache-2.0", "llama3.1", "gemma"; "other" when unrecognized. */
  license?: string;
  contextLength?: number;
  evidence: string[];
};

type EgressCheck = { check(url: string): { allowed: boolean; reason: string } };
type Options = { ollamaUrl: string; registryUrl: string; fetcher?: typeof fetch; egressPolicyEngine?: EgressCheck; timeoutMs?: number };

const GGUF_HEAD_BYTES = 2 * 1024 * 1024;

// ── License ────────────────────────────────────────────────────────────────

/** A license text as a normalized id: the SPDX id for open licenses, the model family's license name otherwise. */
export const identifyLicense = (text: string): string => {
  if (/Apache License[\s\S]{0,40}Version 2\.0/iu.test(text)) return "apache-2.0";
  if (/^\s*MIT License/imu.test(text) || /Permission is hereby granted, free of charge/iu.test(text)) return "mit";
  if (/Redistribution and use in source and binary forms/iu.test(text)) return /Neither the name/iu.test(text) ? "bsd-3-clause" : "bsd-2-clause";
  const llama = /LLAMA\s+(\d+(?:\.\d+)?)\s+(?:COMMUNITY\s+)?LICENSE/iu.exec(text);
  if (llama) return `llama${llama[1]}`;
  if (/Gemma Terms of Use/iu.test(text)) return "gemma";
  return "other";
};

/** Several license texts (a model can carry more than one): their ids, joined — anything but a single open license needs review. */
export const licenseOf = (texts: string[]): string | undefined => {
  const ids = [...new Set(texts.filter((text) => text.trim()).map(identifyLicense))];
  return ids.length > 0 ? ids.join(" AND ") : undefined;
};

// ── GGUF metadata ─────────────────────────────────────────────────────────

type GgufValue = string | number | bigint | boolean | { array: number };

/**
 * The metadata key/values at the start of a GGUF file, as far as `bytes`
 * reaches (a ranged read) — architecture keys come before the tokenizer's
 * large arrays, so a couple of MiB holds them.
 */
export const readGgufMetadata = (bytes: Uint8Array): Map<string, GgufValue> => {
  const result = new Map<string, GgufValue>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 24 || new TextDecoder().decode(bytes.subarray(0, 4)) !== "GGUF") return result;
  let offset = 4 + 4 + 8; // magic, version, tensor count
  const need = (count: number) => {
    if (offset + count > bytes.byteLength) throw new RangeError("end of read");
  };
  const u64 = () => {
    need(8);
    const value = view.getBigUint64(offset, true);
    offset += 8;
    return value;
  };
  const str = () => {
    const length = Number(u64());
    need(length);
    const value = new TextDecoder().decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  const SCALAR: Record<number, [number, (at: number) => number | bigint | boolean]> = {
    0: [1, (at) => view.getUint8(at)],
    1: [1, (at) => view.getInt8(at)],
    2: [2, (at) => view.getUint16(at, true)],
    3: [2, (at) => view.getInt16(at, true)],
    4: [4, (at) => view.getUint32(at, true)],
    5: [4, (at) => view.getInt32(at, true)],
    6: [4, (at) => view.getFloat32(at, true)],
    7: [1, (at) => view.getUint8(at) !== 0],
    10: [8, (at) => view.getBigUint64(at, true)],
    11: [8, (at) => view.getBigInt64(at, true)],
    12: [8, (at) => view.getFloat64(at, true)]
  };
  const value = (type: number): GgufValue => {
    if (type === 8) return str();
    if (type === 9) {
      need(12);
      const elementType = view.getUint32(offset, true);
      offset += 4;
      const length = Number(u64());
      if (elementType === 8) for (let index = 0; index < length; index += 1) str();
      else {
        const size = SCALAR[elementType]?.[0];
        if (size === undefined) throw new RangeError("unknown type");
        need(size * length);
        offset += size * length;
      }
      return { array: length };
    }
    const scalar = SCALAR[type];
    if (!scalar) throw new RangeError("unknown type");
    need(scalar[0]);
    const read = scalar[1](offset);
    offset += scalar[0];
    return read;
  };
  try {
    need(24);
    const count = Number(view.getBigUint64(16, true));
    offset = 24;
    for (let index = 0; index < count; index += 1) {
      const key = str();
      need(4);
      const type = view.getUint32(offset, true);
      offset += 4;
      result.set(key, value(type));
    }
  } catch {
    // The read ended mid-metadata: what was read stands.
  }
  return result;
};

const numberOf = (value: GgufValue | undefined): number | undefined =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : undefined;

// ── Registry ──────────────────────────────────────────────────────────────

/** "llama3:8b" → library/llama3, tag 8b; "user/model" → user/model:latest; "host.tld/ns/model:tag" → that registry. */
export const parseOllamaModelName = (name: string, registryUrl: string): { registry: string; repository: string; tag: string } => {
  const [path, tag = "latest"] = name.trim().split(/:(?=[^/]+$)/u) as [string, string?];
  const parts = path.split("/");
  const explicitHost = parts.length > 2 && parts[0]!.includes(".") ? parts.shift() : undefined;
  return {
    registry: explicitHost ? `https://${explicitHost}` : registryUrl.replace(/\/+$/u, ""),
    repository: parts.length === 1 ? `library/${parts[0]}` : parts.join("/"),
    tag
  };
};

const allowed = (options: Options, url: string) => !options.egressPolicyEngine || options.egressPolicyEngine.check(url).allowed;

/** GET with every redirect hop checked against the egress policy. */
const egressFetch = async (options: Options, url: string, init: RequestInit = {}): Promise<Response | undefined> => {
  const fetcher = options.fetcher ?? fetch;
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    if (!allowed(options, current)) return undefined;
    const response = await fetcher(current, { ...init, redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return response;
    current = new URL(location, current).toString();
  }
  return undefined;
};

/** At most `limit` bytes of a response body (a server may ignore the Range header and send the whole file). */
const readAtMost = async (response: Response, limit: number): Promise<Uint8Array> => {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const out = new Uint8Array(Math.min(total, limit));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.byteLength, out.byteLength - at));
    out.set(part, at);
    at += part.byteLength;
    if (at >= out.byteLength) break;
  }
  return out;
};

type ManifestLayer = { mediaType: string; digest: string; size: number };

const fromRegistry = async (model: string, options: Options): Promise<OllamaDiscovery | undefined> => {
  const { registry, repository, tag } = parseOllamaModelName(model, options.registryUrl);
  const manifestUrl = `${registry}/v2/${repository}/manifests/${tag}`;
  if (!allowed(options, manifestUrl)) {
    return { source: "none", inputModalities: [], evidence: [`The Ollama registry (${registry}) is blocked by egress policy; enter the model's details manually.`] };
  }
  const manifestResponse = await egressFetch(options, manifestUrl, { headers: { accept: "application/vnd.docker.distribution.manifest.v2+json" } });
  if (!manifestResponse?.ok) return undefined;
  const manifest = (await manifestResponse.json()) as { layers?: ManifestLayer[] };
  const layers = manifest.layers ?? [];
  const blob = (digest: string) => `${registry}/v2/${repository}/blobs/${digest}`;
  const evidence: string[] = [];

  const licenseTexts = await Promise.all(
    layers
      .filter((layer) => layer.mediaType === "application/vnd.ollama.image.license")
      .map(async (layer) => {
        const response = await egressFetch(options, blob(layer.digest));
        return response?.ok ? response.text() : "";
      })
  );
  const license = licenseOf(licenseTexts);
  if (license) evidence.push(`license=${license} (Ollama registry license layer)`);

  const weights = layers.find((layer) => layer.mediaType === "application/vnd.ollama.image.model");
  let metadata = new Map<string, GgufValue>();
  if (weights) {
    const response = await egressFetch(options, blob(weights.digest), { headers: { range: `bytes=0-${GGUF_HEAD_BYTES - 1}` } });
    if (response && (response.ok || response.status === 206)) metadata = readGgufMetadata(await readAtMost(response, GGUF_HEAD_BYTES));
  }
  const architecture = metadata.get("general.architecture");
  if (typeof architecture !== "string") {
    evidence.push("The model's weights metadata could not be read; choose the task manually.");
    return { source: "ollama-registry", inputModalities: [], ...(license ? { license } : {}), evidence };
  }
  const embed = metadata.has(`${architecture}.pooling_type`);
  const vision = metadata.has(`${architecture}.vision.block_count`) || layers.some((layer) => layer.mediaType === "application/vnd.ollama.image.projector");
  const contextLength = numberOf(metadata.get(`${architecture}.context_length`));
  evidence.push(
    `task=${embed ? "embed" : "generate"} (GGUF ${architecture}${embed ? ".pooling_type present" : ": no pooling_type"})`,
    ...(vision ? [`input=image (${layers.some((layer) => layer.mediaType === "application/vnd.ollama.image.projector") ? "vision projector layer" : `GGUF ${architecture}.vision.*`})`] : []),
    ...(contextLength ? [`context_length=${contextLength} (GGUF ${architecture}.context_length)`] : [])
  );
  return {
    source: "ollama-registry",
    task: embed ? "embed" : "generate",
    inputModalities: vision ? ["text", "image"] : ["text"],
    ...(license ? { license } : {}),
    ...(contextLength ? { contextLength } : {}),
    evidence
  };
};

// ── Local Ollama ──────────────────────────────────────────────────────────

type ShowResponse = { capabilities?: unknown; license?: unknown; model_info?: Record<string, unknown> };

/** A pulled model's details from Ollama's /api/show: undefined when Ollama doesn't have it (or isn't reachable). */
export const showOllamaModel = async (
  model: string,
  options: Pick<Options, "ollamaUrl" | "fetcher" | "egressPolicyEngine" | "timeoutMs">
): Promise<Omit<OllamaDiscovery, "source"> | undefined> => {
  const base = ollamaBaseUrl(options.ollamaUrl);
  if (options.egressPolicyEngine && !options.egressPolicyEngine.check(base).allowed) return undefined;
  try {
    const response = await (options.fetcher ?? fetch)(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000)
    });
    if (!response.ok) return undefined;
    const info = (await response.json()) as ShowResponse;
    const capabilities = Array.isArray(info.capabilities) ? info.capabilities.filter((c): c is string => typeof c === "string") : [];
    const declared = capabilitiesFromOllama(capabilities);
    const license = licenseOf(licenseTextsOf(info.license));
    const architecture = info.model_info?.["general.architecture"];
    const rawContext = typeof architecture === "string" ? info.model_info?.[`${architecture}.context_length`] : undefined;
    const contextLength = typeof rawContext === "number" ? rawContext : undefined;
    return {
      ...(capabilities.length > 0 ? { task: declared.task, inputModalities: declared.inputModalities } : { inputModalities: [] }),
      ...(license ? { license } : {}),
      ...(contextLength ? { contextLength } : {}),
      evidence: [
        ...(capabilities.length > 0 ? [`capabilities=${capabilities.join(",")} (Ollama /api/show)`] : []),
        ...(license ? [`license=${license} (Ollama /api/show)`] : []),
        ...(contextLength ? [`context_length=${contextLength} (Ollama model_info)`] : [])
      ]
    };
  } catch {
    return undefined;
  }
};

/** Pre-deploy discovery: the local Ollama when it has the model, else the registry. */
export const discoverOllamaModel = async (model: string, options: Options): Promise<OllamaDiscovery> => {
  const local = await showOllamaModel(model, options);
  if (local) return { source: "ollama", ...local };
  const registry = await fromRegistry(model, options).catch(() => undefined);
  return (
    registry ?? {
      source: "none",
      inputModalities: [],
      evidence: [`"${model}" isn't in the local Ollama and the Ollama registry didn't answer for it; enter its details manually.`]
    }
  );
};
