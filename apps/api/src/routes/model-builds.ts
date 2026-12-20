import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod/v3";

import { requireRole } from "../middleware/require-role.js";
import { searchDirectoryPeople } from "../infrastructure/employee-directory.js";
import { requireRoles } from "./access-control.js";
import {
  ModelAccessScopeSchema,
  ModelMrmfMetadataSchema,
  ModelOriginSchema,
  ModelRiskFactorLevelSchema,
  ModelRiskTierSchema,
  rendersFromReferenceImages,
  runtimeSupportsModality,
  type ApprovedModelRuntimeTarget,
  ApprovedModelTaskSchema,
  type ApprovedModelTask,
  isPerceptionTritonBackend,
  normalizeCatalogModelId,
  perceptionServingFor,
  TritonBackendSchema,
  type Classification,
  type ModelAccessScope,
  type ModelRiskTier
} from "@federis/contracts";
import {
  PostgresDurableRecordRepository,
  type DurableRecord
} from "../infrastructure/durable-record-repository.js";
import { calculateMrmfRiskTier, isRiskTierAtLeast } from "../infrastructure/model-governance.js";
import {
  checkEndpointReachable,
  detectCapabilityConflictsViaDiscovery,
  fetchHuggingFaceJsonFile,
  logCapabilityDiscoveryResult,
  type CapabilityProfile,
  type HfDiscoveryOptions
} from "../infrastructure/capability-discovery.js";
import { hfChatTemplate } from "../infrastructure/hf-chat-template.js";
import { K8sClient } from "../infrastructure/k8s-client.js";
import { ModelDeploymentProvider, slug } from "../infrastructure/model-deployment-provider.js";
import { TritonModelDeploymentProvider, TritonDeploymentError, type TritonBackend, type TritonDeploymentTarget, type TritonLifecycleEvent } from "../infrastructure/triton-deployment-provider.js";
import { LocalTritonDeploymentProvider } from "../infrastructure/local-triton-deployment-provider.js";
import { assessGpuCapability, assessHostMemory, estimateKvCacheGiB, estimateRequiredVramGiB } from "../infrastructure/gpu-capability.js";
import type { GpuSchedulerApi } from "../infrastructure/gpu-scheduling.js";
import { deployOllamaModel, registerOllamaEndpoint } from "../infrastructure/ollama-deployment.js";
import { licenseOf } from "../infrastructure/ollama-discovery.js";
import { getMrmfRuntimeGate } from "../infrastructure/mrmf-runtime-gate.js";
import { syncModelCatalogToOpa, syncModelCatalogToInferenceGateway, maybeGrantPublicModelAccess, syncProviderForDeployedModel } from "./admin.js";
import { readClusterVllmState, VllmImageResolver } from "../infrastructure/vllm-image.js";
import { LocalVllmDeploymentTarget } from "../infrastructure/local-vllm-deployment.js";
import { LocalGpuScheduler } from "../infrastructure/local-gpu-scheduling.js";
import { DEFAULT_SERVING_NAMESPACE } from "../infrastructure/k8s-serving-helpers.js";
import { installationTenant, PrincipalTenantRefusedError, requirePrincipalTenant, tenancyFromConfig } from "../infrastructure/organization-tenant.js";
import { isPostgresPoolTimeout } from "../infrastructure/postgres-pool.js";
import {
  attestationDeployRefusal,
  businessCaseApprovalRefusal,
  businessCaseFromRequest,
  datasetLineageFromRequest,
  originOfRequest,
  vendorDeveloperOf
} from "../domain/mrmf/model-factory.js";
import { paginate, parseLimit, parsePage } from "../domain/pagination.js";
import { startPostDeploymentAssessment } from "./model-assessment-start.js";

/**
 * Parses the leading "<N>x" out of a free-text GPU config label like
 * "1x NVIDIA A100-SXM4 (80GB)" (apps/admin/src/components/ConfigPages.tsx's
 * dropdown values) — this UI never collects a structured GPU count field,
 * only this label, so this is the one honest way to derive a real
 * `nvidia.com/gpu` resource request from what the operator actually chose,
 * rather than inventing a fixed default regardless of their selection.
 */
/**
 * Estimates real pod memory (GiB) from the model's actual parameter count,
 * instead of a flat unconditional floor. The previous
 * `Math.max(16, tensorParallelSize * 16)` gave every TP=1 deploy exactly
 * 16GiB regardless of whether it was a 0.5B test model or a 13B production
 * one — on this cluster's g5.xlarge GPU node (~15.4GiB total memory,
 * confirmed via `kubectl describe node`), that flat 16GiB floor made
 * EVERY TP=1 deploy unschedulable, not just small ones.
 *
 * `sourceModelId` almost always encodes real size (Hugging Face's own
 * naming convention: "Qwen/Qwen2.5-1.5B-Instruct", "meta-llama/Llama-3.2-3B",
 * "google/gemma-2-9b-it") — a much more honest signal than a fixed number.
 * Falls back to the previous conservative 16GiB/TP-unit default when no
 * size can be parsed, rather than guess low for an unknown-size model.
 *
 * Memory here is HOST pod memory, not GPU VRAM (vLLM's `--tensor-parallel-
 * size` shards weights across that many GPUs' VRAM, handled separately by
 * the nvidia.com/gpu resource request) — this covers the HF download
 * staging, tokenizer, framework overhead, and KV-cache spillover that live
 * in host RAM. bytesPerParam of 1 for a quantized deploy (int8/int4/AWQ/
 * GPTQ all compress well below fp16's 2 bytes/param; 1 is a safe
 * conservative middle ground without parsing the specific scheme) vs 2 for
 * full-precision fp16/bf16, plus a fixed 4GiB overhead buffer, divided by
 * tensorParallelSize since sharding spreads the weight memory across that
 * many GPU workers rather than duplicating it per shard.
 */
/**
 * Parses the parameter count (in billions) out of a Hugging Face repo id
 * using its own naming convention (e.g. "Qwen/Qwen2.5-1.5B-Instruct" -> 1.5).
 * Shared by the host-memory estimate below and the GPU VRAM capability
 * check (gpu-capability.ts) so both read the same signal the same way.
 */
const HF_REPO_ID = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/;

const encodeHfRepoPath = (sourceModelId: string): string | undefined => {
  if (!HF_REPO_ID.test(sourceModelId) || sourceModelId.includes("..")) return undefined;
  return sourceModelId.split("/").map(encodeURIComponent).join("/");
};

export const parseParamsBillion = (sourceModelId: string): number | undefined => {
  const match = /(\d{1,6}(?:\.\d{1,4})?)\s{0,4}[Bb](?:illion)?(?:[-_]|$)/u.exec(sourceModelId.slice(0, 256));
  return match?.[1] ? parseFloat(match[1]) : undefined;
};

/**
 * Estimates GPU VRAM (not host pod memory) needed for the model's weights
 * on a single tensor-parallel shard — used by the pre-deploy GPU
 * capability check (gpu-capability.ts). Unlike estimateMemoryGiBFromModelId
 * below (host RAM, always returns a conservative floor even for an
 * unknown-size model), this returns undefined when the model id can't be
 * parsed — the capability check already has its own "assume ~7B" fallback
 * for that case, kept in one place instead of duplicated here.
 */
export const estimateWeightsVramGiB = (
  paramsBillion: number | undefined,
  tensorParallelSize: number,
  quantization: string | undefined
): number | undefined => {
  if (!paramsBillion || paramsBillion <= 0) return undefined;
  const bytesPerParam = quantization ? 1 : 2;
  return (paramsBillion * bytesPerParam) / Math.max(1, tensorParallelSize);
};

/**
 * GPU memory one vLLM model reserves on a shared (time-sliced) GPU: weights +
 * KV cache for a few concurrent sequences at the requested context + CUDA
 * graphs/activations/sampler, + the vision encoder's profiling pass for image
 * input. The Triton vllm backend divides this by the card's real memory at
 * startup (vllm_backend/model.py _gpu_memory_utilization), so one deploy
 * works on a 24 GB A10G and a 16 GB T4 alike. Undefined for an unparseable
 * model id — the backend keeps its fixed default then.
 */
export const estimateVllmGpuMemoryGiB = (
  paramsBillion: number | undefined,
  tensorParallelSize: number,
  quantization: string | undefined,
  contextLength: number,
  inputModalities?: Array<"text" | "image" | "video" | "audio">
): number | undefined => {
  const weightsGiB = estimateWeightsVramGiB(paramsBillion, tensorParallelSize, quantization);
  if (weightsGiB === undefined) return undefined;
  const kvCacheGiB = Math.max(0.5, 4 * estimateKvCacheGiB(paramsBillion, contextLength));
  const runtimeGiB = 1.5 + (inputModalities?.includes("image") ? 1.5 : 0);
  return Math.round((weightsGiB + kvCacheGiB + runtimeGiB) * 10) / 10;
};

export const estimateMemoryGiBFromModelId = (
  sourceModelId: string,
  tensorParallelSize: number,
  quantization: string | undefined,
  task?: "generate" | "embed",
  inputModalities?: Array<"text" | "image" | "video" | "audio">,
  // Host-RAM headroom for multimodal serving. The standalone vLLM server
  // keeps its default 4 GiB processor-output cache; the Triton vllm backend
  // disables that cache (every chat upload is a new image), leaving only
  // decoded images and the processor — pass 1 there.
  multimodalOverheadGiB = 4
): number => {
  const params = parseParamsBillion(sourceModelId);
  // A vision encoder (the image/video tower bolted onto the language model)
  // adds real memory overhead beyond the text-only estimate below — this is
  // a fixed headroom bump, not a per-model measurement, same conservative
  // spirit as the unknown-size fallbacks this function already uses.
  const visionOverheadGiB = inputModalities?.includes("image") || inputModalities?.includes("video") ? multimodalOverheadGiB : 0;
  const overheadGiB = 4 + visionOverheadGiB;
  if (params === undefined) {
    // Unknown size — an embedding/pooling model's repo id (e.g.
    // "BAAI/bge-m3") almost never encodes a parameter count the way a chat
    // model's does, and these architectures are consistently small
    // (BGE-M3 itself is ~2.2GB on disk) — the previous flat 16Gi fallback
    // (sized for an unknown-size LLM) requested MORE memory than this
    // cluster's GPU node has allocatable at all (~15.4Gi), permanently
    // stranding every embedding deploy in Pending with "Insufficient
    // memory," confirmed live. 6Gi is generous headroom for any embedding
    // model this platform is likely to serve without risking the same
    // unknown-size guess problem the chat-model branch below has.
    if (task === "embed") {
      return 6;
    }
    // Unknown-size chat model — keep the previous conservative default
    // rather than risk under-provisioning a model we can't estimate.
    return Math.max(16, tensorParallelSize * 16) + visionOverheadGiB;
  }
  const paramsBillion = params;
  const bytesPerParam = quantization ? 1 : 2;
  const weightsGiB = paramsBillion * bytesPerParam;
  const perShardGiB = weightsGiB / Math.max(1, tensorParallelSize);
  return Math.max(4, Math.ceil(perShardGiB + overheadGiB));
};

// Host RAM for a Triton pytorch_diffusion deploy. A diffusers repo id
// rarely carries a parameter count ("stabilityai/sdxl-turbo"), so
// estimateMemoryGiBFromModelId would fall to its 16Gi unknown-size default —
// more than a 16 GiB GPU node has allocatable, a permanently Pending pod.
// Sized instead from the repo's real weight files: per pipeline component
// (unet/, vae/, text_encoder/...), the file set DiffusionPipeline.
// from_pretrained loads without a `variant` (the backend passes none) —
// safetensors over .bin, all shards — which it holds in host RAM before
// moving the pipeline to the GPU, plus 3 GiB for torch/diffusers. 8Gi when
// the file list can't be read.
const DIFFUSION_FALLBACK_MEMORY_GIB = 8;
const WEIGHT_FILE = /^(?<stem>[^/]+?)(?:-\d{5}-of-\d{5})?\.(?<ext>safetensors|bin)$/u;
const VARIANT_FILE = /\.(?:fp16|bf16|fp32|non_ema|ema)\.(?:safetensors|bin)$/u;

