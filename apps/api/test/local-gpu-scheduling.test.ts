import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApprovedModelRecord } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import { InMemoryGpuModeStore } from "../src/infrastructure/gpu-scheduling.js";
import { LocalGpuScheduler, localTargets, parseDockerMemUsage, type LocalMachine } from "../src/infrastructure/local-gpu-scheduling.js";

// GPU scheduling for the local stack's engines (Ollama, a local vLLM, the
// CPU Triton) on this machine's GPU, against fake engines.

const OLLAMA = "http://localhost:11434";
const TRITON = "http://localhost:8010";
const GiB = 1024 ** 3;

const model = (id: string, endpointUrl: string, extra: Partial<ApprovedModelRecord> = {}) =>
  ({ id, displayName: id, status: "APPROVED", runtimeTarget: "vllm", providerModelId: id, endpointUrl, ...extra }) as ApprovedModelRecord;

const CATALOG = [
  model("federis-gemma4", `${OLLAMA}/v1`),
  model("federis-sd", `${TRITON}/v2/models/federis-sd`, { runtimeTarget: "triton", tritonBackend: "pytorch_diffusion" }),
  model("federis-qwen", "http://localhost:8000/v1", { providerModelId: "Qwen/Qwen2.5-0.5B-Instruct" }),
  model("cluster-model", "http://vllm-model-x.inference-services.svc.cluster.local:8000/v1"),
  model("openai", "https://api.openai.com/v1", { runtimeTarget: "external_openai" })
];

const MACHINE: LocalMachine = { nodeName: "dev-mac", product: "Apple M3 Pro GPU (unified memory)", kind: "unified", gpuMemoryGiB: 12, hostMemoryGiB: 18 };

/** Fake engines: Ollama's loaded models, Triton's repository, a vLLM that starts when asked. */
const world = (initial: { ollamaLoaded?: string[]; tritonReady?: string[]; vllmUp?: boolean } = {}) => {
  const ollamaLoaded = new Map((initial.ollamaLoaded ?? []).map((name) => [name, 6 * GiB]));
  const triton = new Map<string, string>([["federis-sd", "UNAVAILABLE"], ...(initial.tritonReady ?? []).map((name) => [name, "READY"] as [string, string])]);
  let vllmUp = initial.vllmUp ?? false;
  const calls: string[] = [];
  const started: Array<Record<string, string>> = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const ok = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (url === `${OLLAMA}/api/ps`) {
      return ok({ models: [...ollamaLoaded].map(([name, size]) => ({ name: `${name}:latest`, size, expires_at: new Date(Date.now() + 5 * 60_000).toISOString() })) });
    }
    if (url === `${OLLAMA}/api/tags`) return ok({ models: [{ name: "federis-gemma4:latest", size: 5 * GiB }] });
    if (url === `${OLLAMA}/api/generate`) {
      calls.push(`ollama ${String(body.model)} keep_alive=${String(body.keep_alive)}`);
      if (body.keep_alive === 0) ollamaLoaded.delete(String(body.model));
      else ollamaLoaded.set(String(body.model), 6 * GiB);
      return ok({ done: true });
    }
    if (url === `${TRITON}/v2/repository/index`) return ok([...triton].map(([name, state]) => ({ name, state })));
    const control = /\/v2\/repository\/models\/([^/]+)\/(load|unload)$/u.exec(url);
    if (control) {
      calls.push(`triton ${control[2]} ${control[1]}`);
      triton.set(control[1]!, control[2] === "load" ? "READY" : "UNAVAILABLE");
      return ok({});
    }
    if (url === "http://localhost:8000/v1/models") return vllmUp ? ok({ data: [{ id: "Qwen/Qwen2.5-0.5B-Instruct" }] }) : new Response("", { status: 502 });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const run = async (command: string, args: string[]) => {
    if (command === "docker" && args[0] === "ps") return vllmUp ? "federis-local-vllm-8000" : "";
    if (command === "docker" && args[0] === "inspect") return '["Qwen/Qwen2.5-0.5B-Instruct","--gpu-memory-utilization","0.25"]';
    if (command === "docker" && args[0] === "stop") {
      calls.push(`docker stop ${args[1]}`);
      vllmUp = false;
      return args[1];
    }
    if (command === "docker" && args[0] === "stats") return "3.5GiB / 7.6GiB";
    return undefined;
  };
  const scheduler = (store = new InMemoryGpuModeStore(), defaultMode: "SHARED" | "EXCLUSIVE" = "SHARED") => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "federis-local-gpu-")), "state.json");
    return {
      stateFile,
      scheduler: new LocalGpuScheduler({
        catalog: async () => CATALOG,
        store,
        defaultMode,
        stateFile,
        ollamaUrl: OLLAMA,
        tritonUrl: TRITON,
        vllm: { runScript: "/repo/scripts/local/run-vllm-runtime.sh", logDir: join(tmpdir(), "federis-local-gpu-logs") },
        machine: async () => MACHINE,
        fetcher,
        run,
        startProcess: (_script, env) => {
          started.push(env);
          vllmUp = true;
        },
        pollIntervalMs: 1
      })
    };
  };
  return { scheduler, calls, started, ollamaLoaded };
};

