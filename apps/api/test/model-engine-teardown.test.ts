import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { tearDownEngineCopies } from "../src/infrastructure/model-engine-teardown.js";

// Purging a model removes its copies from engines outside Kubernetes.

describe("tearDownEngineCopies", () => {
  it("removes an Ollama model's served copy by its catalog id, not the model it was made from", async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response("", { status: 200 }));
    const result = await tearDownEngineCopies(
      { id: "federis-gemma4-e2b", runtimeTarget: "ollama", endpointUrl: "http://localhost:11434/v1" },
      { ollamaUrl: "http://localhost:11434", fetcher: fetcher as unknown as typeof fetch }
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://localhost:11434/api/delete");
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toEqual({ model: "federis-gemma4-e2b" });
    expect(result.removed).toHaveLength(1);
  });

  it("an Ollama that no longer has it counts as removed; one that's down is reported", async () => {
    const gone = await tearDownEngineCopies(
      { id: "m", runtimeTarget: "ollama", endpointUrl: "http://localhost:11434/v1" },
      { fetcher: (async () => new Response("", { status: 404 })) as typeof fetch }
    );
    expect(gone).toEqual({ removed: ["Ollama model m at http://localhost:11434"], failed: [] });
    const down = await tearDownEngineCopies(
      { id: "m", runtimeTarget: "ollama", endpointUrl: "http://localhost:11434/v1" },
      { fetcher: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch }
    );
    expect(down.failed[0]).toContain("ECONNREFUSED");
  });

  it("unloads a local Triton model and removes only its own repository directory", async () => {
    const repository = mkdtempSync(join(tmpdir(), "federis-triton-repo-"));
    mkdirSync(join(repository, "federis-sd", "1"), { recursive: true });
    writeFileSync(join(repository, "federis-sd", "config.pbtxt"), "name: x");
    mkdirSync(join(repository, "other-model"));
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response("{}", { status: 200 }));
    const result = await tearDownEngineCopies(
      { id: "federis-sd", runtimeTarget: "triton", endpointUrl: "http://localhost:8010/v2/models/federis-sd" },
      { localTriton: { url: "http://localhost:8010", repositoryDir: repository }, fetcher: fetcher as unknown as typeof fetch }
    );
    expect(fetcher.mock.calls[0]![0]).toBe("http://localhost:8010/v2/repository/models/federis-sd/unload");
    expect(existsSync(join(repository, "federis-sd"))).toBe(false);
    expect(existsSync(join(repository, "other-model"))).toBe(true);
    expect(result.removed).toHaveLength(1);
  });

  it("leaves models on other engines alone", async () => {
    const fetcher = vi.fn();
    const result = await tearDownEngineCopies(
      { id: "m", runtimeTarget: "vllm", endpointUrl: "http://vllm-model-m.inference-services.svc.cluster.local:8000/v1" },
      { ollamaUrl: "http://localhost:11434", localTriton: { url: "http://localhost:8010", repositoryDir: "/nonexistent" }, fetcher: fetcher as unknown as typeof fetch }
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(result).toEqual({ removed: [], failed: [] });
  });
});