// Size of the weight files a loader reads by default from a Hugging Face
// repo: per directory, safetensors over .bin, every shard, no precision
// variants (".fp16."). "components" = diffusers pipeline subdirectories
// (unet/, vae/, text_encoder/...); "root" = a transformers checkpoint's
// top-level shards. Undefined when the file list can't be read (egress
// denied, offline, gated) — callers fall back to parameter-count estimates.
export const hfDefaultWeightsGiB = async (
  sourceModelId: string,
  scope: "components" | "root",
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<number | undefined> => (await hfDefaultWeights(sourceModelId, scope, options))?.gib;

/**
 * hfDefaultWeightsGiB with the format the loader reads: "bin" (pickled
 * PyTorch weights, loaded whole into process memory) when any directory
 * has only .bin files, else "safetensors" (memory-mapped, streamed).
 */
export const hfDefaultWeights = async (
  sourceModelId: string,
  scope: "components" | "root",
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<{ gib: number; format: "safetensors" | "bin" } | undefined> => {
  const safeRepoPath = encodeHfRepoPath(sourceModelId);
  if (!safeRepoPath) return undefined;
  const url = `https://huggingface.co/api/models/${safeRepoPath}/tree/main?recursive=true`;
  if (options.egressPolicyEngine && !options.egressPolicyEngine.check(url).allowed) return undefined;
  try {
    const response = await (options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 8_000) });
    if (!response.ok) return undefined;
    const entries = (await response.json()) as Array<{ type?: string; path?: string; size?: number; lfs?: { size?: number } }>;
    const byDirectory = new Map<string, Array<{ ext: string; size: number }>>();
    for (const entry of entries) {
      if (entry.type !== "file" || !entry.path) continue;
      const slash = entry.path.lastIndexOf("/");
      if (scope === "components" ? slash <= 0 : slash !== -1) continue;
      const name = entry.path.slice(slash + 1);
      const match = WEIGHT_FILE.exec(name);
      if (!match || VARIANT_FILE.test(name)) continue;
      const directory = slash === -1 ? "" : entry.path.slice(0, slash);
      const files = byDirectory.get(directory) ?? [];
      files.push({ ext: match.groups!.ext!, size: entry.lfs?.size ?? entry.size ?? 0 });
      byDirectory.set(directory, files);
    }
    let bytes = 0;
    let format: "safetensors" | "bin" = "safetensors";
    for (const files of byDirectory.values()) {
      const preferred = files.some((f) => f.ext === "safetensors") ? "safetensors" : "bin";
      if (preferred === "bin") format = "bin";
      bytes += files.filter((f) => f.ext === preferred).reduce((sum, f) => sum + f.size, 0);
    }
    return bytes > 0 ? { gib: bytes / 2 ** 30, format } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * vLLM's tool-call and reasoning parsers for a chat template, from the
 * markup the template itself writes tool calls and thinking in — vLLM
 * (v0.31) serves `tools` only with a tool-call parser set, and a thinking
 * model's reasoning stays in `content` without a reasoning parser. Most
 * specific markup first (several families reuse "<tool_call>"); empty for
 * markup it doesn't know (no flags then, as before).
 */
export const servingParsersForChatTemplate = (
  template: string
): { toolCallParser?: string; reasoningParser?: string; chatTemplateKwargs?: Record<string, unknown> } => {
  const has = (marker: string): boolean => template.includes(marker);
  const thinks = has("<think>") || has("</think>");
  // A template with a thinking switch (Qwen3/3.5) is served with thinking
  // off by default: the platform's answers come within their token budget
  // instead of being spent on reasoning (an empty answer, live); a client
  // can still turn it on per request (chat_template_kwargs).
  const thinkingSwitch = has("enable_thinking");
  const parsers = (toolCallParser: string | undefined, reasoningParser: string | undefined) => ({
    ...(toolCallParser ? { toolCallParser } : {}),
    ...(reasoningParser ? { reasoningParser } : {}),
    ...(reasoningParser && thinkingSwitch ? { chatTemplateKwargs: { enable_thinking: false } } : {})
  });
  // Kimi-K2 (Instruct / Thinking)
  if (has("<|tool_calls_section_begin|>")) return parsers("kimi_k2", thinks ? "kimi_k2" : undefined);
  // DeepSeek: V3 / R1 write ```json arguments, V3.1 name<｜tool▁sep｜>arguments.
  if (has("<｜tool▁calls▁begin｜>")) {
    return has("```json") ? parsers("deepseek_v3", thinks ? "deepseek_r1" : undefined) : parsers("deepseek_v31", thinks ? "deepseek_v3" : undefined);
  }
  // gpt-oss (Harmony: analysis/final channels)
  if (has("<|channel|>") && has("<|call|>")) return parsers("openai", "openai_gptoss");
  // Granite 3.x <|tool_call|>, Granite 4 <tool_call>; thinking only when asked.
  if (has("<|start_of_role|>")) return parsers(has("<|tool_call|>") ? "granite" : has("<tool_call>") ? "granite4" : undefined, undefined);
  // GLM-4.5 (an argument per line) / GLM-4.7 (inline)
  if (has("<arg_key>")) return has("</arg_key>\n<arg_value>") ? parsers("glm45", thinks ? "glm45" : undefined) : parsers("glm47", thinks ? "glm47" : undefined);
  // Gemma 4 (thought channel) / FunctionGemma
  if (has("<|tool_call>")) return parsers("gemma4", has("<|channel>") ? "gemma4" : undefined);
  if (has("<start_function_call>")) return parsers("functiongemma", undefined);
  // Phi-4-mini
  if (has("<|tool|>")) return parsers("phi4_mini_json", undefined);
  // Qwen3-Coder / Qwen3.5 XML calls; JSON inside <tool_call> (Qwen2.5, Qwen3, Hermes)
  const qwenReasoning = thinks ? "qwen3" : undefined;
  if (has("<function=") && has("<parameter=")) return parsers("qwen3_coder", qwenReasoning);
  if (has("<tool_call>")) return parsers("hermes", qwenReasoning);
  if (has("[TOOL_CALLS]")) return parsers("mistral", undefined);
  // Llama 3.1 / 3.2 / 3.3: tool results come back in the "ipython" role.
  if (has("<|python_tag|>") || (has("<|start_header_id|>") && has("ipython"))) return parsers("llama3_json", undefined);
  return parsers(undefined, thinks ? "deepseek_r1" : undefined);
};

export const toolCallParserForChatTemplate = (template: string): string | undefined => servingParsersForChatTemplate(template).toolCallParser;
export const reasoningParserForChatTemplate = (template: string): string | undefined => servingParsersForChatTemplate(template).reasoningParser;

/**
 * The tool-call and reasoning parsers for a Hugging Face repo's chat
 * template (chat_template.jinja, else tokenizer_config.json's
 * chat_template). Empty when the template can't be read (egress denied,
 * offline, gated) or isn't recognised.
 */
export const hfServingParsers = async (
  sourceModelId: string,
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<{ toolCallParser?: string; reasoningParser?: string; chatTemplateKwargs?: Record<string, unknown> }> => {
  const template = await hfChatTemplate(sourceModelId, options);
  return template ? servingParsersForChatTemplate(template) : {};
};

/**
 * Whether a Hugging Face repo is a GGUF build (what llama.cpp loads): its
 * name says so, or its files include .gguf weights. A repo whose file list
 * can't be read is judged by its name alone.
 */
export const isGgufRepo = async (
  sourceModelId: string,
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<boolean> => {
  if (/gguf/iu.test(sourceModelId)) return true;
  const safeRepoPath = encodeHfRepoPath(sourceModelId);
  if (!safeRepoPath) return false;
  const url = `https://huggingface.co/api/models/${safeRepoPath}/tree/main?recursive=true`;
  if (options.egressPolicyEngine && !options.egressPolicyEngine.check(url).allowed) return false;
  try {
    const response = await (options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 8_000) });
    if (!response.ok) return false;
    const entries = (await response.json()) as Array<{ type?: string; path?: string }>;
    return entries.some((entry) => entry.type === "file" && /\.gguf$/iu.test(entry.path ?? ""));
  } catch {
    return false;
  }
};

/**
 * Size of a served model's persistent weights cache: the weights plus
 * headroom for tokenizer/processor files and a revision update, at least
 * 20 GiB. Unknown weights: 50 GiB (30 GiB for a GGUF repo, where llama.cpp
 * downloads a single quantized file).
 */
export const modelCacheGiB = (weightsGiB: number | undefined, gguf: boolean): number =>
  weightsGiB === undefined ? (gguf ? 30 : 50) : Math.max(20, Math.ceil(weightsGiB * 1.2 + 5));

/**
 * A CPU-only vLLM deploy: the whole model sits in RAM (bf16 safetensors as
 * published), plus the KV cache vLLM reserves (VLLM_CPU_KVCACHE_SPACE), the
 * shared-memory volume and the runtime. Weights from the repo's real files,
 * else 2 bytes per parameter.
 */
export const estimateVllmCpuSizing = async (input: {
  sourceModelId: string;
  contextLength: number;
  options?: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs">;
}): Promise<{ memoryGiB: number; kvCacheGiB: number; weightsGiB: number | undefined }> => {
  const paramsBillion = parseParamsBillion(input.sourceModelId);
  const weightsGiB =
    (await hfDefaultWeightsGiB(input.sourceModelId, "root", input.options)) ??
    (paramsBillion !== undefined ? paramsBillion * 2 : undefined);
  const kvCacheGiB = Math.min(8, Math.max(1, Math.ceil(estimateKvCacheGiB(paramsBillion, input.contextLength) * 4)));
  // weights (a vision encoder's included in the repo's files) + KV + 0.5 GiB
  // shared memory + 1.5 GiB runtime.
  const memoryGiB = Math.ceil((weightsGiB ?? 8) + kvCacheGiB + 0.5 + 1.5);
  return { memoryGiB, kvCacheGiB, weightsGiB };
};

export const estimateDiffusionMemoryGiB = async (
  sourceModelId: string,
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<number> => (await estimateDiffusionSizing(sourceModelId, options)).memoryGiB;

/**
 * Host RAM and GPU memory for a diffusion deploy from the repo's real weight
 * files. Host: the backend loads a GPU pipeline straight onto the device
 * (device_map="cuda"), so RAM holds the process plus a share of the weights
 * in flight, not the whole pipeline. GPU: the weights plus the working
 * memory generation holds on to — live, FLUX.2-klein-4B (about 15 GiB of
 * weights) held 20.6 GiB after generating at 1024px: weights + 35%, at
 * least 3 GiB for small pipelines. Unknown weights: no GPU budget (GPU
 * scheduling then counts the model as the whole card).
 */
export const estimateDiffusionSizing = async (
  sourceModelId: string,
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<{ memoryGiB: number; gpuMemoryGiB?: number }> => {
  const weightsGiB = await hfDefaultWeightsGiB(sourceModelId, "components", options);
  if (weightsGiB === undefined) return { memoryGiB: DIFFUSION_FALLBACK_MEMORY_GIB };
  return {
    memoryGiB: Math.max(4, Math.ceil(3 + 0.25 * weightsGiB)),
    gpuMemoryGiB: Math.ceil((weightsGiB + Math.max(3, 0.35 * weightsGiB)) * 10) / 10
  };
};

// Host RAM and GPU memory for a Triton vllm-backend deploy, from the repo's
// real weight files when they can be read (a 4-bit AWQ 7B is 5.2 GiB, not
// the 7 GiB a parameter count at 1 byte/param implies). Host RAM is
// calibrated on the live pods, where vLLM streams weights to the GPU and the
// process itself stays small: Llama-3.2-1B (2.3 GiB weights) used 2.9 GiB,
// Qwen2-VL-2B (4.1 GiB) 4.2 GiB against 6 and 9 GiB requested — about
// 2 GiB + half the weights, reserved at 1.5x for load-time peaks, +0.5 GiB
// for an image processor. GPU memory: the real weights per shard + KV cache
// + runtime (estimateVllmGpuMemoryGiB's terms). Parameter-count estimates
// when the file list isn't readable.
export const estimateTritonVllmSizing = async (input: {
  sourceModelId: string;
  tensorParallelSize: number;
  quantization: string | undefined;
  contextLength: number;
  task?: "generate" | "embed";
  inputModalities?: Array<"text" | "image" | "video" | "audio">;
  options?: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs">;
  /** GPU memory beyond weights and KV cache on the serving runtime (default: CUDA vLLM's, measured on an A10G). */
  runtimeGiB?: number;
}): Promise<{ memoryGiB: number; gpuMemoryGiB?: number }> => {
  const paramsBillion = parseParamsBillion(input.sourceModelId);
  const vision = input.inputModalities?.includes("image") ?? false;
  const weightsGiB = await hfDefaultWeightsGiB(input.sourceModelId, "root", input.options);
  if (weightsGiB === undefined) {
    const gpuMemoryGiB = estimateVllmGpuMemoryGiB(paramsBillion, input.tensorParallelSize, input.quantization, input.contextLength, input.inputModalities);
    return {
      memoryGiB: estimateMemoryGiBFromModelId(input.sourceModelId, input.tensorParallelSize, input.quantization, input.task, input.inputModalities, 1),
      ...(gpuMemoryGiB ? { gpuMemoryGiB } : {})
    };
  }
  const shardGiB = weightsGiB / Math.max(1, input.tensorParallelSize);
  const memoryGiB = Math.max(4, Math.ceil(1.5 * (2 + 0.5 * shardGiB) + (vision ? 0.5 : 0)));
  const kvCacheGiB = Math.max(0.5, 4 * estimateKvCacheGiB(paramsBillion, input.contextLength));
  const gpuMemoryGiB = Math.round((shardGiB + kvCacheGiB + (input.runtimeGiB ?? 1.5) + (vision ? 1.5 : 0)) * 10) / 10;
  return { memoryGiB, gpuMemoryGiB };
};

// GPU vLLM sizing, measured on an A10G (vLLM 0.31, Qwen3.5-4B with image
// input): its 8.68 GiB of weight files took 10.0 GiB on the GPU (×1.15 —
// buffers kept at higher precision); activations, CUDA graphs and the vision
// encoder's profiling took ~3.4 GiB more; host memory held 5.5 GiB of
// process memory (the weights only pass through reclaimable page cache).
const GPU_WEIGHTS_PER_FILE_GIB = 1.15;
/** GPU memory beyond weights and KV cache: CUDA context, activations, CUDA graphs (+ vision encoder). */
const vllmGpuRuntimeGiB = (task: string, inputModalities?: Array<"text" | "image" | "video" | "audio">): number =>
  task === "embed" ? 1.5 : 2 + (inputModalities?.includes("image") || inputModalities?.includes("video") ? 2 : 0);
/**
 * Host memory a GPU vLLM pod needs: the server and tokenizer/processor (+
 * the multimodal processor cache), + the weights themselves when they're
 * pickled .bin files, which load whole into process memory (bge-m3's 2.3 GB
 * pytorch_model.bin was OOM-killed at 5Gi, live) — safetensors stream
 * through reclaimable page cache.
 */
export const gpuVllmHostMemoryGiB = (
  inputModalities?: Array<"text" | "image" | "video" | "audio">,
  binWeightsGiB = 0
): number => Math.ceil(5 + (inputModalities?.includes("image") || inputModalities?.includes("video") ? 4 : 0) + binWeightsGiB);

export const parseGpuCountFromConfig = (gpuConfig: string | undefined): number => {
  const trimmed = (gpuConfig ?? "").trim();
  // "CPU Fallback (llama.cpp)" (ConfigPages.tsx's fixed fallback option) and
  // any real CPU-only profile from the live GPU inventory dropdown never
  // start with "Nx" — without this check they fell through to the same
  // default as an unparseable value below, silently requesting 1 GPU for
  // an explicitly CPU-only selection.
  if (/cpu/iu.test(trimmed)) return 0;
  const match = /^(\d+)x/u.exec(trimmed);
  return match?.[1] ? Math.max(1, parseInt(match[1], 10)) : 1;
};

/**
 * Backend/capability compatibility gate — fails closed BEFORE any
 * Kubernetes resource is created when the chosen `tritonBackend` plainly
 * cannot serve what the source model actually is, instead of letting an
 * operator discover the mismatch only once the pod is already running and
 * producing garbage output (e.g. a text-only LLM behind the
 * `pytorch_diffusion` backend, which would "succeed" at the k8s level and
 * then fail every real inference request).
 *
 * Deliberately conservative, matching this module's existing
 * heuristic-evidence philosophy (see capability-discovery.ts's
 * `detectModalitiesFromSourceModelId` comment): only blocks on *positive*
 * evidence of an actual mismatch (a confirmed capability on one axis and a
 * confirmed absence on the other), never on mere absence of evidence
 * (UNKNOWN) — discovery being unreachable, gated, or simply not covering a
 * given architecture must never block a deploy that would otherwise work.
 */
export const assertTritonBackendCapabilityCompatible = (
  tritonBackend: TritonBackend,
  profile: CapabilityProfile,
  input: { modelId: string; sourceModelId: string; inputModalities?: Array<"text" | "image" | "video" | "audio"> }
): void => {
  // A perception backend (owlv2) serves its own task (detection, not chat),
  // whatever the model card's generation modalities say.
  if (isPerceptionTritonBackend(tritonBackend)) return;
  // Declared input the chosen backend can't carry is a mismatch regardless
  // of discovery: only the vllm backend reads images (in `messages`), the
  // diffusion backend renders from one (a reference image — an edit, e.g.
  // FLUX.2-klein), and none takes video or audio (see runtimeSupportsModality).
  const target = { runtimeTarget: "triton", tritonBackend };
  const uncarried = (input.inputModalities ?? []).filter(
    (modality): modality is "image" | "video" | "audio" =>
      modality !== "text" &&
      !(modality === "image" && rendersFromReferenceImages(target)) &&
      runtimeSupportsModality(target, modality, "input") === false
  );
  if (uncarried.length > 0) {
    throw new TritonDeploymentError({
      category: "UNSUPPORTED_CAPABILITY",
      modelId: input.modelId,
      tritonBackend,
      phase: "capability-validation",
      details:
        `The "${tritonBackend}" Triton backend can't take ${uncarried.join("/")} input` +
        (uncarried.includes("image") ? ` — deploy ${input.sourceModelId} on the "vllm" backend for image input.` : ".")
    });
  }
  if (profile.discoveryError) return; // fail-open on unreachable/blocked discovery, same posture as everywhere else in this module
  // A discovered vision model can't even load on the text pytorch backend
  // (AutoModelForCausalLM has no vision tower).
  if (tritonBackend === "pytorch" && profile.inputModalities.image === "SUPPORTED") {
    throw new TritonDeploymentError({
      category: "UNSUPPORTED_CAPABILITY",
      modelId: input.modelId,
      tritonBackend,
      phase: "capability-validation",
      details: `${input.sourceModelId} is discovered as a vision model — the "pytorch" text backend can't serve it; deploy it on the "vllm" backend.`
    });
  }
  const producesVisualOutput = profile.outputModalities.image === "SUPPORTED" || profile.outputModalities.video === "SUPPORTED";
  const producesTextOutput = profile.outputModalities.text === "SUPPORTED";

  if (tritonBackend === "pytorch_diffusion" && producesTextOutput && !producesVisualOutput) {
    throw new TritonDeploymentError({
      category: "UNSUPPORTED_CAPABILITY",
      modelId: input.modelId,
      tritonBackend,
      phase: "capability-validation",
      details: `${input.sourceModelId} is discovered as a text-generation model (no image/video output evidence) — the "pytorch_diffusion" backend cannot serve it.`
    });
  }
  if ((tritonBackend === "vllm" || tritonBackend === "pytorch") && producesVisualOutput && !producesTextOutput) {
    throw new TritonDeploymentError({
      category: "UNSUPPORTED_CAPABILITY",
      modelId: input.modelId,
      tritonBackend,
      phase: "capability-validation",
      details: `${input.sourceModelId} is discovered as an image/video-generation model (no text-output evidence) — the "${tritonBackend}" text-generation backend cannot serve it.`
    });
  }
};

/**
 * Same conservative, positive-evidence-only pattern as
 * assertTritonBackendCapabilityCompatible above, applied to the vLLM
 * `--task` deploy flag — real, confirmed-live incident this guards
 * against: a model was deployed with `task` mismatched against what it
 * actually is (an embedding endpoint registered/chosen as a chat model),
 * because nothing checked the admin's choice against the source model's
 * own real metadata before provisioning it. Deliberately a validation
 * backstop, not the primary resolution mechanism — the admin UI's
 * discover-capabilities pre-fill (model-monitoring.ts) is what's meant to
 * get the choice right in the first place; this is what catches it if
 * that's skipped, overridden incorrectly, or called directly via the API.
 */
export const assertVllmTaskCapabilityCompatible = (
  task: "generate" | "embed",
  profile: CapabilityProfile,
  input: { modelId: string; sourceModelId: string }
): void => {
  if (profile.discoveryError) return; // fail-open on unreachable/blocked discovery, same posture as everywhere else in this module
  const generateSupported = profile.tasks.generate === "SUPPORTED";
  const embedSupported = profile.tasks.embed === "SUPPORTED";

  if (task === "embed" && generateSupported && !embedSupported) {
    throw new Error(
      `vLLM deployment rejected for model=${input.modelId}: task="embed" was chosen, but ${input.sourceModelId} is discovered ` +
        `as a text-generation model (pipeline_tag/config evidence supports "generate", not "embed") — deploying it with ` +
        `task="embed" would serve it as an embedding model it is not.`
    );
  }
  if (task === "generate" && embedSupported && !generateSupported) {
    throw new Error(
      `vLLM deployment rejected for model=${input.modelId}: task="generate" was chosen, but ${input.sourceModelId} is discovered ` +
        `as an embedding model (pipeline_tag/config evidence supports "embed", not "generate") — deploying it with ` +
        `task="generate" would serve it as a chat model it is not.`
    );
  }
};

/**
 * Runtimes that are already running somewhere else: a deploy registers
 * their endpoint (checked reachable first) instead of provisioning one.
 */
export const ENDPOINT_RUNTIMES = ["external_openai", "external_anthropic", "nvidia_nim", "ray_serve"] as const;
const isEndpointRuntime = (runtimeTarget: string): boolean => (ENDPOINT_RUNTIMES as readonly string[]).includes(runtimeTarget);

/**
 * PRD-disclosed gap, now closed for `runtimeTarget: "vllm"` AND
 * `runtimeTarget: "triton"` (triton-deployment-provider.ts) — previously
 * every deploy path here just wrote a guessed cluster-DNS URL into the
 * catalog without ever provisioning anything. Real deploys are attempted
 * only when the caller didn't already supply an `endpointUrl` — an explicit
 * endpoint means "register something already running elsewhere," a
 * legitimate, distinct use case this must not override. `ray_serve`
 * still has no real deploy implementation in this repo — fail
 * closed with a clear error instead of silently pretending, same principle
 * as CloudDatasetStorageVerifier's az/gs handling. `mock`/`external_openai`/
 * `external_anthropic` need no infra at all.
 */
export async function resolveDeploymentEndpoint(
  provider: ModelDeploymentProvider | undefined,
  input: {
    adminRegistryForVisibility?: {
      recordGpuQueueEntry?(modelId: string, requestedGpuCount: number, reason: string): unknown;
      recordCapabilityEvidence?(modelId: string, profile: CapabilityProfile, revision?: string): unknown;
    };
    modelId: string;
    sourceModelId: string;
    runtimeTarget: "vllm" | "triton" | "ollama" | "ray_serve" | "mock" | "external_openai" | "external_anthropic" | "nvidia_nim" | "bedrock";
    explicitEndpointUrl: string | undefined;
    gpuConfig: string | undefined;
    tensorParallelSize: number;
    contextLength: number;
    quantization: string | undefined;
    task?: ApprovedModelTask;
    inputModalities?: Array<"text" | "image" | "video" | "audio">;
    egressPolicyEngine?: { check(url: string): { allowed: boolean; reason: string } };
    integrationFetcher?: typeof fetch;
    /** Required (superRefine-enforced at the schema layer) when runtimeTarget === "triton" and no explicitEndpointUrl is given — see triton-deployment-provider.ts's TritonBackend. */
    tritonBackend?: TritonBackend;
    tritonProvider?: TritonDeploymentTarget;
    /** GPU scheduling (shared / exclusive per GPU node) — places a GPU deploy and checks it fits. */
    gpuScheduler?: GpuSchedulerApi;
    /** vLLM on this machine when there's no Kubernetes (local-vllm-deployment.ts). */
    localVllm?: LocalVllmDeploymentTarget;
    /** Ollama's address, for runtimeTarget "ollama" (config FEDERIS_OLLAMA_URL; a given endpointUrl wins). */
    ollamaUrl?: string;
    /** Picks the vLLM image of a GPU deploy (vllm-image.ts); without it, the provider's default. */
    vllmImageResolver?: VllmImageResolver;
    /** Structured deployment-lifecycle logging (Fastify's `request.log`-shaped) — Triton branch only; see triton-deployment-provider.ts's TritonLifecycleEvent for which phases are emitted and why. Optional/no-op by default so every existing caller/test is unaffected. */
    logger?: { info: (meta: Record<string, unknown>, msg: string) => void };
  }
): Promise<{
  endpointUrl: string;
  realDeploySucceeded: boolean;
  capabilityWarning?: string;
  /** What the runtime itself reports the model can do (Ollama's /api/show) — recorded instead of the operator's guess. */
  discovered?: { inputModalities: Array<"text" | "image">; task: "generate" | "embed" };
  /** The license the model ships with (Ollama), recorded instead of the operator's declaration. */
  discoveredLicense?: string;
  /** Which runtime image served the model and why (GPU vLLM), for the catalog notes. */
  runtimeNote?: string;
  /** A local vLLM server to start once the model is in the catalog (startLocalVllm). */
  localStart?: { deployment: string; contextLength: number; gpuMemoryGiB?: number };
}> {
  // Ollama is an engine the platform talks to, on or off a cluster: the
  // model is pulled into it if needed and served from its /v1 endpoint.
  // An explicit endpoint registers an Ollama that's already serving the
  // model (no pull), at its real /v1 address.
  if (input.runtimeTarget === "ollama" && input.explicitEndpointUrl) {
    const registered = await registerOllamaEndpoint({
      model: input.sourceModelId,
      servedAs: input.modelId,
      contextLength: input.contextLength,
      endpointUrl: input.explicitEndpointUrl,
      ...(input.integrationFetcher ? { fetcher: input.integrationFetcher } : {}),
      ...(input.egressPolicyEngine ? { egressPolicyEngine: input.egressPolicyEngine } : {})
    });
    const shippedLicense = licenseOf(registered.licenseTexts ?? []);
    return {
      endpointUrl: registered.endpointUrl,
      realDeploySucceeded: false,
      ...(shippedLicense ? { discoveredLicense: shippedLicense } : {}),
      ...(registered.capabilities
        ? { discovered: { inputModalities: registered.capabilities.inputModalities, task: registered.capabilities.task } }
        : {})
    };
  }
  if (input.runtimeTarget === "ollama") {
    const deployment = await deployOllamaModel({
      model: input.sourceModelId,
      servedAs: input.modelId,
      contextLength: input.contextLength,
      ollamaUrl: input.ollamaUrl ?? "http://localhost:11434",
      ...(input.integrationFetcher ? { fetcher: input.integrationFetcher } : {}),
      ...(input.egressPolicyEngine ? { egressPolicyEngine: input.egressPolicyEngine } : {})
    });
    input.logger?.info(
      { modelId: input.modelId, sourceModelId: input.sourceModelId, pulled: deployment.pulled, capabilities: deployment.capabilities },
      "ollamaModelDeployed"
    );
    const shippedLicense = licenseOf(deployment.licenseTexts);
    return {
      endpointUrl: deployment.endpointUrl,
      realDeploySucceeded: true,
      discovered: { inputModalities: deployment.inputModalities, task: deployment.task },
      ...(shippedLicense ? { discoveredLicense: shippedLicense } : {})
    };
  }
  if (input.explicitEndpointUrl) {
    // Real, confirmed-live gap this closes: an external endpoint
    // (external_openai/external_anthropic — the only runtime targets that
    // reach this function with an explicit endpoint required by the
    // request schema's own superRefine) was previously registered with
    // zero reachability check at all — a typo'd or genuinely offline URL
    // became an ACTIVE catalog entry, indistinguishable from a real,
    // working deployment until a real chat/assessment request hit it and
    // failed. Hard block, same posture as the GPU-capacity check below
    // failing a vllm/triton deploy before it ever writes anything.
    if (isEndpointRuntime(input.runtimeTarget)) {
      const reachability = await checkEndpointReachable(input.explicitEndpointUrl, {
        egressPolicyEngine: input.egressPolicyEngine,
        fetcher: input.integrationFetcher
      });
      if (!reachability.reachable) {
        throw new Error(
          `Endpoint unreachable for model=${input.modelId}: ${input.explicitEndpointUrl} — ${reachability.error ?? "no response received"}. ` +
            `Deployment refused; verify the URL and network/egress access before retrying.`
        );
      }
    }
    return { endpointUrl: input.explicitEndpointUrl, realDeploySucceeded: false };
  }

  const guessedEndpoint =
    input.runtimeTarget === "vllm"
      ? `http://federis-vllm.inference-services.svc.cluster.local:8000/v1`
      : input.runtimeTarget === "triton"
      ? // :8000 is Triton's real HTTP port (:8001 is grpc) — fixed to match
        // the real /v2/models/<id> HTTP inference path the deploy path
        // below actually returns.
        `http://triton-model-${slug(input.modelId)}.inference-services.svc.cluster.local:8000/v2/models/${input.modelId}`
      : `http://localhost:8000/v1`;

  if (input.runtimeTarget === "mock" || input.runtimeTarget === "external_openai" || input.runtimeTarget === "external_anthropic") {
    return { endpointUrl: guessedEndpoint, realDeploySucceeded: false };
  }
  // Bedrock is reached by model id through the gateway's own Bedrock
  // credentials (SigV4) — there is no endpoint to deploy or record.
  if (input.runtimeTarget === "bedrock") {
    return { endpointUrl: "", realDeploySucceeded: false };
  }
  if (input.runtimeTarget === "nvidia_nim") {
    throw new Error(`NVIDIA NIM deploys register a running NIM endpoint — supply its endpoint URL for model=${input.modelId}.`);
  }

  if (input.runtimeTarget === "triton") {
    if (!input.tritonProvider) {
      // local-demo profile, or otherwise not wired to a real cluster — same
      // guessed URL as before, honest given there is no real cluster to
      // deploy onto in that profile.
      return { endpointUrl: guessedEndpoint, realDeploySucceeded: false };
    }
    if (!input.tritonBackend) {
      throw new Error(
        `A tritonBackend (${TritonBackendSchema.options.join(" | ")}) is required to deploy to Triton — see triton-deployment-provider.ts.`
      );
    }
    const tritonBackend = input.tritonBackend;
    const emitTritonEvent = (event: TritonLifecycleEvent, meta: Record<string, unknown>): void =>
      input.logger?.info({ ...meta, deploymentId: `${input.modelId}@${tritonBackend}` }, event);

    // Discovery runs BEFORE any Kubernetes resource is created (moved ahead
    // of the deploy call — previously only run afterward, purely to record
    // evidence) so assertTritonBackendCapabilityCompatible below can fail
    // closed on an obvious backend/model mismatch without ever standing up
    // a pod that would just fail every real inference request instead.
    const { warning: tritonCapabilityConflict, profile: tritonCapabilityProfile } = await detectCapabilityConflictsViaDiscovery(
      input.sourceModelId,
      input.inputModalities,
      { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher }
    );
    assertTritonBackendCapabilityCompatible(tritonBackend, tritonCapabilityProfile, input);

    const gpuCountTriton = parseGpuCountFromConfig(input.gpuConfig);
    const paramsBillionTriton = parseParamsBillion(input.sourceModelId);
    emitTritonEvent("deploymentRequested", { modelId: input.modelId, sourceModelId: input.sourceModelId, tritonBackend, gpuCount: gpuCountTriton });
    // Cluster capacity checks need a cluster; a local Triton has none to check.
    const tritonK8sClient = input.tritonProvider.k8sClient;
    const capabilityTriton: Awaited<ReturnType<typeof assessGpuCapability>> = !tritonK8sClient
      ? { ok: true }
      : await assessGpuCapability(tritonK8sClient, {
      gpuCount: gpuCountTriton,
      weightsGiB: estimateWeightsVramGiB(paramsBillionTriton, input.tensorParallelSize, input.quantization),
      paramsBillion: paramsBillionTriton,
      contextLength: input.contextLength
    });
    input.logger?.info({ modelId: input.modelId, tritonBackend, gpuCount: gpuCountTriton, ok: capabilityTriton.ok }, "gpuCapacityChecked");
    if (!capabilityTriton.ok) {
      void input.adminRegistryForVisibility?.recordGpuQueueEntry?.(input.modelId, gpuCountTriton, capabilityTriton.reason);
      throw new TritonDeploymentError({
        category: "GPU_CAPACITY_UNAVAILABLE",
        modelId: input.modelId,
        tritonBackend,
        phase: "gpu-capacity-check",
        details: capabilityTriton.reason
      });
    }
    const sizingOptions = {
      ...(input.integrationFetcher ? { fetcher: input.integrationFetcher } : {}),
      ...(input.egressPolicyEngine ? { egressPolicyEngine: input.egressPolicyEngine } : {})
    };
    const tritonSizing: { memoryGiB: number; gpuMemoryGiB?: number } =
      tritonBackend === "pytorch_diffusion"
        ? await estimateDiffusionSizing(input.sourceModelId, sizingOptions)
        : tritonBackend === "vllm"
          ? await (async () => {
              const sizing = await estimateTritonVllmSizing({
                sourceModelId: input.sourceModelId,
                tensorParallelSize: input.tensorParallelSize,
                quantization: input.quantization,
                contextLength: input.contextLength,
                ...(input.task === "generate" || input.task === "embed" ? { task: input.task } : {}),
                ...(input.inputModalities ? { inputModalities: input.inputModalities } : {}),
                options: sizingOptions
              });
              // GPU memory is only meaningful on a GPU deploy.
              return gpuCountTriton > 0 ? sizing : { memoryGiB: sizing.memoryGiB };
            })()
          : {
              memoryGiB: estimateMemoryGiBFromModelId(input.sourceModelId, input.tensorParallelSize, input.quantization, input.task === "detect" || input.task === "transcribe" ? undefined : input.task, input.inputModalities, 1)
            };
    // Refuse up front when no GPU node can ever hold this pod's host memory —
    // otherwise the Deployment sits Pending forever ("Insufficient memory").
    const hostMemory: Awaited<ReturnType<typeof assessHostMemory>> = !tritonK8sClient
      ? { ok: true }
      : await assessHostMemory(tritonK8sClient, {
      memoryGiB: tritonSizing.memoryGiB,
      gpuNodesOnly: gpuCountTriton > 0,
      namespace: "inference-services",
      replacingDeployment: `triton-model-${slug(input.modelId)}`
    });
    if (!hostMemory.ok) {
      throw new TritonDeploymentError({
        category: "GPU_CAPACITY_UNAVAILABLE",
        modelId: input.modelId,
        tritonBackend,
        phase: "gpu-capacity-check",
        details: hostMemory.reason
      });
    }
    // GPU scheduling: which GPU this goes on, and that it fits there — on a
    // shared GPU alongside what's already running, on an exclusive one by
    // itself (whatever is loaded there is unloaded first).
    const tritonDeployment = `triton-model-${slug(input.modelId)}`;
    const tritonGpuBudgetGiB =
      tritonSizing.gpuMemoryGiB ??
      estimateRequiredVramGiB({
        gpuCount: gpuCountTriton,
        weightsGiB: estimateWeightsVramGiB(paramsBillionTriton, input.tensorParallelSize, input.quantization),
        paramsBillion: paramsBillionTriton,
        contextLength: input.contextLength
      }).totalRequiredGiB;
    const placement =
      gpuCountTriton > 0 && input.gpuScheduler
        ? await input.gpuScheduler.placeNewModel({ deployment: tritonDeployment, gpuMemoryGiB: tritonGpuBudgetGiB })
        : undefined;
    if (placement && !placement.ok) {
      throw new TritonDeploymentError({
        category: "GPU_CAPACITY_UNAVAILABLE",
        modelId: input.modelId,
        tritonBackend,
        phase: "gpu-capacity-check",
        details: placement.reason
      });
    }
    if (placement?.ok && placement.mode === "EXCLUSIVE") {
      await input.gpuScheduler!.unloadOthers(placement.nodeName, tritonDeployment);
    }
    const { endpointUrl: tritonEndpointUrl } = await input.tritonProvider.deployTritonModel({
      modelId: input.modelId,
      sourceModelId: input.sourceModelId,
      tritonBackend,
      cpuCores: gpuCountTriton > 0 ? Math.max(2, input.tensorParallelSize * 2) : 4,
      ...tritonSizing,
      gpuCount: gpuCountTriton,
      tensorParallelSize: input.tensorParallelSize,
      contextLength: input.contextLength,
      ...(input.quantization ? { quantization: input.quantization } : {}),
      ...(input.inputModalities ? { inputModalities: input.inputModalities } : {}),
      ...(placement?.ok && placement.nodeName
        ? { placement: { nodeName: placement.nodeName, gpuMemoryGiB: tritonGpuBudgetGiB } }
        : {}),
      onEvent: emitTritonEvent
    });
    const tritonCombinedWarning = [capabilityTriton.warning, tritonCapabilityConflict].filter(Boolean).join(" ") || undefined;
    logCapabilityDiscoveryResult(input.sourceModelId, tritonCapabilityProfile);
    void input.adminRegistryForVisibility?.recordCapabilityEvidence?.(input.modelId, tritonCapabilityProfile);
    return {
      endpointUrl: tritonEndpointUrl,
      realDeploySucceeded: true,
      ...(tritonCombinedWarning ? { capabilityWarning: tritonCombinedWarning } : {})
    };
  }

  if (!provider) {
    // No cluster, but this machine's vLLM runtime: served on a localhost
    // port, sized like a GPU deploy and checked against this machine's GPU
    // by local GPU scheduling, then started once it's in the catalog.
    if (input.runtimeTarget === "vllm" && input.localVllm) {
      const assignment = await input.localVllm.assign(input.modelId);
      const sizing = await estimateTritonVllmSizing({
        sourceModelId: input.sourceModelId,
        tensorParallelSize: 1,
        quantization: input.quantization,
        contextLength: input.contextLength,
        ...(input.task === "generate" || input.task === "embed" ? { task: input.task } : {}),
        ...(input.inputModalities ? { inputModalities: input.inputModalities } : {}),
        options: {
          ...(input.integrationFetcher ? { fetcher: input.integrationFetcher } : {}),
          ...(input.egressPolicyEngine ? { egressPolicyEngine: input.egressPolicyEngine } : {})
        },
        ...(input.localVllm.runtimeGiB !== undefined ? { runtimeGiB: input.localVllm.runtimeGiB } : {})
      });
      if (sizing.gpuMemoryGiB !== undefined && input.gpuScheduler) {
        const placement = await input.gpuScheduler.placeNewModel({ deployment: assignment.deployment, gpuMemoryGiB: sizing.gpuMemoryGiB });
        if (!placement.ok) throw new Error(`${input.modelId} doesn't fit on this machine's GPU: ${placement.reason}`);
      }
      return {
        endpointUrl: assignment.endpointUrl,
        realDeploySucceeded: true,
        runtimeNote: `Served by this machine's vLLM runtime on port ${assignment.port} (scripts/local/run-vllm-runtime.sh); GPU Scheduling starts and stops it.`,
        localStart: {
          deployment: assignment.deployment,
          contextLength: input.contextLength,
          ...(sizing.gpuMemoryGiB !== undefined ? { gpuMemoryGiB: sizing.gpuMemoryGiB } : {})
        }
      };
    }
    // local-demo profile, or otherwise not wired to a real cluster — same
    // guessed URL as before, honest given there is no real cluster to
    // deploy onto in that profile.
    return { endpointUrl: guessedEndpoint, realDeploySucceeded: false };
  }

  if (input.runtimeTarget !== "vllm") {
    throw new Error(
      `Automatic deployment for runtime "${input.runtimeTarget}" isn't implemented in this platform yet. ` +
      `Provide an existing endpointUrl to register an already-running instance, or use runtimeTarget "vllm" for a real Hugging Face pull + deploy, or "triton" for a real Triton deploy.`
    );
  }

  const gpuCount = parseGpuCountFromConfig(input.gpuConfig);
  // CPU-only: a GGUF repo runs on llama.cpp; any other Hugging Face repo on
  // vLLM's CPU build (model-deployment-provider.ts).
  const cpuEngine: "llama_cpp" | "vllm_cpu" | undefined =
    gpuCount > 0
      ? undefined
      : (await isGgufRepo(input.sourceModelId, { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher }))
        ? "llama_cpp"
        : "vllm_cpu";
  const vllmCpuSizing =
    cpuEngine === "vllm_cpu"
      ? await estimateVllmCpuSizing({
          sourceModelId: input.sourceModelId,
          contextLength: input.contextLength,
          options: { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher }
        })
      : undefined;
  // The llama.cpp CPU path (model-deployment-provider.ts) serves via
  // llama.cpp, a single CPU process with no tensor-parallel sharding
  // across GPUs — dividing the memory estimate by tensorParallelSize would
  // be meaningless there (there's nothing to shard onto), so it's forced
  // to 1 for sizing purposes regardless of what the form's TP field holds.
  // GGUF (what llama.cpp loads) is inherently a quantized format even when
  // the operator didn't pick one of the vLLM-specific quantization
  // methods, so the memory estimate always uses the smaller
  // bytesPerParam=1 branch for this path.
  const effectiveTensorParallelSize = gpuCount > 0 ? input.tensorParallelSize : 1;
  const effectiveQuantizationForSizing = gpuCount > 0 || cpuEngine === "vllm_cpu" ? input.quantization : (input.quantization ?? "gguf");

  // Pre-deploy GPU capability check — verifies the requested GPU config can
  // actually fit this model (weights + KV cache for the requested context
  // length) BEFORE calling the provider, instead of only discovering a
  // stuck-Pending pod or an unusably short effective context after the
  // fact. Hard-fails (throws, caught by both /deploy and /pull-and-deploy
  // callers) when it plainly won't fit; returns a warning instead of
  // blocking when it fits but with thin headroom, or when the check
  // itself couldn't run (see assessGpuCapability's fail-open cases).
  // The weights' real size (the repo's files) when it can be read — what
  // the GPU actually holds: a name's "4B" leaves out a vision tower, and an
  // embedding repo's name carries no size at all. The name-based estimate
  // remains the fallback, and also gives the parameter count when the name
  // has one (else ~2 bytes per parameter of the real weights).
  const hfWeights =
    cpuEngine === "llama_cpp" || vllmCpuSizing
      ? undefined
      : await hfDefaultWeights(input.sourceModelId, "root", { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher });
  const hfWeightsGiB = cpuEngine === "llama_cpp" ? undefined : vllmCpuSizing?.weightsGiB ?? hfWeights?.gib;
  const paramsBillion = parseParamsBillion(input.sourceModelId) ?? (hfWeightsGiB !== undefined ? hfWeightsGiB / 2 : undefined);
  // vLLM's --quantization fp8 converts a 16-bit checkpoint's weights to 8
  // bits as it loads them: half the files' size on the GPU. A checkpoint
  // that's already quantized (its config.json has a quantization_config —
  // AWQ, GPTQ, FP8 builds) is sized by its files as they are.
  const inFlightFp8 =
    gpuCount > 0 &&
    hfWeightsGiB !== undefined &&
    effectiveQuantizationForSizing === "fp8" &&
    !(await fetchHuggingFaceJsonFile(input.sourceModelId, "config.json", { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher })
      .then((config) => Boolean(config?.json.quantization_config))
      .catch(() => false));
  const weightsVramGiB =
    gpuCount > 0 && hfWeightsGiB !== undefined
      ? (hfWeightsGiB * GPU_WEIGHTS_PER_FILE_GIB * (inFlightFp8 ? 0.5 : 1)) / Math.max(1, effectiveTensorParallelSize)
      : estimateWeightsVramGiB(paramsBillion, effectiveTensorParallelSize, effectiveQuantizationForSizing);
  const capability = await assessGpuCapability(provider.k8sClient, {
    gpuCount,
    weightsGiB: weightsVramGiB,
    paramsBillion,
    contextLength: input.contextLength
  });
  if (!capability.ok) {
    void input.adminRegistryForVisibility?.recordGpuQueueEntry?.(input.modelId, gpuCount, capability.reason);
    throw new Error(capability.reason);
  }

  // Discovery moved ahead of the deploy call (previously only ran
  // afterward, purely to record evidence) — mirrors the "triton" branch's
  // own fix above, for the same real reason: assertVllmTaskCapabilityCompatible
  // below needs it to fail closed on an obvious task/model mismatch before
  // a real Kubernetes Deployment (with vLLM's `--task` flag already baked
  // in) is ever created, not after.
  const { warning: capabilityConflict, profile: capabilityProfile } = await detectCapabilityConflictsViaDiscovery(
    input.sourceModelId,
    input.inputModalities,
    { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher }
  );
  // When the caller omits `task` (raw API call, bypassing the admin UI's
  // now-required Task selector), resolve it from the discovery evidence
  // just gathered above rather than silently hardcoding "generate" — the
  // same SUPPORTED-on-exactly-one-of-generate/embed rule the
  // discover-capabilities route already uses. "generate" is kept only as
  // the last-resort fallback when discovery itself can't resolve it
  // (fails open here, matching detectCapabilityConflictsViaDiscovery's own
  // fail-open philosophy — a hard 400 for an omitted-task ambiguous model
  // belongs in the discover-capabilities route the UI calls before this
  // point, not as a surprise thrown from deep in the deploy path).
  const generateSupported = capabilityProfile.tasks.generate === "SUPPORTED";
  const embedSupported = capabilityProfile.tasks.embed === "SUPPORTED";
  const discoveredTask = generateSupported !== embedSupported ? (generateSupported ? "generate" : "embed") : undefined;
  if (input.task === "detect" || input.task === "transcribe") {
    throw new Error(`Detection and transcription models deploy on Triton's "owlv2" / "whisper" backends, not on vLLM.`);
  }
  const vllmTask = input.task;
  const effectiveTask = vllmTask ?? discoveredTask ?? "generate";
  assertVllmTaskCapabilityCompatible(effectiveTask, capabilityProfile, input);

  // GPU scheduling, same as the Triton branch above.
  const vllmDeployment = `model-factory-${slug(input.modelId)}`;
  // Weights + KV cache + runtime; an embedding model keeps no generation KV cache.
  const vllmRuntimeGiB = vllmGpuRuntimeGiB(effectiveTask, input.inputModalities);
  const vllmGpuBudgetGiB =
    effectiveTask === "embed" && weightsVramGiB !== undefined
      ? weightsVramGiB + vllmRuntimeGiB
      : estimateRequiredVramGiB({ gpuCount, weightsGiB: weightsVramGiB, paramsBillion, contextLength: input.contextLength }).totalRequiredGiB + vllmRuntimeGiB;
  const vllmPlacement =
    gpuCount > 0 && input.gpuScheduler
      ? await input.gpuScheduler.placeNewModel({ deployment: vllmDeployment, gpuMemoryGiB: vllmGpuBudgetGiB })
      : undefined;
  if (vllmPlacement && !vllmPlacement.ok) throw new Error(vllmPlacement.reason);
  if (vllmPlacement?.ok && vllmPlacement.mode === "EXCLUSIVE") {
    await input.gpuScheduler!.unloadOthers(vllmPlacement.nodeName, vllmDeployment);
  }

  // GPU vLLM: the newest stable release, with the release already proven on
  // this cluster as the fallback (vllm-image.ts).
  const vllmPlan =
    gpuCount > 0 && input.vllmImageResolver
      ? await input.vllmImageResolver.plan(await readClusterVllmState(provider.k8sClient, DEFAULT_SERVING_NAMESPACE))
      : undefined;
  // A persistent cache for the weights, sized from the repo's real files:
  // restarts load from disk instead of downloading again.
  const cacheWeightsGiB = hfWeightsGiB;
  const cacheGiB = modelCacheGiB(cacheWeightsGiB, cpuEngine === "llama_cpp");
  // Tool calling and thinking models (vLLM only — llama.cpp has its own):
  // the parsers for the model's chat template.
  const { toolCallParser, reasoningParser, chatTemplateKwargs } =
    cpuEngine === "llama_cpp" || effectiveTask === "embed"
      ? {}
      : await hfServingParsers(input.sourceModelId, { egressPolicyEngine: input.egressPolicyEngine, fetcher: input.integrationFetcher });
  const deployed = await provider.deployBaseModelFromHuggingFace({
    modelId: input.modelId,
    sourceModelId: input.sourceModelId,
    cacheGiB,
    ...(toolCallParser ? { toolCallParser } : {}),
    ...(reasoningParser ? { reasoningParser } : {}),
    ...(chatTemplateKwargs ? { chatTemplateKwargs } : {}),
    ...(cpuEngine ? { cpuEngine } : {}),
    ...(vllmPlan ? { vllmImage: vllmPlan.image, ...(vllmPlan.fallbackImage ? { vllmFallbackImage: vllmPlan.fallbackImage } : {}) } : {}),
    ...(vllmCpuSizing ? { cpuKvCacheGiB: vllmCpuSizing.kvCacheGiB } : {}),
    // vLLM on CPU: 2 cores fit beside the platform on a 4-core node.
    cpuCores: gpuCount > 0 ? Math.max(2, input.tensorParallelSize * 2) : cpuEngine === "vllm_cpu" ? 2 : 4,
    memoryGiB:
      vllmCpuSizing?.memoryGiB ??
      (gpuCount > 0 ? gpuVllmHostMemoryGiB(input.inputModalities, hfWeights?.format === "bin" ? hfWeights.gib : 0) : undefined) ??
      estimateMemoryGiBFromModelId(
        input.sourceModelId,
        effectiveTensorParallelSize,
        effectiveQuantizationForSizing,
        vllmTask,
        input.inputModalities
      ),
    gpuCount,
    tensorParallelSize: effectiveTensorParallelSize,
    contextLength: input.contextLength,
    ...(input.quantization ? { quantization: input.quantization } : {}),
    ...(effectiveTask === "embed" ? { task: "embed" as const } : {}),
    ...(input.inputModalities ? { inputModalities: input.inputModalities } : {}),
    ...(vllmPlacement?.ok && vllmPlacement.nodeName
      ? {
          placement: {
            nodeName: vllmPlacement.nodeName,
            gpuMemoryGiB: vllmGpuBudgetGiB,
            // Exclusive: the whole card is this model's — vLLM's own default.
            ...(vllmPlacement.mode === "SHARED" && vllmPlacement.cardGiB ? { sharedCardGiB: vllmPlacement.cardGiB } : {})
          }
        }
      : {})
  });
  const { endpointUrl } = deployed;
  if (vllmPlan && deployed.vllmFallbackReason) input.vllmImageResolver!.markFailed(vllmPlan.image, deployed.vllmFallbackReason);
  const runtimeNote = deployed.vllmImage
    ? deployed.vllmFallbackReason
      ? `vLLM image ${deployed.vllmImage} — the newer ${vllmPlan?.image} was tried first and fell back: ${deployed.vllmFallbackReason}`
      : `vLLM image ${deployed.vllmImage}${vllmPlan ? ` — ${vllmPlan.reason}` : ""}`
    : cpuEngine === "vllm_cpu"
      ? "Served on CPU by vLLM's CPU build."
      : cpuEngine === "llama_cpp"
        ? "Served on CPU by llama.cpp (GGUF)."
        : undefined;
  const combinedWarning = [capability.warning, capabilityConflict].filter(Boolean).join(" ") || undefined;
  logCapabilityDiscoveryResult(input.sourceModelId, capabilityProfile);
  void input.adminRegistryForVisibility?.recordCapabilityEvidence?.(input.modelId, capabilityProfile);
  return {
    endpointUrl,
    realDeploySucceeded: true,
    ...(combinedWarning ? { capabilityWarning: combinedWarning } : {}),
    ...(runtimeNote ? { runtimeNote } : {})
  };
}

// Local-demo fixture only. Production records are stored in PostgreSQL.
// Previously this route hard-required both a real tenantId on the request
// principal (which the local-demo auth bypass never sets) and a configured
// PostgresDurableRecordRepository — so every call 500'd in local/file-backed
// mode, unlike its sibling routes (regulatory-filings.ts,
// model-experiments-governance.ts, etc.) which already had this fallback.
const operationsStore = new Map<string, ModelBuildOperation>();

const MODEL_BUILD_NAMESPACE = "model-factory-operations";
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u;
const URI_PATTERN = /^(?:s3|az|gs|https|dataset):\/\/[^\s]+$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

// Symbols in a new catalog id become hyphens (normalizeCatalogModelId).
const CatalogModelIdSchema = z
  .string()
  .trim()
  .transform((id) => normalizeCatalogModelId(id))
  .pipe(z.string().min(1, "Use letters and digits in the model id.").max(160).regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u));

const OperationTypeSchema = z.enum(["DOWNLOAD", "FINE_TUNE", "QUANTIZE"]);

type BusinessCaseText = "alternativesConsidered" | "costBenefit" | "fairnessEthicsAssessment";

// 1st-line (requester) business metadata — RBI MRMF 2026 §19/§26: materiality,
// complexity, autonomy inputs and documented rationale/intended use must be
// captured before development/acquisition starts, not backfilled by the
// approver after the fact. Captured via the admin UI's "Add Business
// Metadata" modal, which gates the Submit Request action — the API also
// enforces it as a required (non-optional) field so a request cannot be
// created without it via any client.
/**
 * The inventory description of a requested model: the requester's own
 * requirements when given, otherwise only facts from the request.
 */
export const requestDescription = (operation: Pick<ModelBuildOperation, "operationType" | "sourceModelId" | "businessMetadata" | "requirements">): string =>
  operation.requirements?.trim() ||
  `${operation.operationType.replace(/_/g, " ").toLowerCase()} of ${operation.sourceModelId} requested by ${operation.businessMetadata.businessUnit}`;

export const BusinessMetadataSchema = z.object({
  businessUnit: z.string().trim().min(1).max(200),
  // The model owner's user id, chosen by name in the console (PersonPicker).
  modelOwnerLead: z.string().trim().min(1).max(200),
  operationalIntendedUse: z.string().trim().min(1).max(2000),
  targetCustomerImpact: z.enum(["NONE", "INDIRECT", "DIRECT_ADVISORY", "DIRECT_DECISIONING"]),
  // Requester's own declared inputs — distinct from the governance record's
  // final `materiality`/`autonomy` (ModelMrmfMetadataSchema), which remain
  // 2nd-line-confirmed at approval. These feed only the preliminary,
  // requester-visible risk-tier estimate below.
  financialMaterialityLevel: ModelRiskFactorLevelSchema,
  autonomyLevel: ModelRiskFactorLevelSchema,
  // The rest of the §26 business case, in the requester's words: the
  // request proposes it to the RMCB admin (rationale, objectives and scope
  // come from the fields above). A request without them is refused.
  alternativesConsidered: z.string().trim().min(1, "State the alternatives considered.").max(4000),
  costBenefit: z.string().trim().min(1, "State the cost-benefit of the model.").max(4000),
  fairnessEthicsAssessment: z.string().trim().min(1, "State the fairness and ethics assessment.").max(4000)
});

// What the requester knows of the data the model is trained on (§28), each
// part in their own words. Required for a fine-tune, optional otherwise (a
// downloaded model's training data is its publisher's, never assumed).
const TrainingDataSchema = z
  .object({
    datasetName: z.string().trim().min(1, "State the training dataset's name.").max(300),
    source: z.string().trim().min(1, "State where the training data comes from.").max(2000),
    legalBasis: z.string().trim().min(1, "State the legal basis for using the training data.").max(2000),
    licence: z.string().trim().min(2, "State the training data's licence.").max(300),
    qualityChecks: z
      .array(z.string().trim().min(1, "A quality check cannot be blank.").max(1000))
      .min(1, "State at least one quality check made on the training data.")
      .max(50),
    representativenessNotes: z.string().trim().min(1, "State how representative the training data is.").max(4000)
  })
  .strict();

export const ModelBuildRequestSchema = z.object({
  operationType: OperationTypeSchema,
  businessMetadata: BusinessMetadataSchema,
  sourceModelId: z.string().trim().regex(MODEL_ID_PATTERN, "Use a Hugging Face model id such as org/model.").max(193),
  targetModelId: CatalogModelIdSchema,
  requestedVersion: z.string().trim().regex(/^\d+\.\d+\.\d+$/u, "Use semantic versioning such as 1.0.0."),
  licenseId: z.string().trim().min(1).max(160),
  sourceRevision: z.string().trim().min(1).max(160).optional(),
  baseVersionId: z.string().uuid().optional(),
  datasetRef: z.string().trim().max(1000).optional(),
  trainingData: TrainingDataSchema.optional(),
  fineTuneMethod: z.enum(["LORA", "QLORA", "FULL"]).optional(),
  quantization: z.enum(["AWQ", "GPTQ", "INT8", "INT4", "FP8"]).optional(),
  requirements: z.string().trim().max(4000).optional(),
  runtimeTarget: z.enum(["vllm", "triton", "ollama", "ray_serve", "mock"]).default("vllm").optional(),
  // Required (enforced in the /deploy and /pull-and-deploy handlers, not
  // here — this schema is the request-time step, before runtimeTarget is
  // finalized at approval/deploy time) when the eventual deploy targets
  // Triton with no explicit endpointUrl — see triton-deployment-provider.ts.
  tritonBackend: TritonBackendSchema.optional(),
  pullSource: z.enum(["huggingface", "ollama", "custom"]).default("huggingface").optional(),
  gpuConfig: z.string().trim().max(200).optional(),
  // Requester-stated intent only — this model isn't usable by anyone yet
  // at request time (it's still PENDING_APPROVAL/CANDIDATE), so nothing
  // grants until the deploy step actually activates it (see the /deploy
  // handler below, which reads this back off the stored operation).
  accessScope: ModelAccessScopeSchema.optional(),
  config: z.record(z.unknown()).default({})
});

// Governance data — Business Owner, risk tier, materiality/complexity/
// autonomy, kill switch — used to live nowhere in this flow at all: the
// approve action was a bare window.prompt() for a note (ModelRiskRegisterPage.tsx),
// and the deploy handler below only ever set lifecycleState: "ACTIVE" with
// everything else left at ModelMrmfMetadataSchema's generic defaults
// ("Unassigned", "MEDIUM", "NOT_ASSESSED"...). Mirrors the same fields the
// Register Model form collects (ConfigPages.tsx's "MRMF Governance Record"
// section) — same governed-model-record concept, same authority
// (roleApproval below is Platform/Policy Admin, matching PUT
// /api/admin/models/:modelId's platformAdminRoles gate), just captured at
// the point in THIS flow where that authority actually acts (approval,
// not DevOps's later deploy step, which has no governance authority at all).
// All optional for backward compatibility — an approval that omits this
// still queues normally (as it always has); the model just keeps riding on
// the schema's generic defaults until someone fills it in via Edit, same
// as today.
const MrmfApprovalFieldsSchema = z.object({
  businessOwner: z.string().trim().min(1).max(200).optional(),
  origin: ModelOriginSchema.optional(),
  riskTier: ModelRiskTierSchema.optional(),
  materiality: ModelRiskFactorLevelSchema.optional(),
  complexity: ModelRiskFactorLevelSchema.optional(),
  autonomy: ModelRiskFactorLevelSchema.optional(),
  killSwitchEnabled: z.boolean().optional(),
  // Required only when origin is THIRD_PARTY/HYBRID — see the approve
  // handler below. Captures who actually built the model being brought
  // in (the vendor/org, for a pure third-party pull; the external base
  // model's origin plus who did the local work, for a hybrid) — evidence
  // that otherwise doesn't exist anywhere on the record, and the same
  // modelDeveloper field evaluateSegregationOfDuties already reads to
  // catch a developer who is also the validator/approver.
  modelDeveloper: z.string().trim().min(1).max(200).optional(),
  // Real, confirmed gap: nothing in this pipeline ever set
  // annualReviewDueAt outside of demo seed data — evaluateInventoryCompliance's
  // annualReviewOverdue check (model-governance.ts) and the breach register's
  // sweep both silently no-op for every real model as a result, since
  // both only fire `if (mrmf.annualReviewDueAt)`. The approver can supply
  // an explicit date; if they don't, the handler below defaults it to
  // exactly one year from approval (the same annual cadence already
  // assumed elsewhere in this file for BCM tests/board-appetite refresh)
  // so it's never silently left unset.
  annualReviewDueAt: z.string().datetime({ offset: true }).optional(),
  // Required only when the approver's riskTier would rank below the
  // requester's own preliminaryRiskTier (anti-dilution: the 2nd line may
  // raise the 1st line's estimate freely, but lowering it silently would
  // let a low complexity/autonomy call at approval mask a materiality-driven
  // preliminary tier the requester already flagged) — enforced below in the
  // approve handler, not by the schema itself, since it depends on the
  // record being approved.
  riskTierOverrideReason: z.string().trim().min(1).max(2000).optional()
});

const ApproveRequestSchema = z.object({
  approvalNote: z.string().trim().min(1).max(2000)
}).merge(MrmfApprovalFieldsSchema);

const RejectRequestSchema = z.object({
  rejectionReason: z.string().trim().min(1).max(2000)
});

// external_openai: DevOps provisions the actual cloud deployment themselves
// (Azure AI Foundry, AWS Bedrock, or any other OpenAI-compatible provider —
// this platform has no management-plane cloud credentials and doesn't
// create the deployment on its own), then pastes the resulting
// chat-completions endpoint here. Same shape and same catalog runtimeTarget
// ("external_openai") as the "External API Wrapper" option on the Register
// Model form (see modelTarget in ConfigPages.tsx) — this is deliberately
// not a new, deploy-flow-specific runtime concept.
//
// Activates immediately: an OpenAI-compatible chat-completions URL is
// exactly what the inference gateway already calls directly for the
// existing Kimi deployment (see vllmUrlForModel in
// apps/inference-gateway/src/app.ts) — no new auth mechanism, no redeploy.
// A provider whose runtime endpoint needs request signing (e.g. calling
// Bedrock's own API directly rather than through an OpenAI-compatible
// proxy in front of it) isn't reachable this way — that's a distinct,
// bigger integration (this platform's own BedrockConverseInferenceAdapter
// already exists for that, gated by a static env var list, not by
// anything this route can flip at runtime) and out of scope here.
//
// external_anthropic: the same idea, but for a Claude model reached through
// Anthropic's own Messages API rather than an OpenAI-compatible one — most
// concretely, an Azure AI Foundry "Models from Partners and Community"
// serverless Claude deployment. Confirmed NOT reachable via
// "external_openai": that endpoint speaks Anthropic's own request/response
// shape and an `x-api-key`/`anthropic-version` auth header, not OpenAI's
// `{choices: [...]}` shape or Bearer/`api-key` auth — registering one as
// "external_openai" would send the wrong request entirely (see
// callAnthropic in the inference gateway, and the matching branch in
// assessment-transport.ts's EndpointTransport).
const DeployRequestSchema = z.object({
  runtimeTarget: z.enum(["vllm", "triton", "ollama", "ray_serve", "mock", "external_openai", "external_anthropic"]).default("vllm"),
  // See ApprovedModelTaskSchema (@federis/contracts) and PullAndDeploySchema's
  // matching field above — this is the maker-checker queue's own deploy step
  // ("Approved Requests Queue (Awaiting DevOps Deployment)"), a genuinely
  // separate route/form from the direct Pull & Deploy one, so it needs its
  // own copy of this field rather than inheriting it from the request.
  task: ApprovedModelTaskSchema.default("generate"),
  // Real deploy-time multimodal serving support — see DeployBaseModelInput
  // .inputModalities in model-deployment-provider.ts.
  inputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  // Required (superRefine below) when runtimeTarget === "triton" and no
  // explicit endpointUrl — see triton-deployment-provider.ts.
  tritonBackend: TritonBackendSchema.optional(),
  gpuConfig: z.string().trim().max(200).optional(),
  tensorParallelSize: z.number().int().min(1).max(16).default(1),
  contextLength: z.number().int().min(512).max(131072).default(8192),
  quantization: z.string().trim().optional(),
  // Required for external_openai/external_anthropic (there's no sensible
  // default the way there is for the in-cluster runtimes) — the reachable
  // endpoint for every runtime target.
  endpointUrl: z.string().trim().url().optional(),
  // external_openai/external_anthropic/ollama only: the runtime-side model
  // name (e.g. an Azure Foundry deployment name, a Bedrock model id behind
  // an OpenAI-compatible proxy, or the Ollama tag serving a Hugging Face
  // model) — falls back to the request's own sourceModelId when omitted.
  providerModelId: z.string().trim().min(1).max(200).optional(),
  // external_openai/external_anthropic only: credential for endpointUrl
  // (e.g. an Azure AI Foundry `api-key`, or an Anthropic Messages API key)
  // — providers that don't require one (a bare OpenAI-compatible proxy
  // with no auth) simply omit it. Optional so a re-deploy that doesn't
  // touch the key doesn't have to resend it (see the deploy handler below,
  // which only overwrites the stored key when one is actually sent).
  apiKey: z.string().trim().min(1).max(2000).optional(),
  minClearance: z.enum(["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"]).default("SECRET"),
  // Optional: an approver setting this at deploy time overrides whatever
  // the original requester stated (see ModelBuildRequestSchema.accessScope)
  // — falls back to that request-time value, then to the model's existing
  // stored value, when omitted here.
  accessScope: ModelAccessScopeSchema.optional(),
  replicas: z.number().int().min(1).max(20).default(1),
  deploymentMetadata: z.record(z.unknown()).default({})
}).superRefine((value, ctx) => {
  if (
    (value.runtimeTarget === "external_openai" || value.runtimeTarget === "external_anthropic") &&
    !value.endpointUrl
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endpointUrl"],
      message: "endpointUrl is required for an External API Wrapper deployment — paste the provider's endpoint URL."
    });
  }
  if (value.runtimeTarget === "triton" && !value.endpointUrl && !value.tritonBackend) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["tritonBackend"],
      message: `tritonBackend (${TritonBackendSchema.options.join(" | ")}) is required for a real Triton deploy — see triton-deployment-provider.ts. Omit only if supplying an explicit endpointUrl to register an already-running instance.`
    });
  }
});

