import { execFile, spawn } from "node:child_process";
import { openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ApprovedModelRecord } from "@federis/contracts";

import {
  assessHostFit,
  assessSharedFit,
  DEFAULT_LOAD_SECONDS,
  loadEtaSeconds,
  type AdmissionResult,
  type GpuMode,
  type GpuModeStore,
  type GpuNodeSchedule,
  type GpuResident,
  type ModelReadiness
} from "./gpu-scheduling.js";
import type { ApiConfig } from "./config.js";
import { slug } from "./model-deployment-provider.js";
import { ollamaBaseUrl } from "./ollama-deployment.js";

// GPU scheduling without Kubernetes — the local stack's engines on this
// machine, operated from the same admin page (Inference Providers → GPU
// Scheduling) and with the same rules as the cluster scheduler
// (gpu-scheduling.ts), which this doesn't touch:
//
//   SHARED    — the admin chooses which models run; together they must fit
//               the machine's GPU memory.
//   EXCLUSIVE — one model at a time; a request for another unloads the
//               current one and loads it.
//
// The "GPU" is this machine's: an NVIDIA card (nvidia-smi), or Apple
// Silicon's unified memory up to what macOS lets the GPU wire
// (iogpu.wired_limit_mb, else its default share). The models are the
// catalog's models served by the local engines:
//
//   Ollama  — loaded / unloaded through its own keep_alive (/api/ps says
//             what's loaded and how much memory it holds).
//   vLLM    — one server per model on a local port (scripts/local/run-
//             vllm-runtime.sh: Docker, or vLLM-Metal on a Mac); started with
//             that script, stopped with docker stop or by its process.
//   Triton  — the local CPU Triton (local-triton-deployment-provider.ts):
//             its models loaded / unloaded through Triton's model-control
//             API.
//
// Kubernetes keeps a Deployment's replicas; here the admin's choice per
// model (run or not), the memory budgets set by an admin and measured load
// times are kept in a small state file.

type Runtime = "ollama" | "vllm" | "triton";

/** A catalog model served by a local engine. */
type Target = {
  key: string;
  runtime: Runtime;
  modelId: string;
  /** Ollama: the served name; Triton: the repository name; vLLM: the served model. */
  name: string;
  /** Ollama / Triton: the server; vLLM: its OpenAI base (…/v1). */
  base: string;
  task?: string;
  /** vLLM: the Hugging Face model it serves. */
  source?: string;
  port?: number;
};

type ResidentSettings = {
  /** The admin's choice: run (true) or not (false); unset = run, as deployed. */
  desired?: boolean;
  /** Set by an admin. */
  budgetGiB?: number;
  /** Last measured while it ran. */
  measuredGiB?: number;
  lastLoadSeconds?: number;
  /** vLLM: the context length it was deployed with (--max-model-len). */
  maxModelLen?: number;
};
type StateFile = { residents: Record<string, ResidentSettings> };

export type LocalMachine = {
  nodeName: string;
  product: string;
  /** unified: Apple Silicon (GPU and CPU share memory); discrete: an NVIDIA card; cpu: no GPU. */
  kind: "unified" | "discrete" | "cpu";
  gpuMemoryGiB: number | null;
  hostMemoryGiB: number;
};

export type LocalGpuInventoryRow = {
  node_name: string;
  gpu_product: string;
  gpu_count: number;
  gpu_allocatable: number;
  gpu_memory_mb: number;
  mig_strategy: null;
  driver_version: string;
  cuda_version: string;
  node_status: string;
  topology_zone: string;
  instance_type: string;
  cpu_capacity: string;
  memory_capacity: string;
};

export type CommandRunner = (command: string, args: string[]) => Promise<string | undefined>;

export type LocalGpuSchedulerOptions = {
  /** The model catalog. */
  catalog: () => Promise<ApprovedModelRecord[]>;
  store: GpuModeStore;
  defaultMode: GpuMode;
  stateFile: string;
  ollamaUrl?: string;
  tritonUrl?: string;
  /** Starting a local vLLM: the script, where it logs, and its settings. */
  vllm: { runScript: string; logDir: string; maxModelLen?: number; gpuMemoryUtilization?: number };
  machine?: () => Promise<LocalMachine>;
  fetcher?: typeof fetch;
  run?: CommandRunner;
  /** Starts a vLLM server in the background. */
  startProcess?: (script: string, env: Record<string, string>, logFile: string) => void;
  pollIntervalMs?: number;
  now?: () => number;
};

const GiB = 1024 ** 3;
const round = (value: number) => Math.round(value * 10) / 10;
/** First loads download weights (vLLM, Triton); allowed this long. */
const LOAD_TIMEOUT_MS = 30 * 60_000;
const UNLOAD_TIMEOUT_MS = 2 * 60_000;
/** A vLLM that has no process this long after starting has failed. */
const VLLM_START_GRACE_MS = 60_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"]);
const VLLM_DEFAULT_UTILIZATION = 0.9;

const defaultRun: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
  });

const defaultStartProcess = (script: string, env: Record<string, string>, logFile: string): void => {
  const out = openSync(logFile, "a");
  spawn("bash", [script], { env: { ...process.env, ...env }, detached: true, stdio: ["ignore", out, out] }).unref();
};

