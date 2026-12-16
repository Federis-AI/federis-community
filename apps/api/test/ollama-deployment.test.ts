import { describe, expect, it } from "vitest";

import { capabilitiesFromOllama, deployOllamaModel, ollamaBaseUrl, registerOllamaEndpoint } from "../src/infrastructure/ollama-deployment.js";

// A fake Ollama: /api/show knows the models in `present` (with their
// capabilities); /api/pull adds one.
const fakeOllama = (present: Record<string, string[]>, pullResult: { status?: string; error?: string } = { status: "success" }) => {
  const calls: string[] = [];
  const pullable: Record<string, string[]> = { "llama3.2:3b": ["completion", "tools"] };
  const fetcher = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string; from?: string; parameters?: { num_ctx?: number } };
    calls.push(
      path === "/api/create"
        ? `${path} ${body.from} -> ${body.model}${body.parameters?.num_ctx ? ` num_ctx=${body.parameters.num_ctx}` : ""}`
        : `${path} ${body.model ?? ""}`.trim()
    );
    if (path === "/api/show") {
      const capabilities = present[body.model ?? ""];
      return capabilities
        ? new Response(JSON.stringify({ capabilities }), { status: 200 })
        : new Response(JSON.stringify({ error: `model '${body.model}' not found` }), { status: 404 });
    }
    if (path === "/api/create") {
      const source = present[body.from ?? ""];
      if (!source) return new Response(JSON.stringify({ error: `model '${body.from}' not found` }), { status: 404 });
      present[body.model!] = source;
      return new Response(JSON.stringify({ status: "success" }), { status: 200 });
    }
    if (path === "/api/pull") {
      if (pullResult.status === "success" && pullable[body.model ?? ""]) present[body.model!] = pullable[body.model!]!;
      return new Response(JSON.stringify(pullResult), { status: pullResult.status === "success" ? 200 : 500 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
};

describe("deployOllamaModel", () => {
  it("serves a present model from Ollama's /v1 endpoint with the capabilities Ollama reports", async () => {
    const { fetcher, calls } = fakeOllama({ "gemma4:12b-mlx": ["completion", "vision", "tools"] });
    const deployment = await deployOllamaModel({ model: "gemma4:12b-mlx", ollamaUrl: "http://localhost:11434/", fetcher });
    expect(deployment).toMatchObject({ endpointUrl: "http://localhost:11434/v1", pulled: false, inputModalities: ["text", "image"], task: "generate" });
    expect(calls).toEqual(["/api/show gemma4:12b-mlx"]);
  });

  it("also serves the model under the platform's model id, the name the gateway calls it by, at the deployment's context length", async () => {
    const { fetcher, calls } = fakeOllama({ "gemma4:12b-mlx": ["completion", "vision"] });
    await deployOllamaModel({ model: "gemma4:12b-mlx", ollamaUrl: "http://localhost:11434", servedAs: "federis-gemma4-12b", contextLength: 8192, fetcher });
    expect(calls).toEqual(["/api/show gemma4:12b-mlx", "/api/create gemma4:12b-mlx -> federis-gemma4-12b num_ctx=8192"]);

    const registered = fakeOllama({ "gemma4:12b-mlx": ["completion"] });
    await registerOllamaEndpoint({ model: "gemma4:12b-mlx", endpointUrl: "http://localhost:11434/v1", servedAs: "federis-gemma4-12b", fetcher: registered.fetcher });
    expect(registered.calls).toContain("/api/create gemma4:12b-mlx -> federis-gemma4-12b");
  });

  it("pulls a model Ollama doesn't have yet, then reads it", async () => {
    const { fetcher, calls } = fakeOllama({});
    const deployment = await deployOllamaModel({ model: "llama3.2:3b", ollamaUrl: "http://localhost:11434/v1", fetcher });
    expect(deployment).toMatchObject({ endpointUrl: "http://localhost:11434/v1", pulled: true, inputModalities: ["text"] });
    expect(calls).toEqual(["/api/show llama3.2:3b", "/api/pull llama3.2:3b", "/api/show llama3.2:3b"]);
  });

  it("fails clearly when the pull fails or Ollama isn't running", async () => {
    await expect(
      deployOllamaModel({ model: "llama3.2:3b", ollamaUrl: "http://localhost:11434", fetcher: fakeOllama({}, { error: "manifest unknown" }).fetcher })
    ).rejects.toThrow(/could not pull "llama3.2:3b": manifest unknown/u);
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(deployOllamaModel({ model: "x", ollamaUrl: "http://localhost:11434", fetcher: down })).rejects.toThrow(/not reachable.*ollama serve/u);
  });

  it("respects the egress policy", async () => {
    await expect(
      deployOllamaModel({
        model: "x",
        ollamaUrl: "http://ollama.example.com:11434",
        fetcher: fakeOllama({}).fetcher,
        egressPolicyEngine: { check: () => ({ allowed: false, reason: "host not allowed" }) }
      })
    ).rejects.toThrow(/blocked by egress policy: host not allowed/u);
  });
});

describe("capabilitiesFromOllama", () => {
  it("maps vision to image input and an embedding-only model to the embed task", () => {
    expect(capabilitiesFromOllama(["completion", "vision"])).toMatchObject({ inputModalities: ["text", "image"], task: "generate" });
    expect(capabilitiesFromOllama(["embedding"])).toMatchObject({ inputModalities: ["text"], task: "embed" });
  });

  it("normalizes the base URL", () => {
    expect(ollamaBaseUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434");
  });
});