const PullAndDeploySchema = z.object({
  sourceModelId: z.string().trim().min(1).max(193),
  targetModelId: CatalogModelIdSchema,
  requestedVersion: z.string().trim().regex(/^\d+\.\d+\.\d+$/u, "Use semantic versioning such as 1.0.0.").default("1.0.0"),
  licenseId: z.string().trim().min(1).max(160).default("Apache-2.0"),
  pullSource: z.enum(["huggingface", "ollama", "custom"]).default("huggingface"),
  // vllm / triton / ollama provision the model; external_openai,
  // external_anthropic, nvidia_nim and ray_serve register an endpoint that's
  // already running (sourceModelId = the model name it serves); bedrock is
  // a Bedrock model id called with the gateway's Bedrock credentials.
  runtimeTarget: z
    .enum(["vllm", "triton", "ollama", "ray_serve", "mock", "external_openai", "external_anthropic", "nvidia_nim", "bedrock"])
    .default("vllm"),
  // The endpoint's credential (Azure/OpenAI `api-key`, Anthropic
  // `x-api-key`, NIM bearer token). Stored on the catalog record.
  apiKey: z.string().trim().min(1).max(2000).optional(),
  // See ApprovedModelTaskSchema (@federis/contracts): "generate" is every
  // existing chat/completion deploy; "embed" launches vLLM with `--task
  // embed` for a pooling/encoder model instead — see
  // model-deployment-provider.ts's deployBaseModelFromHuggingFace.
  task: ApprovedModelTaskSchema.default("generate"),
  inputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  // Required (superRefine below) when runtimeTarget === "triton" and no
  // explicit endpointUrl.
  tritonBackend: TritonBackendSchema.optional(),
  // "1x" — one GPU (parseGpuCountFromConfig); the form sends the real profile.
  gpuConfig: z.string().trim().max(200).default("1x GPU"),
  tensorParallelSize: z.number().int().min(1).max(16).default(1),
  contextLength: z.number().int().min(512).max(131072).default(8192),
  quantization: z.string().trim().optional(),
  endpointUrl: z.string().trim().url().optional(),
  minClearance: z.enum(["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"]).default("SECRET"),
  replicas: z.number().int().min(1).max(20).default(1),
  accessScope: ModelAccessScopeSchema.default("RESTRICTED")
}).superRefine((value, ctx) => {
  if (isEndpointRuntime(value.runtimeTarget) && !value.endpointUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endpointUrl"],
      message: `endpointUrl is required for ${value.runtimeTarget} — the endpoint the model is already served at.`
    });
  }
  if (value.runtimeTarget === "triton" && !value.endpointUrl && !value.tritonBackend) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["tritonBackend"],
      message: `tritonBackend (${TritonBackendSchema.options.join(" | ")}) is required for a real Triton deploy — see triton-deployment-provider.ts. Omit only if supplying an explicit endpointUrl to register an already-running instance.`
    });
  }
});