/** "3.2GiB / 7.6GiB" (docker stats) → GiB. */
export const parseDockerMemUsage = (value: string | undefined): number | undefined => {
  const match = /^([0-9.]+)\s*([KMGT]i?B|B)/u.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const scale: Record<string, number> = { B: 1, KiB: 1024, KB: 1e3, MiB: 1024 ** 2, MB: 1e6, GiB, GB: 1e9, TiB: 1024 ** 4, TB: 1e12 };
  const bytes = Number(match[1]) * (scale[match[2]!] ?? NaN);
  return Number.isFinite(bytes) ? bytes / GiB : undefined;
};

const utilizationFlag = (args: string | undefined): number | undefined => {
  const value = Number(/--gpu-memory-utilization[ =",]+([0-9.]+)/u.exec(args ?? "")?.[1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/** This machine's GPU, read from the machine itself. */
export const detectLocalMachine = async (run: CommandRunner = defaultRun): Promise<LocalMachine> => {
  const nodeName = os.hostname().replace(/\.local$/u, "");
  const hostMemoryGiB = round(os.totalmem() / GiB);
  const nvidia = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  const [name, mib] = nvidia?.split("\n")[0]?.split(",").map((part) => part.trim()) ?? [];
  if (name && Number(mib) > 0) {
    return { nodeName, product: name, kind: "discrete", gpuMemoryGiB: round(Number(mib) / 1024), hostMemoryGiB };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    const chip = (await run("sysctl", ["-n", "machdep.cpu.brand_string"])) || "Apple Silicon";
    // What macOS lets the GPU wire: the admin's iogpu.wired_limit_mb when
    // set, else its default — two thirds of memory up to 32 GiB, three
    // quarters above (Metal's recommendedMaxWorkingSetSize).
    const wiredMiB = Number(await run("sysctl", ["-n", "iogpu.wired_limit_mb"]));
    const total = os.totalmem() / GiB;
    const gpu = wiredMiB > 0 ? wiredMiB / 1024 : total * (total > 32 ? 0.75 : 2 / 3);
    return { nodeName, product: `${chip} GPU (unified memory)`, kind: "unified", gpuMemoryGiB: round(gpu), hostMemoryGiB };
  }
  return { nodeName, product: `${os.cpus()[0]?.model ?? "CPU"} (no GPU)`, kind: "cpu", gpuMemoryGiB: null, hostMemoryGiB };
};

/** The catalog models the local engines serve. */
export const localTargets = (models: ApprovedModelRecord[], engines: { ollamaUrl?: string; tritonUrl?: string }): Target[] => {
  const ollama = engines.ollamaUrl ? ollamaBaseUrl(engines.ollamaUrl) : undefined;
  const triton = engines.tritonUrl?.replace(/\/+$/u, "");
  const targets = new Map<string, Target>();
  for (const model of models) {
    if (!model.endpointUrl) continue;
    let url: URL;
    try {
      url = new URL(model.endpointUrl);
    } catch {
      continue;
    }
    const task = model.task ? { task: model.task } : {};
    if (ollama && ollamaBaseUrl(model.endpointUrl) === ollama) {
      const key = `ollama:${model.id}`;
      targets.set(key, { key, runtime: "ollama", modelId: model.id, name: model.id, base: ollamaBaseUrl(model.endpointUrl), ...task });
    } else if (triton && model.endpointUrl.startsWith(`${triton}/`)) {
      const name = slug(model.id);
      const key = `triton:${name}`;
      targets.set(key, { key, runtime: "triton", modelId: model.id, name, base: triton, ...task });
    } else if (model.runtimeTarget === "vllm" && LOCAL_HOSTS.has(url.hostname)) {
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      const key = `vllm:${url.hostname}:${port}`;
      if (targets.has(key)) continue; // one model per vLLM server
      targets.set(key, {
        key,
        runtime: "vllm",
        modelId: model.id,
        name: model.id,
        base: model.endpointUrl.replace(/\/+$/u, ""),
        source: model.providerModelId,
        port,
        ...task
      });
    }
  }
  return [...targets.values()];
};

type OllamaLoaded = { name: string; size: number; size_vram?: number; expires_at?: string };
type VllmProcess = { kind: "docker"; container: string } | { kind: "native"; pid: number };

/** What the engines report right now. */
type LiveState = {
  ollama: Map<string, OllamaLoaded[]>;
  ollamaSizes: Map<string, number>;
  triton: Map<string, Map<string, string>>;
  vllmReady: Set<string>;
  vllmProcess: Map<string, VllmProcess>;
  /** Measured memory, GiB, by target key. */
  measured: Map<string, { giB: number; exact: boolean }>;
};

export class LocalGpuScheduler {
  private readonly loading = new Map<string, number>();
  private readonly switching = new Set<string>();
  private machineInfo?: Promise<LocalMachine>;
  private pinTimer?: NodeJS.Timeout;

  constructor(private readonly options: LocalGpuSchedulerOptions) {}

  /** Keeps the models the admin runs on Ollama loaded (a chat request resets Ollama's keep_alive to its default). */
  start(intervalMs = 60_000): void {
    this.pinTimer = setInterval(() => void this.pinOllamaModels().catch(() => undefined), intervalMs);
    this.pinTimer.unref();
  }

  close(): void {
    if (this.pinTimer) clearInterval(this.pinTimer);
  }

  // ── Reading ─────────────────────────────────────────────────────────────

  async listNodes(): Promise<GpuNodeSchedule[]> {
    const [machine, modes] = await Promise.all([this.machine(), this.options.store.list()]);
    const residents = await this.listResidents(true);
    const setting = modes.get(machine.nodeName);
    return [
      {
        nodeName: machine.nodeName,
        product: machine.product,
        gpuMemoryGiB: machine.gpuMemoryGiB,
        hostMemoryGiB: machine.hostMemoryGiB,
        mode: setting ?? this.options.defaultMode,
        modeSource: setting ? "setting" : "default",
        residents
      }
    ];
  }

  /**
   * This machine as a GPU inventory row (the shape GET /api/admin/gpu/nodes
   * returns for a cluster node), for the deploy form's GPU profile — none
   * when it has no GPU.
   */
  async inventory(): Promise<LocalGpuInventoryRow[]> {
    const machine = await this.machine();
    if (machine.gpuMemoryGiB === null) return [];
    return [
      {
        node_name: machine.nodeName,
        gpu_product: machine.product,
        gpu_count: 1,
        gpu_allocatable: 1,
        gpu_memory_mb: Math.round(machine.gpuMemoryGiB * 1024),
        mig_strategy: null,
        driver_version: machine.kind === "unified" ? "Metal" : "unknown",
        cuda_version: "unknown",
        node_status: "READY",
        topology_zone: "local",
        instance_type: "local-machine",
        cpu_capacity: String(os.cpus().length),
        memory_capacity: `${Math.round(machine.hostMemoryGiB * 1024)}Mi`
      }
    ];
  }

  async node(nodeName: string): Promise<GpuNodeSchedule | undefined> {
    return (await this.listNodes()).find((node) => node.nodeName === nodeName);
  }

  private machine(): Promise<LocalMachine> {
    this.machineInfo ??= (this.options.machine ?? (() => detectLocalMachine(this.run)))();
    return this.machineInfo;
  }

  private get run(): CommandRunner {
    return this.options.run ?? defaultRun;
  }

  private get fetcher(): typeof fetch {
    return this.options.fetcher ?? fetch;
  }

  private async targets(): Promise<Target[]> {
    return localTargets(await this.options.catalog(), {
      ...(this.options.ollamaUrl ? { ollamaUrl: this.options.ollamaUrl } : {}),
      ...(this.options.tritonUrl ? { tritonUrl: this.options.tritonUrl } : {})
    });
  }

  /** `measure`: also read each running model's memory (docker stats etc.) — the admin page, not the chat path. */
  private async listResidents(measure: boolean, only?: Target[]): Promise<GpuResident[]> {
    const targets = only ?? (await this.targets());
    if (targets.length === 0) return [];
    const [machine, settings] = await Promise.all([this.machine(), this.readState()]);
    const live = await this.probe(targets, machine, measure);
    const residents = targets.map((target) => this.resident(target, live, settings.residents[target.key] ?? {}, machine));
    // Remember the highest measurement, for when the model isn't running
    // and so the figure doesn't fall with a low reading.
    let changed = false;
    for (const [key, { giB }] of live.measured) {
      const entry = (settings.residents[key] ??= {});
      if (entry.measuredGiB === undefined || giB - entry.measuredGiB >= 0.1) {
        entry.measuredGiB = round(giB);
        changed = true;
      }
    }
    if (changed) await this.writeState(settings);
    return residents;
  }

  private async probe(targets: Target[], machine: LocalMachine, measure: boolean): Promise<LiveState> {
    const live: LiveState = {
      ollama: new Map(),
      ollamaSizes: new Map(),
      triton: new Map(),
      vllmReady: new Set(),
      vllmProcess: new Map(),
      measured: new Map()
    };
    const json = async <T>(url: string, init?: RequestInit): Promise<T | undefined> => {
      try {
        const response = await this.fetcher(url, { ...init, signal: AbortSignal.timeout(5_000) });
        return response.ok ? ((await response.json()) as T) : undefined;
      } catch {
        return undefined;
      }
    };
    const bases = (runtime: Runtime) => [...new Set(targets.filter((target) => target.runtime === runtime).map((target) => target.base))];

    await Promise.all([
      ...bases("ollama").map(async (base) => {
        const ps = await json<{ models?: OllamaLoaded[] }>(`${base}/api/ps`);
        live.ollama.set(base, ps?.models ?? []);
        if (measure) {
          const tags = await json<{ models?: Array<{ name: string; size: number }> }>(`${base}/api/tags`);
          for (const model of tags?.models ?? []) live.ollamaSizes.set(`${base}|${model.name}`, model.size / GiB);
        }
      }),
      ...bases("triton").map(async (base) => {
        const index = await json<Array<{ name: string; state?: string }>>(`${base}/v2/repository/index`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        });
        live.triton.set(base, new Map((index ?? []).map((entry) => [entry.name, entry.state ?? "UNAVAILABLE"])));
      }),
      ...targets
        .filter((target) => target.runtime === "vllm")
        .map(async (target) => {
          const [ready, process] = await Promise.all([
            json<{ data?: unknown[] }>(`${target.base}/models`).then((models) => models !== undefined),
            this.vllmProcess(target.port!)
          ]);
          if (ready) live.vllmReady.add(target.key);
          if (process) live.vllmProcess.set(target.key, process);
        })
    ]);

    // Memory: an Ollama model's runner process holds it (Ollama's own
    // /api/ps figure can be far lower — 0.86 GiB for a model whose runner
    // holds 6 GiB, on 0.33); a vLLM reserves its share of the card
    // (--gpu-memory-utilization) or, on CPU, uses its container's memory;
    // a Triton's container is one model's only while just one is loaded.
    if (!measure) return live;
    const processes = targets.some((target) => target.runtime === "ollama") ? await this.run("ps", ["-axo", "rss=,command="]) : undefined;
    await Promise.all(
      targets.map(async (target) => {
        if (target.runtime === "ollama") {
          const loaded = this.ollamaLoaded(live, target);
          if (!loaded) return;
          const reported = (machine.kind === "discrete" ? loaded.size_vram ?? loaded.size : loaded.size) / GiB;
          const runnerGiB = machine.kind === "discrete" ? undefined : await this.ollamaRunnerGiB(target, processes);
          // Never below its weights file: on unified memory the runner's RSS
          // drops when macOS compresses or swaps an idle model out, and its
          // GPU buffers map the file rather than count in RSS — live, 0.08
          // GiB resident for a 3.26 GiB model that was still loaded.
          const weightsGiB = this.ollamaFileSize(live, target) ?? 0;
          live.measured.set(target.key, { giB: Math.max(reported, runnerGiB ?? 0, weightsGiB), exact: true });
        }
        if (target.runtime === "vllm") {
          const process = live.vllmProcess.get(target.key);
          if (!process || !live.vllmReady.has(target.key)) return;
          const args =
            process.kind === "docker"
              ? await this.run("docker", ["inspect", "--format", "{{json .Args}}", process.container])
              : await this.run("ps", ["-o", "args=", "-p", String(process.pid)]);
          const fraction = utilizationFlag(args);
          const gpuServer = machine.gpuMemoryGiB !== null && (process.kind === "native" || /--gpus|nvidia/u.test(args ?? "") || fraction !== undefined);
          if (gpuServer && machine.gpuMemoryGiB !== null) {
            live.measured.set(target.key, { giB: (fraction ?? VLLM_DEFAULT_UTILIZATION) * machine.gpuMemoryGiB, exact: true });
          } else if (process.kind === "docker") {
            const usage = parseDockerMemUsage(await this.run("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", process.container]));
            if (usage !== undefined) live.measured.set(target.key, { giB: usage, exact: true });
          }
        }
        if (target.runtime === "triton") {
          const states = live.triton.get(target.base);
          const ready = [...(states?.entries() ?? [])].filter(([, state]) => state === "READY");
          if (ready.length !== 1 || ready[0]![0] !== target.name) return;
          const container = await this.containerOnPort(Number(new URL(target.base).port || 80));
          const usage = container
            ? parseDockerMemUsage(await this.run("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", container]))
            : undefined;
          if (usage !== undefined) live.measured.set(target.key, { giB: usage, exact: false });
        }
      })
    );
    return live;
  }

  /** Resident memory of the Ollama runner serving `target` on this machine (its command line names the model's weights file). */
  private async ollamaRunnerGiB(target: Target, processes: string | undefined): Promise<number | undefined> {
    if (!processes) return undefined;
    try {
      const response = await this.fetcher(`${target.base}/api/show`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: target.name }),
        signal: AbortSignal.timeout(5_000)
      });
      const weights = /^FROM\s+(\S*blobs\S+)/mu.exec(((await response.json()) as { modelfile?: string }).modelfile ?? "")?.[1];
      const line = weights ? processes.split("\n").find((candidate) => candidate.includes(weights)) : undefined;
      const rssKiB = Number(line?.trim().split(/\s+/u)[0]);
      return rssKiB > 0 ? (rssKiB * 1024) / GiB : undefined;
    } catch {
      return undefined;
    }
  }

  private ollamaFileSize(live: LiveState, target: Target): number | undefined {
    return live.ollamaSizes.get(`${target.base}|${target.name}`) ?? live.ollamaSizes.get(`${target.base}|${target.name}:latest`);
  }

  private ollamaLoaded(live: LiveState, target: Target): OllamaLoaded | undefined {
    return live.ollama.get(target.base)?.find((model) => model.name === target.name || model.name === `${target.name}:latest`);
  }

  private resident(target: Target, live: LiveState, settings: ResidentSettings, machine: LocalMachine): GpuResident {
    const inFlight = this.loading.get(target.key);
    let state: GpuResident["state"];
    if (target.runtime === "ollama") {
      state = this.ollamaLoaded(live, target) ? "LOADED" : inFlight !== undefined ? "LOADING" : "UNLOADED";
    } else if (target.runtime === "triton") {
      const tritonState = live.triton.get(target.base)?.get(target.name);
      state = tritonState === "READY" ? "LOADED" : tritonState === "LOADING" || inFlight !== undefined ? "LOADING" : "UNLOADED";
    } else {
      state = live.vllmReady.has(target.key) ? "LOADED" : live.vllmProcess.has(target.key) || inFlight !== undefined ? "LOADING" : "UNLOADED";
    }

    // Budget: measured while it runs (exact — the highest reading kept, as
    // one taken while the model warms up or is swapped out is low), else
    // set by an admin, else last measured, else Ollama's model file size;
    // unknown otherwise.
    const measured = live.measured.get(target.key);
    const fileSize = target.runtime === "ollama" ? this.ollamaFileSize(live, target) : undefined;
    const [budget, budgetSource]: [number | undefined, GpuResident["budgetSource"]] =
      measured?.exact
        ? [round(Math.max(measured.giB, settings.measuredGiB ?? 0)), "runtime"]
        : settings.budgetGiB !== undefined
          ? [settings.budgetGiB, "annotation"]
          : measured
            ? [round(measured.giB), "annotation"]
            : settings.measuredGiB !== undefined
              ? [settings.measuredGiB, "annotation"]
              : fileSize !== undefined
                ? [round(fileSize), "annotation"]
                : [undefined, "unknown"];
    // On unified memory everything shares the GPU's memory; with a discrete
    // card the CPU Triton uses host RAM only; without a GPU everything does.
    const hostOnly = machine.kind === "cpu" || (machine.kind === "discrete" && target.runtime === "triton");
    const gpuMemoryGiB = hostOnly && machine.kind === "discrete" ? 0 : budget;
    return {
      deployment: target.key,
      namespace: target.runtime,
      modelId: target.modelId,
      nodeName: machine.nodeName,
      ...(gpuMemoryGiB !== undefined ? { gpuMemoryGiB } : {}),
      ...(hostOnly && budget !== undefined ? { hostMemoryGiB: budget } : {}),
      budgetSource,
      desiredReplicas: settings.desired === false ? 0 : 1,
      readyReplicas: state === "LOADED" ? 1 : 0,
      state,
      ...(settings.lastLoadSeconds !== undefined ? { lastLoadSeconds: settings.lastLoadSeconds } : {}),
      ...(inFlight !== undefined ? { loadStartedAt: new Date(inFlight).toISOString() } : {})
    };
  }

  private async vllmProcess(port: number): Promise<VllmProcess | undefined> {
    const container = await this.containerOnPort(port);
    if (container) return { kind: "docker", container };
    const pid = Number((await this.run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]))?.split("\n")[0]);
    return pid > 0 ? { kind: "native", pid } : undefined;
  }

  private async containerOnPort(port: number): Promise<string | undefined> {
    return (await this.run("docker", ["ps", "--filter", `publish=${port}`, "--format", "{{.Names}}"]))?.split("\n")[0] || undefined;
  }

  // ── Admission ───────────────────────────────────────────────────────────

  private fit(running: GpuResident[], node: GpuNodeSchedule): AdmissionResult {
    const gpu = node.gpuMemoryGiB !== null ? assessSharedFit(running, node.gpuMemoryGiB, node.nodeName) : { ok: true as const, totalGiB: 0 };
    return gpu.ok ? assessHostFit(running, node.hostMemoryGiB, node.nodeName) : gpu;
  }

  // ── Scheduling (the cluster scheduler's rules) ──────────────────────────

  async ensureModelReady(modelId: string): Promise<ModelReadiness> {
    const target = (await this.targets()).find((candidate) => candidate.modelId === modelId);
    if (!target) return { ready: true };
    const [resident] = await this.listResidents(false, [target]);
    if (!resident || resident.state === "LOADED") return { ready: true };
    const machine = await this.machine();
    const mode = (await this.options.store.list()).get(machine.nodeName) ?? this.options.defaultMode;
    if (mode === "SHARED") {
      if (resident.desiredReplicas === 0) {
        return {
          ready: false,
          reason: "NOT_RUNNING",
          modelId,
          message: `Model "${modelId}" is turned off on its GPU. An administrator can turn it on in Inference Providers → GPU Scheduling.`
        };
      }
      // Ollama loads a model on its first request itself.
      if (target.runtime === "ollama") return { ready: true };
      if (resident.state === "UNLOADED") void this.load(target).catch(() => undefined);
    } else if (resident.state === "UNLOADED") {
      void this.switchTo(target).catch(() => undefined);
    }
    const etaSeconds = resident.state === "LOADING" ? loadEtaSeconds(resident, this.now()) : resident.lastLoadSeconds ?? DEFAULT_LOAD_SECONDS;
    return {
      ready: false,
      reason: "LOADING",
      modelId,
      etaSeconds,
      message: `Loading model "${modelId}" (about ${etaSeconds} s). Your request will go through once it's ready.`
    };
  }

  async unavailableModelIds(): Promise<Set<string>> {
    const residents = await this.listResidents(false).catch(() => [] as GpuResident[]);
    return new Set(residents.filter((resident) => resident.state !== "LOADED" && resident.modelId).map((resident) => resident.modelId!));
  }

  async scaleModel(deployment: string, replicas: 0 | 1): Promise<{ ok: true } | { ok: false; reason: string }> {
    const target = (await this.targets()).find((candidate) => candidate.key === deployment);
    if (!target) return { ok: false, reason: `No local GPU model named "${deployment}".` };
    if (replicas === 0) {
      await this.setDesired(target.key, false);
      await this.unload(target);
      return { ok: true };
    }
    const [node] = await this.listNodes();
    if (!node || node.mode === "EXCLUSIVE") {
      void this.switchTo(target).catch(() => undefined);
      return { ok: true };
    }
    const resident = node.residents.find((candidate) => candidate.deployment === deployment)!;
    const running = node.residents.filter((candidate) => candidate.state !== "UNLOADED" && candidate.deployment !== deployment);
    const fit = this.fit([...running, resident], node);
    if (!fit.ok) return fit;
    await this.setDesired(target.key, true);
    void this.load(target).catch(() => undefined);
    return { ok: true };
  }

  async setMode(
    nodeName: string,
    mode: GpuMode,
    actor: string,
    selection: { keepLoaded?: string; runModels?: string[] } = {}
  ): Promise<{ ok: true; warning?: string } | { ok: false; reason: string }> {
    const node = await this.node(nodeName);
    if (!node) return { ok: false, reason: `No GPU node named "${nodeName}".` };
    const targets = new Map((await this.targets()).map((target) => [target.key, target]));
    if (mode === "SHARED") {
      const run = selection.runModels
        ? node.residents.filter((resident) => selection.runModels!.includes(resident.deployment))
        : node.residents.filter((resident) => resident.state !== "UNLOADED");
      const fit = this.fit(run, node);
      if (!fit.ok) return fit;
      await this.options.store.set(nodeName, mode, actor);
      const chosen = new Set(run.map((resident) => resident.deployment));
      for (const resident of node.residents) {
        const target = targets.get(resident.deployment);
        if (!target) continue;
        await this.setDesired(target.key, chosen.has(target.key));
        if (!chosen.has(target.key)) await this.unload(target);
        else if (resident.state === "UNLOADED") void this.load(target).catch(() => undefined);
      }
      return { ok: true };
    }
    const keep =
      node.residents.find((resident) => resident.deployment === selection.keepLoaded) ??
      node.residents.find((resident) => resident.state === "LOADED") ??
      node.residents.find((resident) => resident.state === "LOADING");
    await this.options.store.set(nodeName, mode, actor);
    for (const resident of node.residents.filter((candidate) => candidate !== keep)) {
      const target = targets.get(resident.deployment);
      if (!target) continue;
      await this.setDesired(target.key, false);
      await this.unload(target);
    }
    const keepTarget = keep ? targets.get(keep.deployment) : undefined;
    if (keepTarget && keep?.state === "UNLOADED") void this.switchTo(keepTarget).catch(() => undefined);
    const others = node.residents.filter((resident) => resident !== keep).length;
    return {
      ok: true,
      ...(others > 0
        ? {
            warning:
              `Only one of this GPU's ${node.residents.length} models is loaded at a time now. A request for another one ` +
              "switches to it, which reloads it — Auto pairing a text model with an image model here would switch on every turn."
          }
        : {})
    };
  }

  async setBudget(deployment: string, gpuMemoryGiB: number): Promise<{ ok: true } | { ok: false; reason: string; notFound?: true }> {
    const [node] = await this.listNodes();
    const resident = node?.residents.find((candidate) => candidate.deployment === deployment);
    if (!resident) return { ok: false, notFound: true, reason: `No local GPU model named "${deployment}".` };
    if (resident.budgetSource === "runtime") {
      return { ok: false, reason: `${resident.modelId ?? deployment} is running and holds ${resident.gpuMemoryGiB?.toFixed(1)} GiB, as measured; that's what it's counted at.` };
    }
    const state = await this.readState();
    (state.residents[deployment] ??= {}).budgetGiB = gpuMemoryGiB;
    await this.writeState(state);
    return { ok: true };
  }

  async placeNewModel(input: { deployment: string; gpuMemoryGiB: number }): Promise<
    { ok: true; nodeName: string; mode: GpuMode; cardGiB: number | null; warning?: string } | { ok: false; reason: string }
  > {
    const [node] = await this.listNodes();
    if (!node) return { ok: false, reason: "No local GPU." };
    if (node.gpuMemoryGiB === null) {
      return { ok: true, nodeName: node.nodeName, mode: node.mode, cardGiB: null, warning: "This machine has no GPU; placement not checked." };
    }
    if (node.mode === "EXCLUSIVE") {
      return input.gpuMemoryGiB <= node.gpuMemoryGiB
        ? { ok: true, nodeName: node.nodeName, mode: node.mode, cardGiB: node.gpuMemoryGiB }
        : { ok: false, reason: `${node.nodeName}: needs ${input.gpuMemoryGiB.toFixed(1)} GiB, the GPU has ${node.gpuMemoryGiB.toFixed(1)} GiB.` };
    }
    const running = node.residents.filter((resident) => resident.state !== "UNLOADED" && resident.deployment !== input.deployment);
    const fit = assessSharedFit(
      [...running, { deployment: input.deployment, namespace: "", gpuMemoryGiB: input.gpuMemoryGiB, budgetSource: "annotation", desiredReplicas: 1, readyReplicas: 0, state: "LOADING" }],
      node.gpuMemoryGiB,
      node.nodeName
    );
    return fit.ok ? { ok: true, nodeName: node.nodeName, mode: node.mode, cardGiB: node.gpuMemoryGiB } : { ok: false, reason: fit.reason };
  }

  async unloadOthers(nodeName: string, exceptDeployment: string): Promise<void> {
    void nodeName; // one local GPU
    const targets = await this.targets();
    const residents = await this.listResidents(false, targets);
    const others = targets.filter((target, index) => target.key !== exceptDeployment && residents[index]?.state !== "UNLOADED");
    for (const target of others) {
      await this.setDesired(target.key, false);
      await this.unload(target);
    }
    await Promise.all(others.map((target) => this.waitUnloaded(target)));
  }

  /** Exclusive: unload everything else, wait for its memory to be freed, then load `target`. One switch at a time. */
  async switchTo(target: Target): Promise<void> {
    const machine = await this.machine();
    if (this.switching.has(machine.nodeName)) return;
    this.switching.add(machine.nodeName);
    try {
      await this.unloadOthers(machine.nodeName, target.key);
      await this.setDesired(target.key, true);
      await this.load(target);
    } finally {
      this.switching.delete(machine.nodeName);
    }
  }

  // ── Engines ─────────────────────────────────────────────────────────────

  /** Loads `target` and waits until it serves; records how long that took. */
  private async load(target: Target): Promise<void> {
    if (this.loading.has(target.key)) return;
    const [current] = await this.listResidents(false, [target]);
    if (current?.state === "LOADED") return; // already serving: nothing to load or time
    const startedAt = this.now();
    this.loading.set(target.key, startedAt);
    try {
      if (target.runtime === "ollama") {
        await this.ollamaKeepAlive(target, -1, LOAD_TIMEOUT_MS);
      } else if (target.runtime === "triton") {
        const response = await this.fetcher(`${target.base}/v2/repository/models/${encodeURIComponent(target.name)}/load`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(LOAD_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`Triton could not load ${target.name}: HTTP ${response.status}`);
      } else if (!(await this.startVllm(target))) {
        return;
      }
      const state = await this.readState();
      (state.residents[target.key] ??= {}).lastLoadSeconds = Math.round((this.now() - startedAt) / 1000);
      await this.writeState(state);
    } finally {
      this.loading.delete(target.key);
    }
  }

  private async unload(target: Target): Promise<void> {
    this.loading.delete(target.key);
    if (target.runtime === "ollama") {
      await this.ollamaKeepAlive(target, 0, 60_000).catch(() => undefined);
    } else if (target.runtime === "triton") {
      await this.fetcher(`${target.base}/v2/repository/models/${encodeURIComponent(target.name)}/unload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(60_000)
      }).catch(() => undefined);
    } else {
      const process = await this.vllmProcess(target.port!);
      if (process?.kind === "docker") await this.run("docker", ["stop", process.container]);
      if (process?.kind === "native") await this.run("kill", [String(process.pid)]);
    }
  }

  private async waitUnloaded(target: Target): Promise<void> {
    const deadline = this.now() + UNLOAD_TIMEOUT_MS;
    while (this.now() < deadline) {
      const [resident] = await this.listResidents(false, [target]);
      if (!resident || resident.state === "UNLOADED") return;
      await this.sleep();
    }
  }

  /** Ollama loads (keep_alive -1: until unloaded) or unloads (0) a model with an empty request. */
  private async ollamaKeepAlive(target: Target, keepAlive: number, timeoutMs: number): Promise<void> {
    const embed = target.task === "embed";
    const response = await this.fetcher(`${target.base}/api/${embed ? "embed" : "generate"}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: target.name, keep_alive: keepAlive, ...(embed ? { input: "" } : {}), stream: false }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) throw new Error(`Ollama could not ${keepAlive === 0 ? "unload" : "load"} ${target.name}: HTTP ${response.status}`);
  }

  /** A local vLLM model's launch settings from its deploy (Model Factory), as a cluster pod's args. */
  async recordVllmLaunch(deployment: string, launch: { maxModelLen: number }): Promise<void> {
    const state = await this.readState();
    (state.residents[deployment] ??= {}).maxModelLen = launch.maxModelLen;
    await this.writeState(state);
  }

  /**
   * --max-model-len and --gpu-memory-utilization for a model's vLLM: what
   * it was deployed with, and its budget as a share of the memory vLLM
   * measures against (all of it on unified memory, the card on a discrete
   * GPU) — as the cluster's sharedGpuMemoryUtilization. Else the defaults.
   */
  private async vllmLaunch(target: Target): Promise<{ maxModelLen?: number; gpuMemoryUtilization?: number }> {
    const [settings, machine] = await Promise.all([this.readState().then((state) => state.residents[target.key] ?? {}), this.machine()]);
    const of = machine.kind === "unified" ? machine.hostMemoryGiB : machine.gpuMemoryGiB;
    const maxModelLen = settings.maxModelLen ?? this.options.vllm.maxModelLen;
    const gpuMemoryUtilization =
      settings.budgetGiB !== undefined && of ? Math.min(0.95, Math.max(0.05, Math.round((settings.budgetGiB / of) * 100) / 100)) : this.options.vllm.gpuMemoryUtilization;
    return { ...(maxModelLen ? { maxModelLen } : {}), ...(gpuMemoryUtilization ? { gpuMemoryUtilization } : {}) };
  }

  /** Starts the model's vLLM server (unless one is up on its port) and waits until it serves. */
  private async startVllm(target: Target): Promise<boolean> {
    if (!target.source) throw new Error(`No source model recorded for ${target.modelId}; start its vLLM with scripts/local/run-vllm-runtime.sh.`);
    if (!(await this.vllmProcess(target.port!))) {
      await mkdir(this.options.vllm.logDir, { recursive: true });
      const launch = await this.vllmLaunch(target);
      (this.options.startProcess ?? defaultStartProcess)(
        this.options.vllm.runScript,
        {
          VLLM_MODEL: target.source,
          VLLM_PORT: String(target.port),
          VLLM_CONTAINER_NAME: `federis-local-vllm-${target.port}`,
          ...(launch.maxModelLen ? { VLLM_MAX_MODEL_LEN: String(launch.maxModelLen) } : {}),
          ...(launch.gpuMemoryUtilization ? { VLLM_GPU_MEMORY_UTILIZATION: String(launch.gpuMemoryUtilization) } : {})
        },
        join(this.options.vllm.logDir, `vllm-${target.port}.log`)
      );
    }
    const startedAt = this.now();
    while (this.now() - startedAt < LOAD_TIMEOUT_MS) {
      await this.sleep();
      if (!this.loading.has(target.key)) return false; // stopped meanwhile
      const [resident] = await this.listResidents(false, [target]);
      if (resident?.state === "LOADED") return true;
      if (!(await this.vllmProcess(target.port!)) && this.now() - startedAt > VLLM_START_GRACE_MS) {
        throw new Error(`vLLM for ${target.modelId} exited; see ${join(this.options.vllm.logDir, `vllm-${target.port}.log`)}.`);
      }
    }
    return false;
  }

  /** Re-pins loaded Ollama models the admin runs: a chat request resets their keep_alive to Ollama's default. */
  async pinOllamaModels(): Promise<void> {
    const targets = (await this.targets()).filter((target) => target.runtime === "ollama");
    if (targets.length === 0) return;
    const settings = await this.readState();
    const machine = await this.machine();
    const live = await this.probe(targets, machine, false);
    const soon = this.now() + 24 * 60 * 60_000;
    for (const target of targets) {
      if (settings.residents[target.key]?.desired === false || this.loading.has(target.key)) continue;
      const loaded = this.ollamaLoaded(live, target);
      if (loaded && Date.parse(loaded.expires_at ?? "") < soon) await this.ollamaKeepAlive(target, -1, 60_000).catch(() => undefined);
    }
  }

  // ── State file ──────────────────────────────────────────────────────────

  private async setDesired(key: string, desired: boolean): Promise<void> {
    const state = await this.readState();
    (state.residents[key] ??= {}).desired = desired;
    await this.writeState(state);
  }

  private async readState(): Promise<StateFile> {
    try {
      const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as Partial<StateFile>;
      return { residents: parsed.residents ?? {} };
    } catch {
      return { residents: {} };
    }
  }

  private async writeState(state: StateFile): Promise<void> {
    await mkdir(dirname(this.options.stateFile), { recursive: true });
    await writeFile(this.options.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private sleep(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs ?? 3_000));
  }
}

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The local scheduler for this API (config FEDERIS_LOCAL_GPU_SCHEDULING_ENABLED), its Ollama keep-alive pinning stopped with the app. */
export const createLocalGpuScheduler = (
  app: { addHook(name: "onClose", hook: () => Promise<void>): unknown },
  config: Pick<
    ApiConfig,
    | "FEDERIS_GPU_DEFAULT_MODE"
    | "FEDERIS_OLLAMA_URL"
    | "FEDERIS_LOCAL_TRITON_URL"
    | "FEDERIS_LOCAL_GPU_SCHEDULING_STATE_FILE"
    | "FEDERIS_LOCAL_VLLM_MAX_MODEL_LEN"
    | "FEDERIS_LOCAL_VLLM_GPU_MEMORY_UTILIZATION"
  >,
  deps: Pick<LocalGpuSchedulerOptions, "catalog" | "store">
): LocalGpuScheduler => {
  const scheduler = new LocalGpuScheduler({
    ...deps,
    defaultMode: config.FEDERIS_GPU_DEFAULT_MODE,
    stateFile: config.FEDERIS_LOCAL_GPU_SCHEDULING_STATE_FILE ?? join(REPO_ROOT, ".federis", "local-gpu-scheduling.json"),
    ollamaUrl: config.FEDERIS_OLLAMA_URL,
    ...(config.FEDERIS_LOCAL_TRITON_URL ? { tritonUrl: config.FEDERIS_LOCAL_TRITON_URL } : {}),
    vllm: {
      runScript: join(REPO_ROOT, "scripts", "local", "run-vllm-runtime.sh"),
      logDir: join(REPO_ROOT, ".federis", "logs"),
      ...(config.FEDERIS_LOCAL_VLLM_MAX_MODEL_LEN ? { maxModelLen: config.FEDERIS_LOCAL_VLLM_MAX_MODEL_LEN } : {}),
      ...(config.FEDERIS_LOCAL_VLLM_GPU_MEMORY_UTILIZATION ? { gpuMemoryUtilization: config.FEDERIS_LOCAL_VLLM_GPU_MEMORY_UTILIZATION } : {})
    }
  });
  scheduler.start();
  app.addHook("onClose", async () => scheduler.close());
  return scheduler;
};
