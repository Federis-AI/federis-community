import { describe, expect, it } from "vitest";

import { discoverOllamaModel, identifyLicense, parseOllamaModelName, readGgufMetadata } from "../src/infrastructure/ollama-discovery.js";

// Pre-deploy discovery of an Ollama model: from the local Ollama when it
// has the model, else from the Ollama registry without downloading the
// weights (license layer + the GGUF metadata at the start of the weights).

const OLLAMA = "http://localhost:11434";
const REGISTRY = "https://registry.ollama.ai";
const STORAGE = "https://storage.example.com";

/** A GGUF header with string / uint32 metadata, then a tokenizer array (what a ranged read cuts into). */
const gguf = (metadata: Record<string, string | number>, tokens = 0): Uint8Array => {
  const parts: number[] = [];
  const u32 = (value: number) => parts.push(...new Uint8Array(new Uint32Array([value]).buffer));
  const u64 = (value: number) => parts.push(...new Uint8Array(new BigUint64Array([BigInt(value)]).buffer));
  const str = (value: string) => {
    const bytes = new TextEncoder().encode(value);
    u64(bytes.length);
    parts.push(...bytes);
  };
  parts.push(...new TextEncoder().encode("GGUF"));
  u32(3);
  u64(0);
  u64(Object.keys(metadata).length + (tokens > 0 ? 1 : 0));
  for (const [key, value] of Object.entries(metadata)) {
    str(key);
    if (typeof value === "string") {
      u32(8);
      str(value);
    } else {
      u32(4);
      u32(value);
    }
  }
  if (tokens > 0) {
    str("tokenizer.ggml.tokens");
    u32(9);
    u32(8);
    u64(tokens);
    for (let index = 0; index < tokens; index += 1) str(`token-${index}`);
  }
  return new Uint8Array(parts);
};

const APACHE = "                                 Apache License\n                           Version 2.0, January 2004\n";
const LLAMA31 = "LLAMA 3.1 COMMUNITY LICENSE AGREEMENT\nLlama 3.1 Version Release Date: July 23, 2024";

type Route = (init?: RequestInit) => Response;

const fakeFetch = (routes: Record<string, Route>, seen: string[] = []) =>
  (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route(init);
  }) as typeof fetch;

const json = (value: unknown) => () => new Response(JSON.stringify(value), { status: 200 });
const redirect = (location: string) => () => new Response(null, { status: 307, headers: { location } });

const registryRoutes = (repository: string, tag: string, layers: Array<{ mediaType: string; digest: string; body: Uint8Array | string }>) => {
  const routes: Record<string, Route> = {
    [`${REGISTRY}/v2/${repository}/manifests/${tag}`]: json({ layers: layers.map(({ mediaType, digest, body }) => ({ mediaType, digest, size: body.length })) })
  };
  for (const layer of layers) {
    routes[`${REGISTRY}/v2/${repository}/blobs/${layer.digest}`] = redirect(`${STORAGE}/${layer.digest}`);
    routes[`${STORAGE}/${layer.digest}`] = () => new Response(layer.body as BodyInit, { status: layer.mediaType.endsWith(".model") ? 206 : 200 });
  }
  return routes;
};