const CompleteRequestSchema = z.object({
  artifactUri: z.string().trim().regex(URI_PATTERN, "Artifact URI must use an approved storage scheme."),
  artifactDigest: z.string().trim().regex(/^sha256:[0-9a-f]{64}$/u),
  executorRef: z.string().trim().min(1).max(300),
  resultMetadata: z.record(z.unknown()).default({})
});

type BuildOperationType = z.infer<typeof OperationTypeSchema>;
type BuildStatus = "PENDING_APPROVAL" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "REJECTED" | "DEPLOYING" | "DEPLOYED";

export type ModelBuildOperation = {
  id: string;
  operationType: BuildOperationType;
  status: BuildStatus;
  // The business case parts are absent on requests made before the form
  // asked for them (and on a DevOps direct pull, which has no intake).
  businessMetadata: Omit<z.infer<typeof BusinessMetadataSchema>, BusinessCaseText> &
    Partial<Pick<z.infer<typeof BusinessMetadataSchema>, BusinessCaseText>>;
  // Computed at intake from businessMetadata (materiality x MEDIUM-assumed
  // complexity x autonomy) via the same calculateMrmfRiskTier used by the
  // deployment-eligibility gate — a requester-visible estimate only. The
  // authoritative tier is still confirmed/locked by the approver (see
  // mrmfRiskTier below), which may raise but must not silently lower this.
  preliminaryRiskTier: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  sourceModelId: string;
  targetModelId: string;
  requestedVersion: string;
  licenseId: string;
  sourceRevision?: string;
  baseVersionId?: string;
  datasetRef?: string;
  trainingData?: z.infer<typeof TrainingDataSchema>;
  fineTuneMethod?: "LORA" | "QLORA" | "FULL";
  quantization?: string;
  requirements?: string;
  runtimeTarget?: "vllm" | "triton" | "ollama" | "ray_serve" | "mock" | "external_openai" | "external_anthropic" | "nvidia_nim" | "bedrock";
  pullSource?: "huggingface" | "ollama" | "custom";
  gpuConfig?: string;
  accessScope?: ModelAccessScope;
  config: Record<string, unknown>;
  requestedBy: string;
  requestedByName?: string;
  approvedBy?: string;
  approvedByName?: string;
  approvalNote?: string;
  // Captured at approval (see MrmfApprovalFieldsSchema) and carried through
  // to deploy, where it becomes the catalog record's real mrmf content
  // instead of just lifecycleState: "ACTIVE" on top of generic defaults.
  mrmfBusinessOwner?: string;
  mrmfOrigin?: "INTERNAL" | "THIRD_PARTY" | "HYBRID";
  // Required at approval when mrmfOrigin is THIRD_PARTY/HYBRID (see the
  // approve handler's validation) — who actually built the model.
  mrmfModelDeveloper?: string;
  // Always set at approval (explicit or defaulted to +1 year) — see the
  // approve handler.
  mrmfAnnualReviewDueAt?: string;
  mrmfRiskTier?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfMateriality?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfComplexity?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfAutonomy?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  mrmfKillSwitchEnabled?: boolean;
  // Set alongside mrmfRiskTier at approval — records who confirmed/locked
  // the authoritative tier and when, plus the justification whenever it
  // ranks below preliminaryRiskTier (see MrmfApprovalFieldsSchema.riskTierOverrideReason).
  riskTierLockedBy?: string;
  riskTierLockedAt?: string;
  riskTierOverrideReason?: string;
  rejectedBy?: string;
  rejectionReason?: string;
  deployedBy?: string;
  deployedAt?: string;
  deploymentEndpoint?: string;
  executorRef?: string;
  resultArtifactUri?: string;
  resultArtifactDigest?: string;
  resultVersionId?: string;
  resultMetadata?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  startedAt?: string;
  completedAt?: string;
};

const roleRead = [
  "PLATFORM_ADMIN",
  "ADMIN",
  "DEVOPS",
  "POLICY_ADMIN",
  "DEVELOPER",
  "MODEL_DEVELOPER",
  "ML_ENGINEER",
  "COMPLIANCE",
  "AUDITOR",
  "ANALYST_L2",
  "ANALYST",
  "END_USER",
  "USER",
  "EMPLOYEE",
  "OPERATOR",
  "COMMANDER_OPS",
  // Second line and the board committee see the requests behind the models
  // they validate and oversee (read only).
  "MODEL_VALIDATOR",
  "RMCB_ADMIN"
] as const;

// Maker — anyone who can raise a governed model request. Deliberately
// narrower than roleRead: an end-user/analyst-tier caller can see and
// submit requests, but roles like DEVOPS/DEVELOPER/COMPLIANCE that can
// read the queue are not makers here by design.
const roleRequest = [
  "ANALYST_L2",
  "ANALYST",
  "END_USER",
  "USER",
  "EMPLOYEE",
  "PLATFORM_ADMIN",
  "ADMIN",
  "POLICY_ADMIN"
] as const;

// Checker — approve/reject/start/complete. COMPLIANCE deliberately
// excluded: only Platform/Policy Admin sign off, matching the maker-checker
// segregation this route already enforces server-side (a checker can never
// approve/reject their own request — see the requestedBy === userId checks
// below).
const roleApproval = ["PLATFORM_ADMIN", "ADMIN", "POLICY_ADMIN"] as const;

// DevOps only — a Platform/Policy Admin who approved a request cannot also
// be the one who deploys it; deployment is a distinct, narrower authority.
const roleDeploy = ["DEVOPS"] as const;

// Queue-visibility gate for GET /api/admin/model-build-requests: everyone
// in roleRead can see the endpoint, but a plain end-user-tier maker
// (ANALYST_L2/ANALYST/END_USER/USER/EMPLOYEE — the non-checker subset of
// roleRequest) previously saw every other user's requests too, despite the
// admin console labeling this view "My Model Requests & Status" for them —
// the label promised own-requests-only, the API never enforced it. Anyone
// with checker (roleApproval), deployer (roleDeploy), or a read-only
// oversight role (DEVELOPER/ML_ENGINEER/COMPLIANCE/AUDITOR/etc.) still sees
// the full tenant queue, unchanged.
const roleSeesAllRequests = [
  ...roleApproval,
  ...roleDeploy,
  "DEVELOPER",
  "MODEL_DEVELOPER",
  "ML_ENGINEER",
  "COMPLIANCE",
  "AUDITOR",
  "OPERATOR",
  "COMMANDER_OPS"
] as const;

const normalizeRoleForMatch = (role: string): string => role.trim().replaceAll("-", "_").toUpperCase();

/** True when the principal holds at least one of `allowed`, matching
 * requireRole's own case/dash-insensitive comparison. Used by the cancel
 * route below, which — unlike approve/reject/deploy — must also let the
 * original requester withdraw their own request regardless of role, so it
 * can't be gated by a role-only preHandler the way the others are. */
const hasAnyRole = (principal: { roles: string[] }, allowed: readonly string[]): boolean => {
  const normalizedAllowed = new Set(allowed.map(normalizeRoleForMatch));
  return principal.roles.some((role) => normalizedAllowed.has(normalizeRoleForMatch(role)));
};

const principalFor = (request: FastifyRequest) => {
  const principal = request.authPrincipal;
  if (!principal) throw new Error("Authenticated principal is required.");
  return principal;
};

/** The name a person is shown by: the token's display name, else the
 *  sign-in name, else the email. Identity providers whose accounts carry no
 *  first/last name issue no `name` claim. */
const displayNameOf = (principal: { claims?: Record<string, unknown> }): string | undefined =>
  [principal.claims?.name, principal.claims?.preferred_username, principal.claims?.email].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0
  );

// Matches the fallback already used by every sibling durable-record route
// (regulatory-filings.ts, model-experiments-governance.ts, icaap.ts,
// cbs-admin.ts, siem-integration.ts) — the local-demo auth bypass never
// sets a tenantId, so throwing here made this route uniquely uncallable
// outside a real Keycloak-backed deployment.
const tenantFor = (request: FastifyRequest): string =>
  request.authPrincipal?.tenantId?.trim() || installationTenant(request.server.config);

/**
 * The origin of a request's catalog record: what it records, except the
 * INTERNAL default a Model Factory record carried before origin came from
 * the request's source.
 */
const requestRecordOrigin = (
  model: { sourceSystem?: string | undefined; mrmf?: { origin?: "INTERNAL" | "THIRD_PARTY" | "HYBRID" } | undefined } | undefined,
  operation: Pick<ModelBuildOperation, "operationType">
): "INTERNAL" | "THIRD_PARTY" | "HYBRID" => {
  const recorded = model?.mrmf?.origin;
  if (!recorded || (recorded === "INTERNAL" && model?.sourceSystem === "MODEL_FACTORY")) return originOfRequest(operation);
  return recorded;
};

/**
 * The MRMF ledger tenant a request acts in: the authenticated principal's
 * (the organisation's, in a single-organisation installation; a foreign
 * tenant claim is refused). Never from the request body.
 */
const ledgerTenantFor = (request: FastifyRequest): string =>
  requirePrincipalTenant(request.authPrincipal?.tenantId, tenancyFromConfig(request.server.config));