describe("local GPU scheduling", () => {
  it("finds the catalog models the local engines serve", () => {
    const targets = localTargets(CATALOG, { ollamaUrl: OLLAMA, tritonUrl: TRITON });
    expect(targets.map((target) => [target.key, target.runtime, target.name])).toEqual([
      ["ollama:federis-gemma4", "ollama", "federis-gemma4"],
      ["triton:federis-sd", "triton", "federis-sd"],
      ["vllm:localhost:8000", "vllm", "federis-qwen"]
    ]);
    expect(targets[2]?.source).toBe("Qwen/Qwen2.5-0.5B-Instruct");
  });

  it("reports this machine's GPU with each model's state and memory", async () => {
    const { scheduler } = world({ ollamaLoaded: ["federis-gemma4"], vllmUp: true }).scheduler();
    const [node] = await scheduler.listNodes();
    expect(node).toMatchObject({ nodeName: "dev-mac", gpuMemoryGiB: 12, mode: "SHARED", modeSource: "default" });
    const byKey = Object.fromEntries(node!.residents.map((resident) => [resident.deployment, resident]));
    // Ollama's own report of what the loaded model holds.
    expect(byKey["ollama:federis-gemma4"]).toMatchObject({ state: "LOADED", gpuMemoryGiB: 6, budgetSource: "runtime" });
    // vLLM: its --gpu-memory-utilization share of the GPU.
    expect(byKey["vllm:localhost:8000"]).toMatchObject({ state: "LOADED", gpuMemoryGiB: 3, budgetSource: "runtime" });
    expect(byKey["triton:federis-sd"]).toMatchObject({ state: "UNLOADED", budgetSource: "unknown" });
  });

  it("an unloaded Ollama model's memory falls back to what it last held, then its file size", async () => {
    const { scheduler } = world().scheduler();
    const [node] = await scheduler.listNodes();
    expect(node!.residents.find((resident) => resident.deployment === "ollama:federis-gemma4")).toMatchObject({
      state: "UNLOADED",
      gpuMemoryGiB: 5,
      budgetSource: "annotation"
    });
  });

  it("a loaded Ollama model is counted at no less than its weights file, and at the highest reading seen", async () => {
    // Live on an M3: a 3.26 GiB model, idle for hours, reported 0.26 GiB by
    // Ollama and 0.08 GiB resident once macOS had swapped it out.
    const fake = world({ ollamaLoaded: ["federis-gemma4"] });
    const { scheduler, stateFile } = fake.scheduler();
    const gemma = async () => (await scheduler.listNodes())[0]!.residents.find((resident) => resident.deployment === "ollama:federis-gemma4")!;

    fake.ollamaLoaded.set("federis-gemma4", 0.26 * GiB);
    expect(await gemma()).toMatchObject({ state: "LOADED", gpuMemoryGiB: 5, budgetSource: "runtime" });

    fake.ollamaLoaded.set("federis-gemma4", 6 * GiB);
    expect((await gemma()).gpuMemoryGiB).toBe(6);
    fake.ollamaLoaded.set("federis-gemma4", 0.26 * GiB);
    expect((await gemma()).gpuMemoryGiB).toBe(6);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).residents["ollama:federis-gemma4"].measuredGiB).toBe(6);
  });

  it("shared: Ollama loads on demand, a stopped vLLM is started, a model turned off is refused", async () => {
    const fake = world();
    const { scheduler } = fake.scheduler();
    expect(await scheduler.ensureModelReady("federis-gemma4")).toEqual({ ready: true });
    expect(await scheduler.ensureModelReady("federis-qwen")).toMatchObject({ ready: false, reason: "LOADING" });
    await vi.waitFor(() => expect(fake.started).toHaveLength(1));
    expect(fake.started[0]).toMatchObject({ VLLM_MODEL: "Qwen/Qwen2.5-0.5B-Instruct", VLLM_PORT: "8000", VLLM_CONTAINER_NAME: "federis-local-vllm-8000" });
    await vi.waitFor(async () => expect(await scheduler.ensureModelReady("federis-qwen")).toEqual({ ready: true }));

    expect(await scheduler.scaleModel("ollama:federis-gemma4", 0)).toEqual({ ok: true });
    expect(await scheduler.ensureModelReady("federis-gemma4")).toMatchObject({ ready: false, reason: "NOT_RUNNING" });
    expect(await scheduler.ensureModelReady("not-local")).toEqual({ ready: true });
  });

  it("starts a Model Factory vLLM deploy with its own context length and its budget's share of memory", async () => {
    // Live on an M3 Pro: started with the global 8192 tokens and 20%, a 4-bit
    // Guardian had 0.41 GiB of KV cache for the 0.62 GiB 8192 tokens need.
    const fake = world();
    const { scheduler } = fake.scheduler();
    expect(await scheduler.setBudget("vllm:localhost:8000", 4.5)).toEqual({ ok: true });
    await scheduler.recordVllmLaunch("vllm:localhost:8000", { maxModelLen: 4096 });
    await scheduler.ensureModelReady("federis-qwen");
    await vi.waitFor(() => expect(fake.started).toHaveLength(1));
    // 4.5 GiB of the 18 GiB of unified memory vLLM-Metal measures against.
    expect(fake.started[0]).toMatchObject({ VLLM_MAX_MODEL_LEN: "4096", VLLM_GPU_MEMORY_UTILIZATION: "0.25" });
  });

  it("shared: refuses running a model that doesn't fit next to what's running", async () => {
    const { scheduler } = world({ ollamaLoaded: ["federis-gemma4"], vllmUp: true }).scheduler();
    // Triton's memory is unknown — counted as the whole GPU (fail closed).
    const refused = await scheduler.scaleModel("triton:federis-sd", 1);
    expect(refused).toMatchObject({ ok: false });
    expect(await scheduler.setBudget("triton:federis-sd", 2)).toEqual({ ok: true });
    expect(await scheduler.scaleModel("triton:federis-sd", 1)).toEqual({ ok: true });
  });

  it("exclusive: a request for an unloaded model unloads the others, then loads it", async () => {
    const fake = world({ ollamaLoaded: ["federis-gemma4"], vllmUp: true });
    const { scheduler } = fake.scheduler(new InMemoryGpuModeStore(), "EXCLUSIVE");
    expect(await scheduler.ensureModelReady("federis-sd")).toMatchObject({ ready: false, reason: "LOADING" });
    await vi.waitFor(() => expect(fake.calls).toContain("triton load federis-sd"));
    expect(fake.calls).toEqual(["ollama federis-gemma4 keep_alive=0", "docker stop federis-local-vllm-8000", "triton load federis-sd"]);
    const [node] = await scheduler.listNodes();
    expect(node!.residents.filter((resident) => resident.state === "LOADED").map((resident) => resident.deployment)).toEqual(["triton:federis-sd"]);
    expect(node!.residents.find((resident) => resident.deployment === "ollama:federis-gemma4")?.desiredReplicas).toBe(0);
  });

  it("switching to shared runs exactly the chosen models; admin budgets persist", async () => {
    const fake = world({ ollamaLoaded: ["federis-gemma4"], vllmUp: true });
    const { scheduler, stateFile } = fake.scheduler();
    expect(await scheduler.setBudget("ollama:federis-gemma4", 4)).toMatchObject({ ok: false }); // measured while it runs
    const result = await scheduler.setMode("dev-mac", "SHARED", "admin", { runModels: ["ollama:federis-gemma4"] });
    expect(result).toEqual({ ok: true });
    expect(fake.calls).toContain("docker stop federis-local-vllm-8000");
    expect(JSON.parse(readFileSync(stateFile, "utf8")).residents["vllm:localhost:8000"].desired).toBe(false);
  });

  it("re-pins the Ollama models the admin runs", async () => {
    const fake = world({ ollamaLoaded: ["federis-gemma4"] });
    const { scheduler } = fake.scheduler();
    await scheduler.pinOllamaModels();
    expect(fake.calls).toEqual(["ollama federis-gemma4 keep_alive=-1"]);
  });

  it("lists this machine's GPU for the deploy form's hardware profile", async () => {
    const { scheduler } = world().scheduler();
    expect(await scheduler.inventory()).toEqual([
      expect.objectContaining({ node_name: "dev-mac", gpu_product: "Apple M3 Pro GPU (unified memory)", gpu_count: 1, gpu_allocatable: 1, gpu_memory_mb: 12_288 })
    ]);
  });

  it("reads docker stats memory", () => {
    expect(parseDockerMemUsage("3.5GiB / 7.6GiB")).toBe(3.5);
    expect(parseDockerMemUsage("512MiB / 7.6GiB")).toBe(0.5);
    expect(parseDockerMemUsage("")).toBeUndefined();
  });
});