describe("Ollama model discovery", () => {
  it("names the license a model ships with", () => {
    expect(identifyLicense(APACHE)).toBe("apache-2.0");
    expect(identifyLicense("MIT License\n\nCopyright (c) 2024")).toBe("mit");
    expect(identifyLicense(LLAMA31)).toBe("llama3.1");
    expect(identifyLicense("META LLAMA 3 COMMUNITY LICENSE AGREEMENT")).toBe("llama3");
    expect(identifyLicense("Gemma Terms of Use\n\nLast modified: February 21, 2024")).toBe("gemma");
    expect(identifyLicense("Some bespoke research licence")).toBe("other");
  });

  it("parses Ollama model names into registry coordinates", () => {
    expect(parseOllamaModelName("llama3:8b", REGISTRY)).toEqual({ registry: REGISTRY, repository: "library/llama3", tag: "8b" });
    expect(parseOllamaModelName("nomic-embed-text", REGISTRY)).toEqual({ registry: REGISTRY, repository: "library/nomic-embed-text", tag: "latest" });
    expect(parseOllamaModelName("someone/model:q4", REGISTRY)).toEqual({ registry: REGISTRY, repository: "someone/model", tag: "q4" });
    expect(parseOllamaModelName("mirror.bank.internal/library/qwen2.5:7b", REGISTRY)).toEqual({
      registry: "https://mirror.bank.internal",
      repository: "library/qwen2.5",
      tag: "7b"
    });
  });

  it("reads GGUF metadata as far as a ranged read reaches", () => {
    const full = gguf({ "general.architecture": "gemma3", "gemma3.context_length": 131072, "gemma3.vision.block_count": 27 }, 50);
    const cut = full.subarray(0, full.length - 40); // ends inside the tokenizer array
    const metadata = readGgufMetadata(cut);
    expect(metadata.get("general.architecture")).toBe("gemma3");
    expect(metadata.get("gemma3.context_length")).toBe(131072);
    expect(metadata.has("gemma3.vision.block_count")).toBe(true);
    expect(readGgufMetadata(new TextEncoder().encode("not a gguf file at all..."))).toEqual(new Map());
  });

  it("a pulled model: Ollama's own capabilities, license and context length", async () => {
    const fetcher = fakeFetch({
      [`${OLLAMA}/api/show`]: json({
        capabilities: ["completion", "vision", "tools"],
        license: APACHE,
        model_info: { "general.architecture": "gemma4", "gemma4.context_length": 131072 }
      })
    });
    const result = await discoverOllamaModel("gemma4:e4b", { ollamaUrl: OLLAMA, registryUrl: REGISTRY, fetcher });
    expect(result).toMatchObject({ source: "ollama", task: "generate", inputModalities: ["text", "image"], license: "apache-2.0", contextLength: 131072 });
  });

  it("not pulled: reads the registry — an embedding model, without downloading its weights", async () => {
    const seen: string[] = [];
    const routes = registryRoutes("library/nomic-embed-text", "latest", [
      { mediaType: "application/vnd.ollama.image.model", digest: "sha256:w", body: gguf({ "general.architecture": "nomic-bert", "nomic-bert.context_length": 2048, "nomic-bert.pooling_type": 1 }) },
      { mediaType: "application/vnd.ollama.image.license", digest: "sha256:l", body: APACHE }
    ]);
    let rangeHeader: string | null = null;
    const weights = routes[`${STORAGE}/sha256:w`]!;
    routes[`${STORAGE}/sha256:w`] = (init) => {
      rangeHeader = new Headers(init?.headers).get("range");
      return weights(init);
    };
    const result = await discoverOllamaModel("nomic-embed-text", { ollamaUrl: OLLAMA, registryUrl: REGISTRY, fetcher: fakeFetch(routes, seen) });
    expect(result).toMatchObject({ source: "ollama-registry", task: "embed", inputModalities: ["text"], license: "apache-2.0", contextLength: 2048 });
    expect(rangeHeader).toBe("bytes=0-2097151");
  });

  it("not pulled: a vision model by its projector layer; several licenses need review", async () => {
    const routes = registryRoutes("library/llava", "7b", [
      { mediaType: "application/vnd.ollama.image.model", digest: "sha256:w", body: gguf({ "general.architecture": "llama", "llama.context_length": 32768 }) },
      { mediaType: "application/vnd.ollama.image.projector", digest: "sha256:p", body: "" },
      { mediaType: "application/vnd.ollama.image.license", digest: "sha256:l1", body: APACHE },
      { mediaType: "application/vnd.ollama.image.license", digest: "sha256:l2", body: LLAMA31 }
    ]);
    const result = await discoverOllamaModel("llava:7b", { ollamaUrl: OLLAMA, registryUrl: REGISTRY, fetcher: fakeFetch(routes) });
    expect(result).toMatchObject({ task: "generate", inputModalities: ["text", "image"], license: "apache-2.0 AND llama3.1" });
  });

  it("every registry hop goes through egress policy; blocked is no evidence, not an error", async () => {
    const routes = registryRoutes("library/llama3", "8b", [
      { mediaType: "application/vnd.ollama.image.model", digest: "sha256:w", body: gguf({ "general.architecture": "llama" }) },
      { mediaType: "application/vnd.ollama.image.license", digest: "sha256:l", body: LLAMA31 }
    ]);
    const seen: string[] = [];
    // The registry is allowed, its storage host isn't: the redirect is never followed.
    const egressPolicyEngine = { check: (url: string) => ({ allowed: new URL(url).origin !== STORAGE, reason: "test" }) };
    const result = await discoverOllamaModel("llama3:8b", { ollamaUrl: OLLAMA, registryUrl: REGISTRY, fetcher: fakeFetch(routes, seen), egressPolicyEngine });
    expect(seen.some((url) => new URL(url).origin === STORAGE)).toBe(false);
    expect(result.task).toBeUndefined();
    expect(result.license).toBeUndefined();

    const blocked = await discoverOllamaModel("llama3:8b", {
      ollamaUrl: OLLAMA,
      registryUrl: REGISTRY,
      fetcher: fakeFetch(routes),
      egressPolicyEngine: { check: (url: string) => ({ allowed: url.startsWith(OLLAMA), reason: "sovereign" }) }
    });
    expect(blocked).toMatchObject({ source: "none" });
    expect(blocked.evidence[0]).toMatch(/blocked by egress policy/u);
  });

  it("neither Ollama nor the registry knows the model: manual entry", async () => {
    const result = await discoverOllamaModel("no-such-model:1b", { ollamaUrl: OLLAMA, registryUrl: REGISTRY, fetcher: fakeFetch({}) });
    expect(result).toMatchObject({ source: "none", inputModalities: [] });
    expect(result.task).toBeUndefined();
  });
});