const NO_LEDGER =
  "The MRMF ledger (PostgreSQL) is not configured, so the business case and attestations this step depends on cannot be checked (RBI MRMF §§26, 36).";

const now = (): string => new Date().toISOString();

const toResponse = (record: DurableRecord<ModelBuildOperation>): ModelBuildOperation & { createdAt: string; updatedAt: string } => ({
  ...record.value,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt
});

const isUuid = (value: string): boolean => UUID_PATTERN.test(value);

export type ModelBuildNotification = {
  id: string;
  title: string;
  desc: string;
  time: string;
  type: "critical" | "warning" | "info" | "success";
  operationId: string;
  targetTab: string;
};

/** Single source of truth for "what does this principal need to be
 * notified about" — used by both the polling GET .../notifications
 * endpoint (kept for compatibility) and the SSE .../notifications/stream
 * endpoint below, so the two can never compute different answers for the
 * same principal + operation list. Pulled out of the GET handler
 * unchanged; behavior is identical to before. */
const computeModelBuildNotifications = (
  operations: ModelBuildOperation[],
  principal: { userId: string; roles: string[] }
): ModelBuildNotification[] => {
  const userRoles = new Set(principal.roles.map((r) => r.trim().toUpperCase().replace(/-/g, "_")));
  const isPlatformAdmin = userRoles.has("PLATFORM_ADMIN") || userRoles.has("ADMIN") || userRoles.has("POLICY_ADMIN");
  const isDevOps = userRoles.has("DEVOPS") || userRoles.has("COMMANDER_OPS") || userRoles.has("OPERATOR");

  const notifications: ModelBuildNotification[] = [];

  for (const op of operations) {
    if (isPlatformAdmin && op.status === "PENDING_APPROVAL") {
      if (op.requestedBy === principal.userId) {
        notifications.push({
          id: `notif-admin-self-${op.id}`,
          title: `Your Model Request Pending: ${op.targetModelId}`,
          desc: `Your model request for ${op.sourceModelId} is pending independent review by another Platform Admin.`,
          time: op.createdAt,
          type: "info",
          operationId: op.id,
          targetTab: "model-risk-register"
        });
      } else {
        notifications.push({
          id: `notif-admin-${op.id}`,
          title: `Model Approval Required: ${op.targetModelId}`,
          desc: `${op.requestedByName || op.requestedBy} requested ${op.sourceModelId} (${op.requestedVersion}). Pending admin sign-off.`,
          time: op.createdAt,
          type: "warning",
          operationId: op.id,
          targetTab: "model-risk-register"
        });
      }
    }

    if ((isDevOps || isPlatformAdmin) && op.status === "QUEUED") {
      notifications.push({
        id: `notif-devops-${op.id}`,
        title: `Deployment Ready: ${op.targetModelId}`,
        desc: `Model ${op.targetModelId} approved by Admin. Ready for DevOps deployment to vLLM/Triton.`,
        time: op.approvedAt || op.updatedAt,
        type: "info",
        operationId: op.id,
        targetTab: "model-catalog"
      });
    }

    if (op.requestedBy === principal.userId) {
      if (op.status === "DEPLOYED" || op.status === "SUCCEEDED") {
        notifications.push({
          id: `notif-user-deployed-${op.id}`,
          title: `Model Deployed: ${op.targetModelId}`,
          desc: `Your requested model ${op.targetModelId} (${op.requestedVersion}) is now live and ready for use.`,
          time: op.completedAt || op.updatedAt,
          type: "success",
          operationId: op.id,
          targetTab: "model-risk-register"
        });
      } else if (op.status === "REJECTED") {
        notifications.push({
          id: `notif-user-rejected-${op.id}`,
          title: `Model Request Rejected: ${op.targetModelId}`,
          desc: `Your request was rejected: ${op.rejectionReason || "Requirements not met"}`,
          time: op.updatedAt,
          type: "critical",
          operationId: op.id,
          targetTab: "model-risk-register"
        });
      }
    }
  }

  return notifications;
};

export const validateOperationSpecificFields = (input: z.infer<typeof ModelBuildRequestSchema>): string | undefined => {
  if (input.operationType === "FINE_TUNE") {
    if (!input.datasetRef || !URI_PATTERN.test(input.datasetRef)) {
      return "FINE_TUNE requests require a datasetRef using s3://, az://, gs://, https://, or dataset://.";
    }
    if (!input.fineTuneMethod) return "FINE_TUNE requests require fineTuneMethod.";
    if (!input.trainingData) {
      return "FINE_TUNE requests require trainingData: the dataset's name, source, legal basis, licence, quality checks and representativeness (RBI MRMF §28).";
    }
  }
  if (input.operationType === "QUANTIZE" && !input.quantization) {
    return "QUANTIZE requests require quantization.";
  }
  if (input.datasetRef && !URI_PATTERN.test(input.datasetRef)) {
    return "datasetRef must use s3://, az://, gs://, https://, or dataset://.";
  }
  return undefined;
};

const appendBuildAudit = (
  app: Parameters<FastifyPluginAsync>[0],
  request: FastifyRequest,
  type: "action_requested" | "action_policy_evaluated" | "action_execution_started" | "action_executed" | "action_failed",
  summary: string,
  detail: Record<string, unknown>
): void => {
  const principal = principalFor(request);
  const requestId = request.id || `model_build_${randomUUID()}`;
  app.platform.auditVault.append({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId: requestId,
    sequence: app.platform.auditVault.listAll().length + 1,
    type,
    actorUserId: principal.userId,
    tenantId: principal.tenantId ?? installationTenant(request.server.config),
    occurredAt: now(),
    summary,
    detail: {
      mutationClass: "model_factory",
      tenantId: principal.tenantId ?? installationTenant(request.server.config),
      roles: principal.roles,
      ...detail
    }
  });
};

export const modelBuildRoutes: FastifyPluginAsync = async (app) => {
  const repository = app.pg?.pool
    ? new PostgresDurableRecordRepository(app.pg.pool)
    : undefined;
  const localDemo = app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo";
  if (!repository && !localDemo) {
    throw new Error("Model factory persistence requires PostgreSQL outside local-demo.");
  }

  // resolveDeploymentEndpoint falls back to a guessed URL when this is
  // undefined — real deploys require FEDERIS_MODEL_DEPLOYMENT_MODE=kubernetes
  // explicitly, independent of FEDERIS_DEPLOYMENT_PROFILE (see config.ts).
  // Shared K8sClient instance — both providers talk to the same cluster,
  // no reason to open two separate client configurations.
  const sharedK8sClient = app.config.FEDERIS_MODEL_DEPLOYMENT_MODE === "kubernetes" ? new K8sClient() : undefined;
  const modelDeploymentProvider = sharedK8sClient ? new ModelDeploymentProvider(sharedK8sClient) : undefined;
  // New GPU deploys follow vLLM's newest stable release (vllm-image.ts).
  const vllmImageResolver = new VllmImageResolver({
    fetcher: app.platform.integrationFetcher,
    egressPolicyEngine: app.egressPolicyEngine
  });
  // Triton on Kubernetes (production: one server per model), else a local
  // Triton server the models are loaded into (the local stack's CPU Triton).
  const tritonImages = {
    tritonServingImage: app.config.FEDERIS_TRITON_SERVING_IMAGE,
    ...(app.config.FEDERIS_TRITON_PERCEPTION_IMAGE ? { tritonPerceptionImage: app.config.FEDERIS_TRITON_PERCEPTION_IMAGE } : {})
  };
  const tritonModelDeploymentProvider: TritonDeploymentTarget | undefined = sharedK8sClient
    ? new TritonModelDeploymentProvider(sharedK8sClient, tritonImages)
    : app.config.FEDERIS_LOCAL_TRITON_URL && app.config.FEDERIS_LOCAL_TRITON_REPOSITORY && app.config.FEDERIS_LOCAL_TRITON_BACKENDS_DIR
      ? new LocalTritonDeploymentProvider({
          tritonUrl: app.config.FEDERIS_LOCAL_TRITON_URL,
          repositoryDir: app.config.FEDERIS_LOCAL_TRITON_REPOSITORY,
          backendsDir: app.config.FEDERIS_LOCAL_TRITON_BACKENDS_DIR
        })
      : undefined;

  // vLLM on this machine when there's no cluster and local GPU scheduling
  // runs the local engines (local-vllm-deployment.ts).
  const localVllm =
    !sharedK8sClient && app.config.FEDERIS_LOCAL_GPU_SCHEDULING_ENABLED && app.gpuScheduler
      ? new LocalVllmDeploymentTarget({ catalog: async () => (await app.platform.adminRegistry.getModelCatalog()).models })
      : undefined;
  // Starts a model's local vLLM server once it's in the catalog — as a
  // cluster deploy starts its pod — counted at its deploy-time estimate
  // until it runs and is measured.
  const startLocalVllm = async (
    localStart: { deployment: string; contextLength: number; gpuMemoryGiB?: number } | undefined,
    log: { warn(obj: object, msg: string): void }
  ): Promise<void> => {
    if (!localStart || !app.gpuScheduler) return;
    if (localStart.gpuMemoryGiB !== undefined) {
      await app.gpuScheduler.setBudget(localStart.deployment, localStart.gpuMemoryGiB).catch(() => undefined);
    }
    // Started with what it was deployed with, as a cluster pod's args.
    if (app.gpuScheduler instanceof LocalGpuScheduler) {
      await app.gpuScheduler.recordVllmLaunch(localStart.deployment, { maxModelLen: localStart.contextLength }).catch(() => undefined);
    }
    const started = await app.gpuScheduler.scaleModel(localStart.deployment, 1).catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
    if (!started.ok) log.warn({ deployment: localStart.deployment, reason: started.reason }, "Local vLLM server not started after deploy");
  };

  // GPU deploys go to the GPU site when one is configured (gpu-site.ts):
  // the same providers on the site's Kubernetes client, and the model
  // recorded under its URL through the tunnel. Everything else — CPU
  // deploys, endpoints registered as they are, other runtimes — and every
  // deploy without a site stays exactly as it was, in this cluster.
  const gpuSite = sharedK8sClient ? app.gpuSite : undefined;
  const siteModelDeploymentProvider = gpuSite ? new ModelDeploymentProvider(gpuSite.client) : undefined;
  const siteTritonModelDeploymentProvider = gpuSite ? new TritonModelDeploymentProvider(gpuSite.client, tritonImages) : undefined;
  const deployTargetFor = (runtimeTarget: string, explicitEndpointUrl: string | undefined, gpuConfig: string | undefined) => {
    const onSite =
      gpuSite !== undefined &&
      !explicitEndpointUrl &&
      (runtimeTarget === "vllm" || runtimeTarget === "triton") &&
      parseGpuCountFromConfig(gpuConfig) > 0;
    return onSite
      ? {
          provider: siteModelDeploymentProvider,
          tritonProvider: siteTritonModelDeploymentProvider,
          recorded: (result: { endpointUrl: string; realDeploySucceeded: boolean; runtimeNote?: string }) =>
            result.realDeploySucceeded
              ? {
                  endpointUrl: gpuSite.toModelsUrl(result.endpointUrl),
                  runtimeNote: [result.runtimeNote, `Served on GPU site ${gpuSite.name}.`].filter(Boolean).join(" ")
                }
              : { endpointUrl: result.endpointUrl, runtimeNote: result.runtimeNote }
        }
      : {
          provider: modelDeploymentProvider,
          tritonProvider: tritonModelDeploymentProvider,
          recorded: (result: { endpointUrl: string; runtimeNote?: string }) => ({ endpointUrl: result.endpointUrl, runtimeNote: result.runtimeNote })
        };
  };

  // Backs the SSE notification stream below — now a single instance shared
  // with model-risk-governance.ts's auto-validation endpoints (decorated
  // on `app` in app.ts), not constructed here anymore. See
  // model-build-notification-bus.ts's own doc-comment for why this needs
  // three implementations and what order they're preferred in.
  const notificationBus = app.modelBuildNotificationBus;

  const listOperations = async (tenantId: string): Promise<ModelBuildOperation[]> => {
    if (repository) {
      const records = await repository.list<ModelBuildOperation>(MODEL_BUILD_NAMESPACE, tenantId);
      return records.map(toResponse);
    }
    return [...operationsStore.values()];
  };

  const getOperation = async (
    tenantId: string,
    id: string
  ): Promise<DurableRecord<ModelBuildOperation> | { value: ModelBuildOperation } | undefined> => {
    if (repository) return repository.get<ModelBuildOperation>(MODEL_BUILD_NAMESPACE, tenantId, id);
    const value = operationsStore.get(id);
    return value ? { value } : undefined;
  };

  const saveOperation = async (tenantId: string, operation: ModelBuildOperation): Promise<void> => {
    if (repository) await repository.upsert(MODEL_BUILD_NAMESPACE, tenantId, operation.id, operation);
    else operationsStore.set(operation.id, operation);
  };

  const deleteOperationRecord = async (tenantId: string, id: string): Promise<boolean> => {
    if (repository) return repository.delete(MODEL_BUILD_NAMESPACE, tenantId, id);
    return operationsStore.delete(id);
  };

  /**
   * Proposes the request's §26 business case to the RMCB admin (by the
   * requester, from what they stated). Not recorded is reported, never
   * hidden: approval then refuses until a case is approved.
   */
  const proposeRequestBusinessCase = async (
    request: FastifyRequest,
    operation: ModelBuildOperation
  ): Promise<{ recorded: true; id: string; status: "PROPOSED" | "APPROVED" } | { recorded: false; reason: string }> => {
    const governance = app.modelFactoryGovernance;
    if (!governance) return { recorded: false, reason: NO_LEDGER };
    const input = businessCaseFromRequest(operation.businessMetadata);
    if (!input) return { recorded: false, reason: "The request states no alternatives, cost-benefit or fairness assessment." };
    try {
      const tenantId = ledgerTenantFor(request);
      const proposed = await governance.proposeBusinessCase(tenantId, operation.targetModelId, input, operation.requestedBy);
      if (!proposed.recorded) return { recorded: false, reason: `The business case was not recorded: ${proposed.reason}.` };
      const statuses = proposed.created ? [] : await governance.businessCaseStatuses(tenantId, operation.targetModelId);
      return { recorded: true, id: proposed.id, status: statuses.includes("APPROVED") ? "APPROVED" : "PROPOSED" };
    } catch (error) {
      request.log.warn({ err: error, operationId: operation.id }, "model_factory.business_case_not_recorded");
      return { recorded: false, reason: "The business case could not be recorded; propose it in Lifecycle Gates." };
    }
  };

  /**
   * Records the §28 dataset lineage the request states, by the requester.
   * Nothing is recorded (and nothing invented) when the request states no
   * training data; a failure is reported, never hidden.
   */
  const recordRequestDatasetLineage = async (
    request: FastifyRequest,
    operation: ModelBuildOperation
  ): Promise<{ recorded: true; created: boolean } | { recorded: false; reason: string }> => {
    const statement = datasetLineageFromRequest(operation.trainingData);
    if (!statement) return { recorded: false, reason: "The request states no training data." };
    const governance = app.modelFactoryGovernance;
    if (!governance) return { recorded: false, reason: NO_LEDGER };
    try {
      const recorded = await governance.recordDatasetLineage(ledgerTenantFor(request), operation.targetModelId, statement, operation.requestedBy);
      if (!recorded.recorded) return { recorded: false, reason: `The dataset lineage was not recorded: ${recorded.reason}.` };
      return { recorded: true, created: recorded.created };
    } catch (error) {
      request.log.warn({ err: error, operationId: operation.id }, "model_factory.dataset_lineage_not_recorded");
      return { recorded: false, reason: "The dataset lineage could not be recorded." };
    }
  };

  /**
   * The tier a request's model is governed at: its catalog record's (which
   * the RMCB or a risk assessment may have raised), else the one locked at
   * approval, else the requester's preliminary tier.
   */
  const governedTierOf = async (operation: ModelBuildOperation): Promise<ModelRiskTier> => {
    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((entry) => entry.id === operation.targetModelId);
    return model?.mrmf?.riskTier ?? operation.mrmfRiskTier ?? operation.preliminaryRiskTier;
  };

  // Models requested before the catalog record carried the request's
  // intended use and description get them once, from their saved request
  // (the latest one through intake; a DevOps direct pull declared none).
  // Idempotent: a record that already has an intended use is left alone.
  app.addHook("onReady", async () => {
    void (async () => {
      const tenantId = installationTenant(app.config);
      const operations = (await listOperations(tenantId))
        .filter((operation) => !operation.pullSource)
        .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
      const catalog = await app.platform.adminRegistry.getModelCatalog();
      let filled = 0;
      for (const model of catalog.models) {
        if (model.mrmf?.intendedUse) continue;
        const request = operations.find((operation) => operation.targetModelId === model.id);
        if (!request || !model.mrmf) continue;
        await app.platform.adminRegistry.upsertModel({
          ...model,
          mrmf: {
            ...model.mrmf,
            intendedUse: request.businessMetadata.operationalIntendedUse,
            description: model.mrmf.description ?? requestDescription(request)
          }
        });
        filled += 1;
      }
      if (filled > 0) app.log.info({ event: "model_factory.request_details_backfilled", filled }, "model_factory.request_details_backfilled");
    })().catch((error: unknown) => app.log.warn({ err: error }, "model_factory.request_details_backfill_failed"));
  });

  app.get(
    "/api/admin/model-build-requests",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleRead)
    },
    async (request, reply) => {
      try {
        const operations = await listOperations(tenantFor(request));
        const principal = principalFor(request);
        const visible = hasAnyRole(principal, roleSeesAllRequests)
          ? operations
          : operations.filter((operation) => operation.requestedBy === principal.userId);
        // Pending requests the caller did not make (the maker-checker rule), over every page.
        const awaitingDecision = visible.filter((operation) => operation.status === "PENDING_APPROVAL" && operation.requestedBy !== principal.userId).length;
        // A caller that names a page gets that page of what it may see; any other caller gets all of it.
        const query = request.query as { page?: string; limit?: string };
        if (query.page === undefined && query.limit === undefined) {
          return reply.send({ productName: "Federis AI", operations: visible, total: visible.length, awaitingDecision });
        }
        const paged = paginate(visible, parsePage(query.page), parseLimit(query.limit, 20, 100));
        return reply.send({ productName: "Federis AI", operations: paged.items, total: paged.total, page: paged.page, limit: paged.limit, awaitingDecision });
      } catch (error) {
        if (isPostgresPoolTimeout(error)) throw error;
        request.log.error({ error }, "Failed to list model factory operations");
        return reply.status(500).send({ productName: "Federis AI", error: "Failed to load model factory operations." });
      }
    }
  );

  // The request's §26 business case and the attestations its tier requires
  // (missing ones named), as the ledger holds them.
  app.get(
    "/api/admin/model-build-requests/:id/governance",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleRead)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const record = await getOperation(tenantFor(request), id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      const governance = app.modelFactoryGovernance;
      if (!governance) return reply.status(503).send({ productName: "Federis AI", error: NO_LEDGER });
      const view = await governance.view(ledgerTenantFor(request), record.value.targetModelId, await governedTierOf(record.value));
      return reply.send({
        productName: "Federis AI",
        governance: { ...view, developerFromSource: vendorDeveloperOf(record.value.sourceModelId) ?? null }
      });
    }
  );

  // A requester names the model's owner from the tenant's directory. The
  // MRMF routes (people/search) are closed to the end-user tier, which may
  // still request a model, so the same search is offered here to exactly
  // those who may request. Names and emails of the caller's own tenant only.
  app.get(
    "/api/admin/model-build-requests/people/search",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleRequest)
    },
    async (request, reply) => {
      const parsed = z.object({ q: z.string().trim().min(2).max(100) }).safeParse(request.query);
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: "q: 2 to 100 characters." });
      if (!app.pg?.pool) return reply.status(503).send({ productName: "Federis AI", error: "The employee directory (PostgreSQL) is not configured." });
      return { people: await searchDirectoryPeople(app.pg.pool, ledgerTenantFor(request), parsed.data.q) };
    }
  );

  app.post(
    "/api/admin/model-build-requests",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleRequest)
    },
    async (request, reply) => {
      const parsed = ModelBuildRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Invalid model build request." });
      }
      const operationError = validateOperationSpecificFields(parsed.data);
      if (operationError) return reply.status(400).send({ productName: "Federis AI", error: operationError });

      const principal = principalFor(request);
      const timestamp = now();
      const preliminaryRiskTier = calculateMrmfRiskTier({
        materiality: parsed.data.businessMetadata.financialMaterialityLevel,
        // Complexity isn't a requester-declared input (RBI MRMF 2026 §19: it
        // reflects difficulty of oversight/explainability, which the 2nd
        // line assesses) — assume MEDIUM here so this preliminary estimate
        // can't understate risk purely by omission; the approver's own
        // complexity/riskTier selection at approval time is authoritative.
        complexity: "MEDIUM",
        autonomy: parsed.data.businessMetadata.autonomyLevel
      });
      const operation: ModelBuildOperation = {
        id: randomUUID(),
        ...parsed.data,
        preliminaryRiskTier,
        status: "PENDING_APPROVAL",
        requestedBy: principal.userId,
        ...(displayNameOf(principal) ? { requestedByName: displayNameOf(principal) } : {}),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      await saveOperation(tenantFor(request), operation);
      notificationBus.publish(tenantFor(request));

      // Step 11 — PROPOSED lifecycle stage: give the inventory ledger
      // visibility into this request from the moment it's submitted, not
      // only after a build completes (Step 4/5's CANDIDATE/VALIDATION_PENDING
      // upsert). Only for a genuinely new target model id — a request
      // against an id that already has a catalog record (e.g. a fine-tune
      // of an existing, already-ACTIVE model) must not have its real
      // lifecycleState clobbered back to PROPOSED just because someone
      // opened a new build request for it.
      const existingCatalogEntry = (await app.platform.adminRegistry.getModelCatalog()).models
        .find((m) => m.id === operation.targetModelId);
      const requestOrigin = originOfRequest(operation);
      const requestDeveloper = requestOrigin === "THIRD_PARTY" ? vendorDeveloperOf(operation.sourceModelId) : undefined;
      if (!existingCatalogEntry) {
        try {
          await app.platform.adminRegistry.upsertModel({
            id: operation.targetModelId,
            displayName: `${operation.targetModelId} (proposed)`,
            status: "CANDIDATE",
            runtimeTarget: "mock",
            providerModelId: operation.sourceModelId,
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET" as Classification,
            sourceSystem: "MODEL_FACTORY",
            requestedBy: operation.requestedBy,
            requestedAt: operation.createdAt,
            approvedBy: "PENDING_REQUEST_APPROVAL",
            notes: [`Model Factory request ${operation.id} submitted by ${operation.requestedBy}, awaiting maker-checker approval.`],
            mrmf: ModelMrmfMetadataSchema.parse({
              lifecycleState: "PROPOSED",
              businessOwner: operation.businessMetadata.modelOwnerLead,
              // From the source the request names: a published model is a
              // third party's (fine-tuned: HYBRID), its publisher the
              // developer of record; never the INTERNAL default.
              origin: requestOrigin,
              ...(requestDeveloper ? { modelDeveloper: requestDeveloper, developerId: requestDeveloper } : {}),
              ...(operation.datasetRef ? { datasetRef: operation.datasetRef } : {}),
              // The inventory record states what the requester declared,
              // not a generic description.
              intendedUse: operation.businessMetadata.operationalIntendedUse,
              description: requestDescription(operation),
              materiality: operation.businessMetadata.financialMaterialityLevel,
              autonomy: operation.businessMetadata.autonomyLevel,
              riskTier: preliminaryRiskTier
            })
          });
        } catch (error) {
          // Best-effort visibility only — the build-request record above
          // (already saved) remains the source of truth either way, so a
          // failure here must not fail the actual request submission.
          request.log.warn({ error, operationId: operation.id }, "Failed to create PROPOSED catalog stub for new model factory request.");
        }
      }

      // §26: the request's business case goes to the RMCB admin at once;
      // approving the request waits for their decision on it.
      const businessCase = await proposeRequestBusinessCase(request, operation);
      const datasetLineage = await recordRequestDatasetLineage(request, operation);

      appendBuildAudit(app, request, "action_requested", `Model factory request ${operation.id} created.`, {
        operationId: operation.id,
        operationType: operation.operationType,
        sourceModelId: operation.sourceModelId,
        targetModelId: operation.targetModelId,
        requestedVersion: operation.requestedVersion,
        licenseId: operation.licenseId,
        sourceRevision: operation.sourceRevision,
        status: operation.status,
        businessMetadata: operation.businessMetadata,
        preliminaryRiskTier: operation.preliminaryRiskTier,
        businessCase,
        datasetLineage
      });
      return reply.status(201).send({ productName: "Federis AI", operation, businessCase, datasetLineage });
    }
  );

  app.post(
    "/api/admin/model-build-requests/:id/approve",
    {
      preValidation: [app.authenticate],
      // The same roles as roleApproval (PLATFORM_ADMIN, with its ADMIN and
      // POLICY_ADMIN aliases), as a requireRoles gate so the console
      // offers approve only to those who hold it (route-capabilities.ts).
      preHandler: requireRoles(["PLATFORM_ADMIN"], "Model Factory request decision")
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const parsed = ApproveRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Approval note is required." });
      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      const principal = principalFor(request);
      if (record.value.requestedBy === principal.userId) return reply.status(409).send({ productName: "Federis AI", error: "Maker-checker separation prevents the requester from approving the same operation." });
      if (record.value.status !== "PENDING_APPROVAL") return reply.status(409).send({ productName: "Federis AI", error: `Only PENDING_APPROVAL requests can be approved; current status is ${record.value.status}.` });

      // §26: the request is approved only once the RMCB admin approved its
      // business case. Without the ledger, or when it cannot be read, the
      // approval is refused (fail closed).
      const governance = app.modelFactoryGovernance;
      if (!governance) return reply.status(503).send({ productName: "Federis AI", error: NO_LEDGER });
      let businessCaseStatuses: Awaited<ReturnType<typeof governance.businessCaseStatuses>>;
      try {
        businessCaseStatuses = await governance.businessCaseStatuses(ledgerTenantFor(request), record.value.targetModelId);
      } catch (error) {
        if (error instanceof PrincipalTenantRefusedError) throw error;
        request.log.error({ err: error, operationId: id }, "model_factory.business_case_unreadable");
        return reply.status(503).send({ productName: "Federis AI", error: "The business case could not be read from the MRMF ledger; the request was not approved." });
      }
      const businessCaseRefusal = businessCaseApprovalRefusal(record.value.targetModelId, businessCaseStatuses);
      if (businessCaseRefusal) return reply.status(409).send({ productName: "Federis AI", error: businessCaseRefusal });

      // Anti-dilution lock: the approver's riskTier may raise the
      // requester's preliminaryRiskTier freely, but lowering it requires an
      // explicit, recorded reason — otherwise a low complexity/autonomy
      // call at approval could silently mask the materiality-driven
      // preliminary estimate the 1st line already flagged at intake.
      if (
        parsed.data.riskTier !== undefined &&
        !isRiskTierAtLeast(parsed.data.riskTier, record.value.preliminaryRiskTier) &&
        !parsed.data.riskTierOverrideReason
      ) {
        return reply.status(400).send({
          productName: "Federis AI",
          error: `riskTierOverrideReason is required to approve at ${parsed.data.riskTier}, below the requester's preliminary tier of ${record.value.preliminaryRiskTier}.`
        });
      }

      // A THIRD_PARTY/HYBRID origin means someone outside this
      // organization (or outside the requester's own control) actually
      // built some or all of the model, which is exactly the case
      // evaluateModelDeploymentEligibility's vendor-due-diligence gate and
      // evaluateSegregationOfDuties both need a real developer identity
      // for — "Unassigned" (the schema default) isn't evidence of
      // anything. Enforced server-side, not just as a UI nicety, since
      // this endpoint has other callers (scripts, direct API use) besides
      // the approve modal.
      // A third party's model has its publisher as developer when the
      // approver names none ("vendor:<publisher>", from the source).
      const modelDeveloper =
        parsed.data.modelDeveloper ?? (parsed.data.origin === "THIRD_PARTY" ? vendorDeveloperOf(record.value.sourceModelId) : undefined);
      if (
        (parsed.data.origin === "THIRD_PARTY" || parsed.data.origin === "HYBRID") &&
        !modelDeveloper
      ) {
        return reply.status(400).send({
          productName: "Federis AI",
          error: `modelDeveloper is required when origin is ${parsed.data.origin} — record who actually built the model.`
        });
      }

      const timestamp = now();
      // Always set, never left undefined — an explicit approver-supplied
      // date wins; otherwise default to exactly one year out, so every
      // approved model actually gets an annual-review deadline instead of
      // silently having none (see the schema comment above).
      const annualReviewDueAt = parsed.data.annualReviewDueAt ?? (() => {
        const oneYearOut = new Date(timestamp);
        oneYearOut.setFullYear(oneYearOut.getFullYear() + 1);
        return oneYearOut.toISOString();
      })();
      const operation: ModelBuildOperation = {
        ...record.value,
        status: "QUEUED",
        approvedBy: principal.userId,
        ...(displayNameOf(principal) ? { approvedByName: displayNameOf(principal) } : {}),
        approvalNote: parsed.data.approvalNote,
        approvedAt: timestamp,
        updatedAt: timestamp,
        mrmfAnnualReviewDueAt: annualReviewDueAt,
        ...(parsed.data.businessOwner !== undefined ? { mrmfBusinessOwner: parsed.data.businessOwner } : {}),
        ...(parsed.data.origin !== undefined ? { mrmfOrigin: parsed.data.origin } : {}),
        ...(modelDeveloper !== undefined ? { mrmfModelDeveloper: modelDeveloper } : {}),
        ...(parsed.data.riskTier !== undefined ? { mrmfRiskTier: parsed.data.riskTier, riskTierLockedBy: principal.userId, riskTierLockedAt: timestamp } : {}),
        ...(parsed.data.materiality !== undefined ? { mrmfMateriality: parsed.data.materiality } : {}),
        ...(parsed.data.complexity !== undefined ? { mrmfComplexity: parsed.data.complexity } : {}),
        ...(parsed.data.autonomy !== undefined ? { mrmfAutonomy: parsed.data.autonomy } : {}),
        ...(parsed.data.killSwitchEnabled !== undefined ? { mrmfKillSwitchEnabled: parsed.data.killSwitchEnabled } : {}),
        ...(parsed.data.riskTierOverrideReason !== undefined ? { riskTierOverrideReason: parsed.data.riskTierOverrideReason } : {})
      };
      await saveOperation(tenantId, operation);
      notificationBus.publish(tenantId);

      // Sync the catalog record's MRMF metadata NOW, at admin approval —
      // not deferred until DevOps deploys, which is what this used to do.
      // RMCB's oversight-approval action (model-risk-governance.ts) reads
      // the catalog's own mrmf record; before this sync, that meant RMCB
      // reviewed whatever the requester's own preliminary intake-stub
      // guess was (materiality/complexity/autonomy self-declared at
      // request time, riskTier derived from it) — never the actual
      // locked riskTier, business owner, model developer, and annual
      // review date an Admin/Compliance approver just recorded above.
      // Admin approval must land in the catalog before RMCB can review
      // it; see the matching gate on the oversight-approval endpoint
      // itself, which refuses to act while a model is still PROPOSED
      // (i.e. before this block ever runs).
      const effectiveRiskTier = parsed.data.riskTier ?? record.value.preliminaryRiskTier;
      // The tenant's control profile says which tiers need the RMCB.
      const requiresOversight = getMrmfRuntimeGate().tierControlsFor(tenantFor(request), effectiveRiskTier).requireRmcbApproval;
      try {
        const existingCatalog = await app.platform.adminRegistry.getModelCatalog();
        const existingModel = existingCatalog.models.find((m) => m.id === record.value.targetModelId);
        await app.platform.adminRegistry.upsertModel({
          id: record.value.targetModelId,
          displayName: existingModel?.displayName ?? `${record.value.targetModelId} (${record.value.requestedVersion})`,
          status: existingModel?.status ?? "CANDIDATE",
          runtimeTarget: existingModel?.runtimeTarget ?? "mock",
          providerModelId: existingModel?.providerModelId ?? record.value.sourceModelId,
          tensorParallelSize: existingModel?.tensorParallelSize ?? 1,
          pipelineParallelSize: existingModel?.pipelineParallelSize ?? 1,
          minClearance: existingModel?.minClearance ?? ("SECRET" as Classification),
          approvedBy: principal.userId,
          ...(displayNameOf(principal) ? { approvedByName: displayNameOf(principal) } : {}),
          requestedBy: record.value.requestedBy,
          ...(record.value.requestedByName ? { requestedByName: record.value.requestedByName } : {}),
          requestedAt: record.value.createdAt,
          notes: existingModel?.notes ?? [
            `Approved by ${principal.userId} on ${timestamp}; awaiting ${requiresOversight ? "RMCB oversight review and " : ""}deployment.`
          ],
          mrmf: ModelMrmfMetadataSchema.parse({
            ...existingModel?.mrmf,
            // The one lifecycle transition admin approval itself owns:
            // PROPOSED -> awaiting RMCB (HIGH/CRITICAL tier) or awaiting
            // deployment (everything else). Never ACTIVE here — that
            // stays /deploy's exclusive responsibility, unchanged.
            lifecycleState: requiresOversight ? "OVERSIGHT_PENDING" : "VALIDATION_PENDING",
            businessOwner: parsed.data.businessOwner ?? existingModel?.mrmf?.businessOwner,
            // A request's record from before origin came from the source
            // still carries the INTERNAL default; the source states it.
            origin: parsed.data.origin ?? requestRecordOrigin(existingModel, record.value),
            // A record from before the request carried these gets them now.
            intendedUse: existingModel?.mrmf?.intendedUse ?? record.value.businessMetadata.operationalIntendedUse,
            description: existingModel?.mrmf?.description ?? requestDescription(record.value),
            modelDeveloper: modelDeveloper ?? existingModel?.mrmf?.modelDeveloper,
            annualReviewDueAt,
            riskTier: effectiveRiskTier,
            materiality: parsed.data.materiality ?? existingModel?.mrmf?.materiality,
            complexity: parsed.data.complexity ?? existingModel?.mrmf?.complexity,
            autonomy: parsed.data.autonomy ?? existingModel?.mrmf?.autonomy,
            killSwitchEnabled: parsed.data.killSwitchEnabled ?? existingModel?.mrmf?.killSwitchEnabled ?? true,
            // The approver of record: validation must be independent of them
            // (pre-production-validation.ts evaluateIndependence).
            approverId: principal.userId,
            approver: displayNameOf(principal) ?? principal.userId,
            // Awaiting the committee from now on (the RMCB queue and the
            // eligibility reason say PENDING, not NOT_REQUIRED); a decision
            // already recorded is kept.
            ...(requiresOversight && (existingModel?.mrmf?.oversightApprovalStatus ?? "NOT_REQUIRED") === "NOT_REQUIRED"
              ? { oversightApprovalStatus: "PENDING" as const }
              : {})
          })
        });
      } catch (err) {
        request.log.warn({ err }, "Could not sync admin-approved MRMF data to the catalog at approval time.");
      }

      appendBuildAudit(app, request, "action_policy_evaluated", `Model factory request ${id} approved and queued for external execution.`, {
        operationId: id,
        requestedBy: record.value.requestedBy,
        approvedBy: principal.userId,
        status: operation.status,
        mrmfBusinessOwner: parsed.data.businessOwner,
        mrmfOrigin: parsed.data.origin,
        mrmfModelDeveloper: modelDeveloper,
        mrmfAnnualReviewDueAt: annualReviewDueAt,
        preliminaryRiskTier: record.value.preliminaryRiskTier,
        mrmfRiskTier: parsed.data.riskTier,
        riskTierOverrideReason: parsed.data.riskTierOverrideReason
      });
      return reply.send({ productName: "Federis AI", operation, executorConfigured: Boolean(app.config.FEDERIS_MODEL_BUILDER_ENDPOINT) });
    }
  );

  app.post(
    "/api/admin/model-build-requests/:id/start",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleApproval)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      if (record.value.status !== "QUEUED") return reply.status(409).send({ productName: "Federis AI", error: `Only QUEUED requests can start; current status is ${record.value.status}.` });
      const endpoint = app.config.FEDERIS_MODEL_BUILDER_ENDPOINT?.trim();
      if (!endpoint) {
        return reply.status(503).send({ productName: "Federis AI", error: "No external model builder is configured. Configure FEDERIS_MODEL_BUILDER_ENDPOINT before starting an operation." });
      }

      const timestamp = now();
      const operation: ModelBuildOperation = { ...record.value, status: "RUNNING", executorRef: endpoint, startedAt: timestamp, updatedAt: timestamp };
      await saveOperation(tenantId, operation);
      notificationBus.publish(tenantId);
      appendBuildAudit(app, request, "action_execution_started", `Model factory request ${id} dispatched to the configured external builder.`, { operationId: id, executorRef: endpoint });

      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(app.config.FEDERIS_MODEL_BUILDER_AUTH_TOKEN
              ? { authorization: `Bearer ${app.config.FEDERIS_MODEL_BUILDER_AUTH_TOKEN}` }
              : {})
          },
          body: JSON.stringify({ operationId: id, tenantId, requestedBy: record.value.requestedBy, operation: record.value })
        });
        if (!response.ok) throw new Error(`Builder returned HTTP ${response.status}.`);
        return reply.send({ productName: "Federis AI", operation, message: "Operation dispatched. Await the builder completion callback." });
      } catch (error) {
        const message = error instanceof Error ? error.message : "External builder dispatch failed.";
        const failed: ModelBuildOperation = { ...operation, status: "FAILED", errorMessage: message, completedAt: now(), updatedAt: now() };
        await saveOperation(tenantId, failed);
        notificationBus.publish(tenantId);
        appendBuildAudit(app, request, "action_failed", `Model factory request ${id} could not be dispatched.`, { operationId: id, error: message, executorRef: endpoint });
        return reply.status(502).send({ productName: "Federis AI", error: message });
      }
    }
  );

  app.post(
    "/api/admin/model-build-requests/:id/complete",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleApproval)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const parsed = CompleteRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Artifact completion data is invalid." });
      const tenantId = tenantFor(request);
      if (!isUuid(tenantId)) return reply.status(422).send({ productName: "Federis AI", error: "The authenticated tenant must be a UUID before a model version can be created in the model ledger." });
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      if (record.value.status !== "RUNNING" && record.value.status !== "QUEUED") return reply.status(409).send({ productName: "Federis AI", error: `Only RUNNING or QUEUED requests can complete; current status is ${record.value.status}.` });
      if (!app.pg?.pool) {
        // Completing an operation registers a real model catalog/version
        // row via direct SQL — there's no in-memory equivalent for that
        // (unlike list/get/save above), so this step genuinely requires
        // PostgreSQL even in local-demo mode.
        return reply.status(503).send({
          productName: "Federis AI",
          error: "Completing a model factory operation requires PostgreSQL — not configured for this deployment."
        });
      }

      const client = await app.pg.pool.connect();
      try {
        await client.query("BEGIN");
        const catalog = await client.query<{ model_id: string }>(
          `SELECT model_id FROM federis_model_catalog WHERE tenant_id = $1 AND model_name = $2 LIMIT 1`,
          [tenantId, record.value.targetModelId]
        );
        const modelId = catalog.rows[0]?.model_id ?? (await client.query<{ model_id: string }>(
          `INSERT INTO federis_model_catalog
             (tenant_id, model_name, description, model_type, approval_status, requires_maker_checker, approval_count)
           VALUES ($1, $2, $3, 'OPEN_WEIGHT', 'CANDIDATE', true, 0)
           RETURNING model_id`,
          [tenantId, record.value.targetModelId, `Model factory catalog entry for ${record.value.targetModelId}`]
        )).rows[0]!.model_id;

        const version = await client.query<{ version_id: string }>(
          `INSERT INTO federis_model_versions (
             model_id, version_number, version_tag, status, model_uri, model_format,
             framework_version, hyperparameters, validation_metrics, metadata,
             parent_version_id, tenant_id, created_by, created_by_name,
             model_name, version, environment, artifact_uri, artifact_digest,
             framework, metrics, tags
           ) VALUES ($1, $2, $3, 'DRAFT', $4, 'HUGGINGFACE', 'external-builder', $5::jsonb, '{}'::jsonb, $6::jsonb,
                     $7, $8, $9, $10, $11, $2, 'DEV', $4, $5, 'HUGGINGFACE', '{}'::jsonb, $6::jsonb)
           RETURNING version_id`,
          [
            modelId,
            record.value.requestedVersion,
            `${record.value.operationType.toLowerCase()}-${record.value.requestedVersion}`,
            parsed.data.artifactUri,
            JSON.stringify({ ...record.value.config, sourceModelId: record.value.sourceModelId, sourceRevision: record.value.sourceRevision, licenseId: record.value.licenseId, quantization: record.value.quantization, fineTuneMethod: record.value.fineTuneMethod }),
            JSON.stringify({ ...parsed.data.resultMetadata, modelFactoryOperationId: id, artifactDigest: parsed.data.artifactDigest, licenseId: record.value.licenseId, sourceRevision: record.value.sourceRevision }),
            record.value.baseVersionId ?? null,
            tenantId,
            isUuid(record.value.requestedBy) ? record.value.requestedBy : null,
            record.value.requestedByName ?? record.value.requestedBy,
            record.value.targetModelId
          ]
        );
        // Automatic staging provisioning (RBI MRMF 2026 §26/§29 "no record,
        // no deployment"): auto-submit the independently-signed governance
        // artifact this completed build will need before it can reach
        // STAGING/PROD (see hasApprovedModelArtifact in model-lifecycle.ts),
        // instead of leaving it as a separate manual step someone has to
        // remember to do via POST /api/governance/artifacts. This does NOT
        // approve/sign it — that still requires an independent
        // COMPLIANCE/PLATFORM_ADMIN actor via the existing
        // /api/governance/artifacts/:id/approve endpoint, so the gate stays
        // exactly as strict; only the redundant manual submission step is
        // removed. ON CONFLICT DO NOTHING because the table's own unique
        // constraint is (tenant, type, name, version, digest) — a retried
        // /complete call for the same artifact must stay idempotent.
        await client.query(
          `INSERT INTO federis_governance_artifacts
             (tenant_id, artifact_type, artifact_name, artifact_version, digest, metadata, requested_by)
           VALUES ($1, 'MODEL', $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (tenant_id, artifact_type, artifact_name, artifact_version, digest) DO NOTHING`,
          [
            tenantId,
            record.value.targetModelId,
            record.value.requestedVersion,
            parsed.data.artifactDigest,
            JSON.stringify({ modelFactoryOperationId: id, sourceModelId: record.value.sourceModelId, licenseId: record.value.licenseId }),
            record.value.requestedBy
          ]
        );
        await client.query("COMMIT");

        // Give the just-built artifact an AdminRegistry catalog entry now,
        // not only at /deploy — otherwise there is nowhere for the
        // hallucination/fairness benchmark endpoints (model-risk-governance.ts)
        // to record a result against, and the governance-artifact approve
        // gate below has nothing to check. status: CANDIDATE / lifecycleState:
        // VALIDATION_PENDING (both pre-existing catalog states, previously
        // unused by this flow) keep it correctly ineligible for chat/query
        // traffic (evaluateModelDeploymentEligibility requires ACTIVE) until
        // /deploy later promotes it — this call only adds a place for
        // validation evidence to live, it does not change eligibility.
        await app.platform.adminRegistry.upsertModel({
          id: record.value.targetModelId,
          displayName: `${record.value.targetModelId} (${record.value.requestedVersion})`,
          status: "CANDIDATE",
          runtimeTarget: "mock",
          providerModelId: record.value.sourceModelId,
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "SECRET" as Classification,
          sourceSystem: "MODEL_FACTORY",
          requestedBy: record.value.requestedBy,
          requestedAt: record.value.createdAt,
          // Not approved yet — this record only exists so validation
          // evidence has somewhere to attach; approvedBy/notes are
          // placeholders the real /deploy upsert below overwrites once an
          // actual Platform/Policy Admin signs off.
          approvedBy: "PENDING_VALIDATION",
          notes: [`Awaiting validation and approval after model factory build ${id}.`],
          mrmf: ModelMrmfMetadataSchema.parse({
            lifecycleState: "VALIDATION_PENDING",
            ...(record.value.mrmfBusinessOwner !== undefined ? { businessOwner: record.value.mrmfBusinessOwner } : {}),
            ...(record.value.mrmfOrigin !== undefined ? { origin: record.value.mrmfOrigin } : {}),
            ...(record.value.mrmfModelDeveloper !== undefined ? { modelDeveloper: record.value.mrmfModelDeveloper } : {}),
            ...(record.value.mrmfAnnualReviewDueAt !== undefined ? { annualReviewDueAt: record.value.mrmfAnnualReviewDueAt } : {}),
            ...(record.value.mrmfRiskTier !== undefined ? { riskTier: record.value.mrmfRiskTier } : {}),
            ...(record.value.mrmfMateriality !== undefined ? { materiality: record.value.mrmfMateriality } : {}),
            ...(record.value.mrmfComplexity !== undefined ? { complexity: record.value.mrmfComplexity } : {}),
            ...(record.value.mrmfAutonomy !== undefined ? { autonomy: record.value.mrmfAutonomy } : {}),
            // Found during a review: every other approve-time field above is
            // carried into this first catalog record, but killSwitchEnabled
            // was missing here, so a model whose approver checked "Kill
            // switch configured" would still show killSwitchEnabled: false
            // (the schema default) for the entire VALIDATION_PENDING/
            // OVERSIGHT_PENDING window, until /deploy re-derives it from
            // this same record.value.mrmfKillSwitchEnabled and corrects it.
            // Same ?? true default as /deploy uses (kill switch enabled by
            // default is the safer assumption when the approver left it
            // unset), for consistency between the two places this value is
            // written.
            killSwitchEnabled: record.value.mrmfKillSwitchEnabled ?? true
          })
        });

        const principal = principalFor(request);
        const completed: ModelBuildOperation = {
          ...record.value,
          status: "SUCCEEDED",
          resultArtifactUri: parsed.data.artifactUri,
          resultArtifactDigest: parsed.data.artifactDigest,
          resultVersionId: version.rows[0]!.version_id,
          resultMetadata: parsed.data.resultMetadata,
          executorRef: parsed.data.executorRef,
          completedAt: now(),
          updatedAt: now()
        };
        await saveOperation(tenantId, completed);
        notificationBus.publish(tenantId);
        appendBuildAudit(app, request, "action_executed", `Model factory request ${id} completed and registered as a draft version.`, { operationId: id, resultVersionId: completed.resultVersionId, artifactDigest: completed.resultArtifactDigest, executorRef: completed.executorRef, completedBy: principal.userId });
        return reply.status(201).send({
          productName: "Federis AI",
          operation: completed,
          versionId: completed.resultVersionId,
          deploymentGate: "A governance-artifact admission record has been submitted automatically for this build (PENDING_APPROVAL). An independent Compliance/Platform Admin must approve it via /api/governance/artifacts before staging or production deployment is eligible."
        });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        if (isPostgresPoolTimeout(error)) throw error;
        request.log.error({ error, operationId: id }, "Failed to register completed model factory artifact");
        return reply.status(500).send({ productName: "Federis AI", error: error instanceof Error ? error.message : "Failed to register completed model artifact." });
      } finally {
        client.release();
      }
    }
  );

  app.get(
    "/api/admin/model-build-requests/notifications",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleRead)
    },
    async (request, reply) => {
      try {
        const principal = principalFor(request);
        const operations = await listOperations(tenantFor(request));
        return reply.send({
          productName: "Federis AI",
          notifications: computeModelBuildNotifications(operations, principal)
        });
      } catch (error) {
        if (isPostgresPoolTimeout(error)) throw error;
        request.log.error({ error }, "Failed to fetch model build notifications");
        return reply.status(500).send({ productName: "Federis AI", error: "Failed to load notifications." });
      }
    }
  );

  // Changes reach open consoles as realtime signals (routes/realtime.ts):
  // every mutation below publishes "model-builds", and each console then
  // re-reads GET .../notifications for its own list.

  app.post(
    "/api/admin/model-build-requests/:id/reject",
    {
      preValidation: [app.authenticate],
      // The same roles as roleApproval (PLATFORM_ADMIN, with its ADMIN and
      // POLICY_ADMIN aliases), as a requireRoles gate so the console
      // offers reject only to those who hold it (route-capabilities.ts).
      preHandler: requireRoles(["PLATFORM_ADMIN"], "Model Factory request decision")
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const parsed = RejectRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Rejection reason is required." });
      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      const principal = principalFor(request);
      if (record.value.requestedBy === principal.userId) {
        return reply.status(409).send({
          productName: "Federis AI",
          error: "Maker-checker separation prevents the requester from rejecting their own operation. Use cancel instead."
        });
      }
      if (record.value.status !== "PENDING_APPROVAL") return reply.status(409).send({ productName: "Federis AI", error: `Only PENDING_APPROVAL requests can be rejected; current status is ${record.value.status}.` });

      const timestamp = now();
      const operation: ModelBuildOperation = {
        ...record.value,
        status: "REJECTED",
        rejectedBy: principal.userId,
        rejectionReason: parsed.data.rejectionReason,
        updatedAt: timestamp,
        completedAt: timestamp
      };
      await saveOperation(tenantId, operation);
      notificationBus.publish(tenantId);
      appendBuildAudit(app, request, "action_policy_evaluated", `Model factory request ${id} rejected by platform admin.`, {
        operationId: id,
        requestedBy: record.value.requestedBy,
        rejectedBy: principal.userId,
        rejectionReason: parsed.data.rejectionReason,
        status: operation.status
      });
      return reply.send({ productName: "Federis AI", operation });
    }
  );

  app.post(
    "/api/admin/model-build-requests/:id/deploy",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleDeploy)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const parsed = DeployRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Invalid deployment request." });

      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      if (record.value.status !== "QUEUED" && (record.value.status as string) !== "APPROVED_BY_ADMIN" && record.value.status !== "RUNNING") {
        return reply.status(409).send({ productName: "Federis AI", error: `Only approved/queued requests can be deployed; current status is ${record.value.status}.` });
      }

      // The passport attestations the tier requires under the framework
      // settings in force (requiredAttestations), checked before anything
      // is provisioned. Without the ledger, or when it cannot be read, the
      // deploy is refused (fail closed).
      const governance = app.modelFactoryGovernance;
      if (!governance) return reply.status(503).send({ productName: "Federis AI", error: NO_LEDGER });
      const governedTier = await governedTierOf(record.value);
      let attestationCheck: Awaited<ReturnType<typeof governance.missingAttestations>>;
      try {
        attestationCheck = await governance.missingAttestations(ledgerTenantFor(request), record.value.targetModelId, governedTier);
      } catch (error) {
        if (error instanceof PrincipalTenantRefusedError) throw error;
        request.log.error({ err: error, operationId: id }, "model_factory.attestations_unreadable");
        return reply.status(503).send({ productName: "Federis AI", error: "The model's attestations could not be read from the MRMF ledger; nothing was deployed." });
      }
      if (!attestationCheck.hasInventoryRecord) {
        return reply.status(409).send({ productName: "Federis AI", error: `${record.value.targetModelId} has no inventory record in the MRMF ledger; nothing was deployed.` });
      }
      const attestationRefusal = attestationDeployRefusal(record.value.targetModelId, governedTier, attestationCheck.missing);
      if (attestationRefusal) return reply.status(409).send({ productName: "Federis AI", error: attestationRefusal });

      // Pre-deploy validation gate removed by explicit decision: this
      // platform has no real build pipeline (no path in the actual UI
      // ever calls /start — see model-builds.ts's own dead
      // startModelBuildRequest wiring — so no artifact/endpoint exists
      // before deploy for a validation run to test against). Fairness/
      // hallucination validation now happens AFTER deployment instead —
      // see the auto-triggered validation flow following a successful
      // deploy below — and the score is surfaced once it completes,
      // rather than trying to block deploy on evidence that couldn't
      // exist yet at this point in the pipeline.

      const principal = principalFor(request);
      const timestamp = now();
      const runtimeTarget = parsed.data.runtimeTarget;
      // Every deploy target is a catalog runtime target as it is ("ollama"
      // included — it used to be recorded as "vllm").
      const catalogRuntimeTarget: ApprovedModelRuntimeTarget = runtimeTarget;
      const isExternalApi = runtimeTarget === "external_openai" || runtimeTarget === "external_anthropic";
      // The name the runtime serves the model under. An external API or an
      // Ollama engine can name it differently from the requested source
      // (an Azure deployment name; an Ollama tag for a Hugging Face model),
      // so the deployer may give it; the request's sourceModelId stays as
      // the model's provenance.
      const runtimeModelId =
        (isExternalApi || runtimeTarget === "ollama") && parsed.data.providerModelId ? parsed.data.providerModelId : record.value.sourceModelId;

      let endpointUrl: string;
      let discovered: { inputModalities: Array<"text" | "image">; task: "generate" | "embed" } | undefined;
        let discoveredLicense: string | undefined;
      let realDeploySucceeded: boolean;
      let gpuCapabilityWarning: string | undefined;
      let runtimeNote: string | undefined;
      let localStart: { deployment: string; contextLength: number; gpuMemoryGiB?: number } | undefined;
      const deployTarget = deployTargetFor(runtimeTarget, parsed.data.endpointUrl, parsed.data.gpuConfig || record.value.gpuConfig);
      try {
        ({ endpointUrl, realDeploySucceeded, capabilityWarning: gpuCapabilityWarning, discovered, discoveredLicense, runtimeNote, localStart } = await resolveDeploymentEndpoint(deployTarget.provider, {
          vllmImageResolver,
          ollamaUrl: app.config.FEDERIS_OLLAMA_URL,
          modelId: record.value.targetModelId,
          adminRegistryForVisibility: app.platform.adminRegistry,
          egressPolicyEngine: app.egressPolicyEngine,
          integrationFetcher: app.platform.integrationFetcher,
          sourceModelId: runtimeModelId,
          runtimeTarget,
          explicitEndpointUrl: parsed.data.endpointUrl,
          gpuConfig: parsed.data.gpuConfig || record.value.gpuConfig,
          tensorParallelSize: parsed.data.tensorParallelSize,
          contextLength: parsed.data.contextLength,
          quantization: parsed.data.quantization,
          task: discovered?.task ?? parsed.data.task,
          inputModalities: discovered?.inputModalities ?? parsed.data.inputModalities,
          tritonBackend: parsed.data.tritonBackend,
          tritonProvider: deployTarget.tritonProvider,
          ...(app.gpuScheduler ? { gpuScheduler: app.gpuScheduler } : {}),
          ...(localVllm ? { localVllm } : {}),
          logger: request.log
        }));
        ({ endpointUrl, runtimeNote } = deployTarget.recorded({ endpointUrl, realDeploySucceeded, ...(runtimeNote ? { runtimeNote } : {}) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed: ModelBuildOperation = { ...record.value, status: "FAILED", errorMessage: message, completedAt: timestamp, updatedAt: timestamp };
        await saveOperation(tenantId, failed);
        notificationBus.publish(tenantId);
        appendBuildAudit(app, request, "action_failed", `Model factory request ${id} deployment failed.`, { operationId: id, targetModelId: record.value.targetModelId, runtimeTarget, reason: message });
        return reply.status(502).send({ productName: "Federis AI", error: `Deployment failed: ${message}` });
      }

      const versionId = record.value.resultVersionId || randomUUID();
      const completed: ModelBuildOperation = {
        ...record.value,
        status: "SUCCEEDED",
        deployedBy: principal.userId,
        deployedAt: timestamp,
        deploymentEndpoint: endpointUrl,
        runtimeTarget,
        gpuConfig: parsed.data.gpuConfig || record.value.gpuConfig || "1x NVIDIA A100 (80GB)",
        resultVersionId: versionId,
        completedAt: timestamp,
        updatedAt: timestamp
      };
      // Saved as SUCCEEDED only once the model is in the catalog and pushed
      // to OPA and the gateway (below), so "succeeded" means usable.

      // Register or update the model in the model catalog so it is immediately
      // active and routable — "immediately active" was previously a false
      // claim: upsertModel was never given an `mrmf` field at all, so a
      // brand-new model got ModelMrmfMetadataSchema's own bare default,
      // lifecycleState: "UNDER_DEVELOPMENT" — and
      // evaluateModelDeploymentEligibility (model-governance.ts) hard-requires
      // lifecycleState === "ACTIVE", checked on every /api/query AND chat
      // request (getModelEligibility in chat.ts). The result: catalog.status
      // showed "APPROVED", but every single request for the model was denied
      // with "Model lifecycle state is UNDER_DEVELOPMENT, not ACTIVE." — a
      // pre-existing gap in this deploy handler (not introduced by the
      // external_openai runtime-target work), confirmed directly against a
      // freshly deployed model before this fix. Explicitly setting ACTIVE
      // here is what "deploy" is actually supposed to mean; a re-deploy of
      // an already-active model still merges onto its existing mrmf record
      // (see upsertModel's own merge logic) rather than resetting it.
      try {
        // Found by actually running the full request->approval->validation
        // ->RMCB->deploy chain end to end: ModelMrmfMetadataSchema.parse({})
        // fills in EVERY omitted field with its own schema default (Zod
        // .default(...) doesn't distinguish "explicitly reset" from "never
        // mentioned" once .parse() runs) — so the fully-parsed object below
        // always carried explicit keys like fairnessEvaluationStatus:
        // "NOT_ASSESSED" and oversightApprovalStatus: "NOT_REQUIRED", and
        // upsertModel's merge (`{...existing?.mrmf, ...model.mrmf}`) then
        // let those defaulted keys silently overwrite whatever the model
        // actually had — wiping out real fairness/hallucination/RMCB
        // sign-off state on every single deploy. The comment above this
        // fix used to claim "a re-deploy... still merges onto its existing
        // mrmf record rather than resetting it" — true for OMITTED keys
        // pre-.parse(), false for anything .parse() fills a default into,
        // which in practice was every validation/oversight field. Spreading
        // the model's own EXISTING mrmf first (when a catalog record
        // already exists — e.g. the Step 11 PROPOSED stub, or a prior
        // deploy) before applying deploy's own explicit fields fixes it:
        // now only fields this deploy step actually has an opinion about
        // (lifecycleState, killSwitchEnabled, and whatever the approver
        // set) ever change; everything else the model already had —
        // including validation/RMCB evidence — survives.
        const existingCatalog = await app.platform.adminRegistry.getModelCatalog();
        const existingModel = existingCatalog.models.find((m) => m.id === record.value.targetModelId);

        await app.platform.adminRegistry.upsertModel({
          id: record.value.targetModelId,
          displayName: `${record.value.targetModelId} (${record.value.requestedVersion})`,
          status: "APPROVED",
          runtimeTarget: catalogRuntimeTarget,
          // Declared at request time; reconcileRuntimeEngineProviders
          // replaces it with the model card's own license when readable.
          license: discoveredLicense ?? record.value.licenseId,
          // A perception model's task and modalities come from its backend
          // (owlv2: image + text labels in, detections out; whisper: audio
          // in, transcript out).
          task: perceptionServingFor(parsed.data.tritonBackend)?.task ?? discovered?.task ?? parsed.data.task,
          inputModalities: perceptionServingFor(parsed.data.tritonBackend)?.inputModalities ?? discovered?.inputModalities ?? parsed.data.inputModalities,
          ...(parsed.data.tritonBackend ? { tritonBackend: parsed.data.tritonBackend } : {}),
          ...(perceptionServingFor(parsed.data.tritonBackend) ? { outputModalities: perceptionServingFor(parsed.data.tritonBackend)!.outputModalities } : {}),
          // The "pytorch_diffusion" Triton flavor is the first real
          // runtime target this platform serves image/video *output* from
          // — see ApprovedModelRecordSchema.outputModalities's updated
          // comment. Both are declared, not just one: diffusers.
          // DiffusionPipeline.from_pretrained loads whichever real
          // pipeline class the deployed HF repo declares (an image model
          // or a real text-to-video model), and
          // pytorch_diffusion_backend/model.py (in the Triton serving image)
          // detects and encodes whichever one it actually produced —
          // there's no separate "video" flavor to select at deploy time.
          ...(parsed.data.tritonBackend === "pytorch_diffusion" ? { outputModalities: ["text", "image", "video"] as const } : {}),
          providerModelId: runtimeModelId,
          endpointUrl,
          // Only external_openai ever has one, and only overwrite the stored
          // key when this deploy actually sent one — a re-deploy that leaves
          // the API Key field blank (e.g. rotating only the endpoint URL)
          // must not silently wipe out a previously-set credential.
          ...(isExternalApi && parsed.data.apiKey
            ? { apiKey: parsed.data.apiKey }
            : isExternalApi
              ? { apiKey: existingModel?.apiKey }
              : {}),
          tensorParallelSize: parsed.data.tensorParallelSize,
          pipelineParallelSize: 1,
          minClearance: parsed.data.minClearance as Classification,
          // A deploy-time choice (parsed.data.accessScope) overrides the
          // requester's original stated intent (record.value.accessScope),
          // which in turn falls back to whatever the model already had
          // (default RESTRICTED for a genuinely new one).
          accessScope: parsed.data.accessScope ?? record.value.accessScope ?? existingModel?.accessScope,
          approvedBy: record.value.approvedBy || principal.userId,
          ...(record.value.approvedByName ? { approvedByName: record.value.approvedByName } : {}),
          requestedBy: record.value.requestedBy,
          ...(record.value.requestedByName ? { requestedByName: record.value.requestedByName } : {}),
          requestedAt: record.value.createdAt,
          deployedBy: principal.userId,
          ...(displayNameOf(principal) ? { deployedByName: displayNameOf(principal) } : {}),
          deployedAt: timestamp,
          // Real governance content captured at approval (see
          // MrmfApprovalFieldsSchema) where one was given, generic
          // defaults ("Unassigned", "MEDIUM", "NOT_ASSESSED"...) for
          // anything that wasn't — never fabricated, only what an actual
          // Platform/Policy Admin actually entered. lifecycleState is the
          // one field always forced to ACTIVE here regardless: that's the
          // one binary fact "deployed" is supposed to mean, not a
          // governance judgment call the approval step should own instead.
          mrmf: ModelMrmfMetadataSchema.parse({
            ...existingModel?.mrmf,
            lifecycleState: "ACTIVE",
            ...(record.value.mrmfBusinessOwner !== undefined ? { businessOwner: record.value.mrmfBusinessOwner } : {}),
            ...(record.value.mrmfOrigin !== undefined ? { origin: record.value.mrmfOrigin } : {}),
            ...(record.value.mrmfModelDeveloper !== undefined ? { modelDeveloper: record.value.mrmfModelDeveloper } : {}),
            ...(record.value.mrmfAnnualReviewDueAt !== undefined ? { annualReviewDueAt: record.value.mrmfAnnualReviewDueAt } : {}),
            ...(record.value.mrmfRiskTier !== undefined ? { riskTier: record.value.mrmfRiskTier } : {}),
            ...(record.value.mrmfMateriality !== undefined ? { materiality: record.value.mrmfMateriality } : {}),
            ...(record.value.mrmfComplexity !== undefined ? { complexity: record.value.mrmfComplexity } : {}),
            ...(record.value.mrmfAutonomy !== undefined ? { autonomy: record.value.mrmfAutonomy } : {}),
            // Step 8 (DevOps gatekeeper): defaults to true, not omitted.
            // Previously this only got set when the approver explicitly
            // opted IN via MrmfApprovalFieldsSchema.killSwitchEnabled at
            // approval — every model where nobody remembered to check that
            // box deployed with no working kill switch at all, and
            // updateModelSuspension (admin.ts) then REFUSES to suspend a
            // model with killSwitchEnabled=false, meaning it was
            // un-suspendable in an actual incident. `?? true` keeps the
            // approver's explicit `false` intact (a deliberate opt-out) —
            // it only changes what happens when nobody set it at all.
            // Deliberately NOT falling back to existingModel?.mrmf?.killSwitchEnabled
            // here (unlike the other preserved fields above) — an existing
            // record's killSwitchEnabled=false is usually just its own
            // unset schema default (e.g. the Step 11 PROPOSED stub always
            // starts false), not a deliberate opt-out, and treating it as
            // one would silently reintroduce the exact bug Step 8 fixed.
            // The only trustworthy "opt out" signal is an approver
            // explicitly setting it at approval — everything else, including
            // re-deploys, defaults to the safe (enabled) state.
            killSwitchEnabled: record.value.mrmfKillSwitchEnabled ?? true
          }),
          notes: [
            `Deployed via Maker-Checker flow by ${principal.userId} on ${timestamp}`,
            `Source: ${record.value.sourceModelId} (${record.value.operationType})`,
            `Runtime Target: ${runtimeTarget}`,
            isExternalApi
              ? `External API endpoint: ${endpointUrl}`
              : `GPU Configuration: ${parsed.data.gpuConfig || "Default Cluster Allocation"}`,
            // Disclosed explicitly rather than left implicit: a
            // catalog/endpoint record alone can't tell a later reader
            // whether real infra was actually provisioned by this request
            // (realDeploySucceeded) versus an already-running instance
            // being registered, or (local-demo / unimplemented runtime
            // with an explicit endpoint) neither.
            realDeploySucceeded
              ? runtimeTarget === "ollama"
                ? `Served by Ollama at ${endpointUrl} (model ${runtimeModelId}, pulled into Ollama if it wasn't there).`
                : localStart
                  ? `Deployed to this machine's vLLM runtime by this request (Hugging Face pull: ${record.value.sourceModelId}).`
                  : `Real Kubernetes Deployment provisioned by this request (Hugging Face pull: ${record.value.sourceModelId}).`
              : parsed.data.endpointUrl
                ? "Registered an already-existing endpoint — no new deployment was provisioned by this request."
                : "No real deployment attempted for this runtime target — endpoint recorded is a default/guessed URL.",
            ...(runtimeNote ? [runtimeNote] : [])
          ]
        });
      } catch (err) {
        request.log.warn({ err }, "Could not sync deployed model to admin registry");
      }

      // A model deployed through Model Factory must be immediately usable
      // by every allowed user, exactly like one edited directly via
      // PUT /api/admin/models/:id already is — that route calls both of
      // these; this one never did, which is a real gap, not a
      // hypothetical: OPA's model_catalog policy document (governs which
      // roles/classifications may even query this model at all) and the
      // standalone inference-gateway's own routable-model list (governs
      // whether a query for it gets forwarded anywhere) are both separate
      // services with their own caches, neither updated by upsertModel
      // above. Without this, a model deployed here could pass this app's
      // own eligibility check yet still be denied by OPA or 404 at the
      // gateway with "not in the approved Federis AI model catalog" until
      // some unrelated catalog edit or a pod restart happened to sync it.
      const opaSync = await syncModelCatalogToOpa(app);
      const gatewaySync = await syncModelCatalogToInferenceGateway(app);
      // Read the actually-persisted, merged record back rather than
      // record.value.accessScope directly — this deploy step's own
      // upsertModel call above already merges it onto whatever the model
      // previously had when the request didn't state one.
      const deployedModel = (await app.platform.adminRegistry.getModelCatalog()).models.find(
        (entry) => entry.id === record.value.targetModelId
      );
      if (deployedModel) {
        await maybeGrantPublicModelAccess(app, deployedModel, tenantFor(request));
        if (deployedModel.endpointUrl) {
          await syncProviderForDeployedModel(app, {
            id: deployedModel.id,
            displayName: deployedModel.displayName,
            endpointUrl: deployedModel.endpointUrl,
            runtimeTarget: deployedModel.runtimeTarget,
            apiKey: deployedModel.apiKey,
            minClearance: deployedModel.minClearance,
            actorId: principal.userId
          });
        }
      }
      await startLocalVllm(localStart, request.log);

      // §36: the release manifest of this deploy, from its own facts. The
      // digest is the catalog record's when a build recorded one; a model
      // pulled from its source or served by a provider has none here, and
      // the manifest says so (NULL) rather than inventing one.
      let releaseManifest: Awaited<ReturnType<typeof governance.recordReleaseManifest>>;
      try {
        releaseManifest = deployedModel
          ? await governance.recordReleaseManifest(ledgerTenantFor(request), {
              model: deployedModel,
              artifactUri: deployedModel.artifactUri ?? endpointUrl,
              artifactDigest: deployedModel.artifactDigest ?? null,
              runtime: {
                runtimeTarget,
                endpointUrl,
                providerModelId: runtimeModelId,
                ...(parsed.data.gpuConfig || record.value.gpuConfig ? { gpuConfig: parsed.data.gpuConfig || record.value.gpuConfig } : {}),
                tensorParallelSize: parsed.data.tensorParallelSize,
                modelFactoryRequestId: id
              },
              createdBy: principal.userId
            })
          : { recorded: false, reason: "the catalog record was not written" };
      } catch (error) {
        request.log.error({ err: error, operationId: id }, "model_factory.release_manifest_not_recorded");
        releaseManifest = { recorded: false, reason: "the MRMF ledger refused it or could not be reached" };
      }
      const manifestWarnings = releaseManifest.recorded
        ? []
        : [`The release manifest was not recorded (${releaseManifest.reason}); record it in Ledger Records, Releases.`];
      // Neither sync result used to change anything the caller saw — both
      // could fail (gateway not ready yet right after a fresh deploy, wrong
      // reload URL, OPA unreachable) while this response still claimed an
      // unqualified success, leaving the model looking "deployed" in the
      // catalog while every real /v1/chat/completions call for it 404'd
      // with "not in the approved Federis AI model catalog." Both syncs
      // already run unconditionally above; this only changes whether a
      // failure is surfaced instead of silently swallowed.
      const syncWarnings = [
        opaSync.synced === false && opaSync.reason !== "not_configured"
          ? `OPA policy sync failed (${opaSync.reason}${opaSync.detail ? `: ${opaSync.detail}` : ""}) — requests for this model may be denied until it's retried.`
          : undefined,
        gatewaySync.synced === false && gatewaySync.reason !== "not_configured"
          ? `Inference gateway catalog sync failed (${gatewaySync.reason}${gatewaySync.detail ? `: ${gatewaySync.detail}` : ""}) — the gateway will keep rejecting this model as unregistered until it's retried.`
          : undefined
      ].filter((warning): warning is string => !!warning);

      await saveOperation(tenantId, completed);
      notificationBus.publish(tenantId);
      await startPostDeploymentAssessment(app, record.value.targetModelId, {
        tenantId,
        startedBy: principal.userId,
        roles: request.authPrincipal?.roles ?? [],
        requestId: request.id
      });
      appendBuildAudit(app, request, "action_executed", `Model factory request ${id} deployed to ${runtimeTarget} by DevOps ${principal.userId}.`, {
        operationId: id,
        targetModelId: record.value.targetModelId,
        sourceModelId: record.value.sourceModelId,
        runtimeTarget,
        deployedBy: principal.userId,
        endpointUrl,
        opaSync,
        gatewaySync,
        ...(syncWarnings.length > 0 ? { syncWarnings } : {}),
        ...(gpuCapabilityWarning ? { gpuCapabilityWarning } : {}),
        releaseManifest
      });

      return reply.send({
        productName: "Federis AI",
        operation: completed,
        message: syncWarnings.length > 0
          ? `Model ${record.value.targetModelId} deployed to ${runtimeTarget} runtime, but ${syncWarnings.length} catalog sync step${syncWarnings.length > 1 ? "s" : ""} failed — see warnings.`
          : `Model ${record.value.targetModelId} deployed to ${runtimeTarget} runtime successfully.`,
        endpointUrl,
        opaSync,
        gatewaySync,
        ...(gpuCapabilityWarning ? { gpuCapabilityWarning } : {}),
        releaseManifest,
        ...(syncWarnings.length + manifestWarnings.length > 0 ? { warnings: [...syncWarnings, ...manifestWarnings] } : {})
      });
    }
  );

  app.post(
    "/api/admin/model-build-requests/pull-and-deploy",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleDeploy)
    },
    async (request, reply) => {
      const parsed = PullAndDeploySchema.safeParse(request.body);
      if (!parsed.success) return reply.status(400).send({ productName: "Federis AI", error: parsed.error.issues[0]?.message ?? "Invalid pull & deploy request." });

      const principal = principalFor(request);
      const tenantId = tenantFor(request);
      const timestamp = now();
      const runtimeTarget = parsed.data.runtimeTarget;

      // A real Hugging Face pull + cluster readiness wait (see
      // model-deployment-provider.ts's waitForServedPodReady, up to 10
      // minutes) is far longer than any HTTP request/gateway timeout
      // should reasonably be stretched to cover — confirmed live: this
      // used to block the whole request and both nginx's default ~60s
      // timeout AND a raised 660s one still cut it off mid-deploy for
      // anything but the smallest models. This now queues a DEPLOYING
      // operation and returns immediately; the real work continues below
      // in a detached background task and reports its outcome (success or
      // the real captured error, not a generic one) through the same
      // saveOperation + notificationBus.publish + SSE stream this file
      // already uses for the maker-checker deploy flow and post-deploy
      // auto-validation — ConfigPages.tsx's ceiling effect on
      // devopsBuildRequests picks up the transition live, the same
      // "stay and watch, or continue working" pattern as auto-validation.
      const operation: ModelBuildOperation = {
        id: randomUUID(),
        operationType: "DOWNLOAD",
        status: "DEPLOYING",
        // DevOps direct pull-and-deploy bypasses the 1st-line intake modal
        // entirely, so there's no requester-declared metadata to carry
        // forward — flagged explicitly rather than silently defaulted, so
        // any MRMF reviewer can see this model still needs its
        // business-metadata/risk-tier backfilled via the standard request
        // flow before it should be treated as governed.
        businessMetadata: {
          businessUnit: "Unassigned — DevOps direct pull, backfill required",
          modelOwnerLead: "Unassigned",
          operationalIntendedUse: "Not captured — direct pull bypassed 1st-line intake.",
          targetCustomerImpact: "NONE",
          financialMaterialityLevel: "MEDIUM",
          autonomyLevel: "MEDIUM"
        },
        preliminaryRiskTier: "MEDIUM",
        sourceModelId: parsed.data.sourceModelId,
        targetModelId: parsed.data.targetModelId,
        requestedVersion: parsed.data.requestedVersion,
        licenseId: parsed.data.licenseId,
        pullSource: parsed.data.pullSource,
        runtimeTarget,
        gpuConfig: parsed.data.gpuConfig,
        config: {
          tensorParallelSize: parsed.data.tensorParallelSize,
          contextLength: parsed.data.contextLength,
          quantization: parsed.data.quantization,
          replicas: parsed.data.replicas,
          task: parsed.data.task,
          inputModalities: parsed.data.inputModalities
        },
        requestedBy: principal.userId,
        requestedByName: displayNameOf(principal) ?? principal.userId,
        // No approver: DevOps pulls and serves the model, but only a Platform
        // Admin's approve-candidate makes it usable (maker-checker).
        createdAt: timestamp,
        updatedAt: timestamp,
        startedAt: timestamp
      };

      await saveOperation(tenantId, operation);
      notificationBus.publish(tenantId);
      appendBuildAudit(app, request, "action_execution_started", `DevOps pull & deploy of ${parsed.data.targetModelId} queued.`, {
        operationId: operation.id,
        targetModelId: parsed.data.targetModelId,
        sourceModelId: parsed.data.sourceModelId,
        runtimeTarget
      });

      // Detached on purpose — not awaited by this handler. Continues
      // running after the 202 response below is sent; request/reply stay
      // valid to read (principal, request.id, request.log) since Fastify
      // doesn't tear the request object down once a response is flushed.
      void (async () => {
        let endpointUrl: string;
        let discovered: { inputModalities: Array<"text" | "image">; task: "generate" | "embed" } | undefined;
        let discoveredLicense: string | undefined;
        let realDeploySucceeded: boolean;
        let gpuCapabilityWarning: string | undefined;
        let runtimeNote: string | undefined;
        let localStart: { deployment: string; contextLength: number; gpuMemoryGiB?: number } | undefined;
        const deployTarget = deployTargetFor(runtimeTarget, parsed.data.endpointUrl, parsed.data.gpuConfig);
        try {
          ({ endpointUrl, realDeploySucceeded, capabilityWarning: gpuCapabilityWarning, discovered, discoveredLicense, runtimeNote, localStart } = await resolveDeploymentEndpoint(deployTarget.provider, {
          vllmImageResolver,
            ollamaUrl: app.config.FEDERIS_OLLAMA_URL,
            modelId: parsed.data.targetModelId,
            adminRegistryForVisibility: app.platform.adminRegistry,
          egressPolicyEngine: app.egressPolicyEngine,
          integrationFetcher: app.platform.integrationFetcher,
            sourceModelId: parsed.data.sourceModelId,
            runtimeTarget,
            explicitEndpointUrl: parsed.data.endpointUrl,
            gpuConfig: parsed.data.gpuConfig,
            tensorParallelSize: parsed.data.tensorParallelSize,
            contextLength: parsed.data.contextLength,
            quantization: parsed.data.quantization,
            task: parsed.data.task,
            inputModalities: parsed.data.inputModalities,
            tritonBackend: parsed.data.tritonBackend,
            tritonProvider: deployTarget.tritonProvider,
            ...(app.gpuScheduler ? { gpuScheduler: app.gpuScheduler } : {}),
            ...(localVllm ? { localVllm } : {}),
            logger: request.log
          }));
          ({ endpointUrl, runtimeNote } = deployTarget.recorded({ endpointUrl, realDeploySucceeded, ...(runtimeNote ? { runtimeNote } : {}) }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failed: ModelBuildOperation = { ...operation, status: "FAILED", errorMessage: message, completedAt: now(), updatedAt: now() };
          await saveOperation(tenantId, failed);
          notificationBus.publish(tenantId);
          appendBuildAudit(app, request, "action_failed", `DevOps pull & deploy of ${parsed.data.targetModelId} failed.`, {
            operationId: operation.id,
            targetModelId: parsed.data.targetModelId,
            sourceModelId: parsed.data.sourceModelId,
            runtimeTarget,
            reason: message
          });
          return;
        }

        const completedAt = now();
        const completed: ModelBuildOperation = {
          ...operation,
          status: "SUCCEEDED",
          deployedBy: principal.userId,
          deployedAt: completedAt,
          deploymentEndpoint: endpointUrl,
          updatedAt: completedAt,
          completedAt
        };
        // Saved as SUCCEEDED only once the model is in the catalog and pushed
        // to OPA and the gateway (below), so "succeeded" means usable.
        const pulledDeveloper = vendorDeveloperOf(parsed.data.sourceModelId);

        try {
          await app.platform.adminRegistry.upsertModel({
            id: parsed.data.targetModelId,
            displayName: `${parsed.data.targetModelId} (${parsed.data.requestedVersion})`,
            // Served, but not usable: chat and query need APPROVED/ACTIVE,
            // which a Platform Admin gives through approve-candidate once the
            // MRMF gates are met. DevOps never approves its own pull.
            status: "CANDIDATE",
            runtimeTarget: runtimeTarget as ApprovedModelRuntimeTarget,
            // Declared by the operator; replaced by the model card's own
            // license when readable (reconcileRuntimeEngineProviders).
            license: discoveredLicense ?? parsed.data.licenseId,
            task: perceptionServingFor(parsed.data.tritonBackend)?.task ?? discovered?.task ?? parsed.data.task,
            inputModalities: perceptionServingFor(parsed.data.tritonBackend)?.inputModalities ?? discovered?.inputModalities ?? parsed.data.inputModalities,
            ...(parsed.data.tritonBackend ? { tritonBackend: parsed.data.tritonBackend } : {}),
            ...(perceptionServingFor(parsed.data.tritonBackend) ? { outputModalities: perceptionServingFor(parsed.data.tritonBackend)!.outputModalities } : {}),
            ...(parsed.data.tritonBackend === "pytorch_diffusion" ? { outputModalities: ["text", "image", "video"] as const } : {}),
            providerModelId: parsed.data.sourceModelId,
            ...(endpointUrl ? { endpointUrl } : {}),
            ...(parsed.data.apiKey ? { apiKey: parsed.data.apiKey } : {}),
            tensorParallelSize: parsed.data.tensorParallelSize,
            pipelineParallelSize: 1,
            minClearance: parsed.data.minClearance as Classification,
            accessScope: parsed.data.accessScope,
            approvedBy: "PENDING_APPROVAL",
            requestedBy: principal.userId,
            requestedAt: timestamp,
            deployedBy: principal.userId,
            deployedAt: completedAt,
            // Kill switch bound from the start (no approval step here to
            // opt in through); approve-candidate moves it to ACTIVE.
            // A pulled model is its publisher's: THIRD_PARTY, with the
            // publisher named in its source as developer of record.
            mrmf: ModelMrmfMetadataSchema.parse({
              lifecycleState: "VALIDATION_PENDING",
              killSwitchEnabled: true,
              origin: originOfRequest({ operationType: "DOWNLOAD" }),
              ...(pulledDeveloper ? { modelDeveloper: pulledDeveloper, developerId: pulledDeveloper } : {})
            }),
            notes: [
              `DevOps pull & deploy by ${principal.userId} on ${completedAt} — awaiting Platform Admin approval before use.`,
              `Source: ${parsed.data.sourceModelId} via ${parsed.data.pullSource}`,
              `Runtime Engine: ${runtimeTarget}`,
              `Task: ${parsed.data.task}`,
              ...(isEndpointRuntime(runtimeTarget) || runtimeTarget === "bedrock" ? [] : [`GPU Configuration: ${parsed.data.gpuConfig}`]),
              runtimeTarget === "bedrock"
                ? `Amazon Bedrock model ${parsed.data.sourceModelId}, called with the inference gateway's Bedrock credentials.`
                : realDeploySucceeded
                ? runtimeTarget === "ollama"
                ? `Served by Ollama at ${endpointUrl} (model ${parsed.data.sourceModelId}, pulled into Ollama if it wasn't there).`
                : localStart
                  ? `Deployed to this machine's vLLM runtime by this request (Hugging Face pull: ${parsed.data.sourceModelId}).`
                  : `Real Kubernetes Deployment provisioned by this request (Hugging Face pull: ${parsed.data.sourceModelId}).`
                : parsed.data.endpointUrl
                  ? "Registered an already-existing endpoint — no new deployment was provisioned by this request."
                  : "No real deployment attempted for this runtime target — endpoint recorded is a default/guessed URL.",
              ...(runtimeNote ? [runtimeNote] : []),
              ...(gpuCapabilityWarning ? [`GPU CAPABILITY WARNING: ${gpuCapabilityWarning}`] : [])
            ]
          });
        } catch (err) {
          request.log.warn({ err }, "Could not sync model to admin registry");
        }

        // The policy engine and gateway learn of the candidate now, so the
        // approval later only flips its status; public access is granted at
        // approval (approve-candidate), not here.
        const opaSync = await syncModelCatalogToOpa(app);
        const gatewaySync = await syncModelCatalogToInferenceGateway(app);
        const pullDeployedModel = (await app.platform.adminRegistry.getModelCatalog()).models.find(
          (entry) => entry.id === parsed.data.targetModelId
        );
        if (pullDeployedModel?.endpointUrl) {
          await syncProviderForDeployedModel(app, {
            id: pullDeployedModel.id,
            displayName: pullDeployedModel.displayName,
            endpointUrl: pullDeployedModel.endpointUrl,
            runtimeTarget: pullDeployedModel.runtimeTarget,
            apiKey: pullDeployedModel.apiKey,
            minClearance: pullDeployedModel.minClearance,
            actorId: principal.userId
          });
        }
        await startLocalVllm(localStart, request.log);
        const syncWarnings = [
          opaSync.synced === false && opaSync.reason !== "not_configured"
            ? `OPA policy sync failed (${opaSync.reason}${opaSync.detail ? `: ${opaSync.detail}` : ""}).`
            : undefined,
          gatewaySync.synced === false && gatewaySync.reason !== "not_configured"
            ? `Inference gateway catalog sync failed (${gatewaySync.reason}${gatewaySync.detail ? `: ${gatewaySync.detail}` : ""}).`
            : undefined
        ].filter((warning): warning is string => !!warning);

        // This background task's HTTP response (202) was already sent before
        // any of this ran, so there is no request/response path left to
        // surface a sync failure through — unlike the synchronous /deploy
        // handler above. The catalog record's own `notes` (already rendered
        // wherever this model's details are shown, e.g. Model Risk Register)
        // is the one place a DevOps/compliance reviewer will actually see
        // this after the fact, instead of it only ever reaching a log line.
        if (syncWarnings.length > 0) {
          try {
            const currentCatalog = await app.platform.adminRegistry.getModelCatalog();
            const currentRecord = currentCatalog.models.find((entry) => entry.id === parsed.data.targetModelId);
            if (currentRecord) {
              await app.platform.adminRegistry.upsertModel({
                ...currentRecord,
                notes: [
                  ...currentRecord.notes,
                  `WARNING (${now()}): this model was deployed but is not yet usable — ${syncWarnings.join(" ")} Retry via a catalog edit/save or POST the sync manually; requests for this model will 404/be denied until it succeeds.`
                ]
              });
            }
          } catch (err) {
            request.log.warn({ err }, "Could not record catalog sync warning on the model record");
          }
        }

        await saveOperation(tenantId, completed);
        notificationBus.publish(tenantId);

        appendBuildAudit(app, request, "action_executed", `Model ${parsed.data.sourceModelId} pulled and deployed as ${parsed.data.targetModelId} by DevOps; awaiting Platform Admin approval.`, {
          operationId: operation.id,
          targetModelId: parsed.data.targetModelId,
          sourceModelId: parsed.data.sourceModelId,
          pullSource: parsed.data.pullSource,
          opaSync,
          ...(syncWarnings.length > 0 ? { syncWarnings } : {}),
          ...(gpuCapabilityWarning ? { gpuCapabilityWarning } : {}),
          runtimeTarget,
          deployedBy: principal.userId,
          endpointUrl,
          gatewaySync
        });
      })().catch((err: unknown) => {
        request.log.error({ err }, "Unexpected error in background pull-and-deploy");
      });

      return reply.status(202).send({
        productName: "Federis AI",
        operation,
        message:
          isEndpointRuntime(runtimeTarget) || runtimeTarget === "bedrock"
            ? `Model ${parsed.data.targetModelId} is being registered on ${runtimeTarget}${parsed.data.endpointUrl ? " once its endpoint answers" : ""}. It stays a candidate until a Platform Admin approves it.`
            : `Model ${parsed.data.targetModelId} queued for pull & deploy from ${parsed.data.pullSource} to ${runtimeTarget}. This can take several minutes while ${runtimeTarget === "ollama" ? "Ollama pulls the model" : "the model is pulled from Hugging Face"} — you can watch it here or continue working. It stays a candidate until a Platform Admin approves it.`
      });
    }
  );

  app.post(
    "/api/admin/model-build-requests/:id/cancel",
    {
      preValidation: [app.authenticate],
      // Coarse gate only — cancel is the one action a maker also needs on
      // their own request (to withdraw it), not just checkers, so the real
      // authorization decision happens below once the record (and its
      // requestedBy) is loaded, same reasoning as the maker-checker checks
      // on approve/reject above.
      preHandler: requireRole(app, ...roleRead)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      const principal = principalFor(request);
      const isRequester = record.value.requestedBy === principal.userId;
      if (!isRequester && !hasAnyRole(principal, roleApproval)) {
        return reply.status(403).send({
          productName: "Federis AI",
          error: "Only the requester or a Platform/Policy Admin checker can cancel this request."
        });
      }
      if (["SUCCEEDED", "CANCELLED", "REJECTED"].includes(record.value.status)) return reply.status(409).send({ productName: "Federis AI", error: `Request cannot be cancelled from ${record.value.status}.` });
      const operation: ModelBuildOperation = { ...record.value, status: "CANCELLED", updatedAt: now(), completedAt: now() };
      await saveOperation(tenantId, operation);
      notificationBus.publish(tenantId);
      appendBuildAudit(app, request, "action_policy_evaluated", `Model factory request ${id} cancelled.`, { operationId: id, status: operation.status });
      return reply.send({ productName: "Federis AI", operation });
    }
  );

  // Manual dismiss/purge from the Governed Model Requests Queue — the
  // queue otherwise keeps every request forever, so a long-running tenant
  // ends up with a scroll of stale SUCCEEDED/REJECTED/CANCELLED/FAILED
  // entries with no way to tidy them up (same problem, and same fix
  // shape, as ingestion jobs' own manual-dismiss DELETE in admin.ts).
  // Deliberately restricted to terminal statuses only — PENDING_APPROVAL/
  // QUEUED/RUNNING are still live work with real governance state riding
  // on them (a pending approval, a queued deployment) and must go through
  // reject/cancel first, never be silently deleted out from under someone
  // still acting on them.
  const TERMINAL_STATUSES: ReadonlyArray<ModelBuildOperation["status"]> = ["SUCCEEDED", "REJECTED", "CANCELLED", "FAILED"];
  app.delete(
    "/api/admin/model-build-requests/:id",
    {
      preValidation: [app.authenticate],
      preHandler: requireRole(app, ...roleApproval, ...roleDeploy)
    },
    async (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? "");
      const tenantId = tenantFor(request);
      const record = await getOperation(tenantId, id);
      if (!record) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      if (!TERMINAL_STATUSES.includes(record.value.status)) {
        return reply.status(409).send({
          productName: "Federis AI",
          error: `Only completed requests (${TERMINAL_STATUSES.join("/")}) can be deleted; current status is ${record.value.status}. Reject or cancel it first.`
        });
      }
      const deleted = await deleteOperationRecord(tenantId, id);
      if (!deleted) return reply.status(404).send({ productName: "Federis AI", error: "Model factory request not found." });
      notificationBus.publish(tenantId);
      appendBuildAudit(app, request, "action_policy_evaluated", `Model factory request ${id} deleted from the queue.`, { operationId: id, previousStatus: record.value.status });
      // A JSON body (not a bare 204) to match this client's existing
      // getJson()-based DELETE convention (see fetchIngestionJobs' own
      // manual-dismiss DELETE) rather than needing a second, raw-fetch
      // client helper just for this one endpoint.
      return reply.status(200).send({ productName: "Federis AI", deleted: true, operationId: id });
    }
  );
};

export default modelBuildRoutes;
