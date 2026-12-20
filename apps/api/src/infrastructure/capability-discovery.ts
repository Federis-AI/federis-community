import type { Pool } from "pg";
import { z } from "zod/v3";

import { blockedInternalTarget } from "./internal-target-guard.js";
import { hfFileName, hfRepoId, hfRevision } from "./safe-input.js";

import {
  buildTritonInferRequestBody,
  resolveTritonInferUrl,
  rendersFromReferenceImages,
  runtimeSupportsModality,
  type ModalityServingTarget
} from "@federis/contracts";

// ── Real Hugging Face capability discovery ──────────────────────────────
//
// Replaces the old "HF repo id regex -> capability" mechanism with a
// layered set of real evidence sources, strongest first:
//
//   1. Hub API pipeline_tag (hf_metadata) — HF's own curated,
//      architecture-agnostic classification (GET /api/models/{repo}).
//      Doesn't require this codebase to know the specific architecture.
//   2. config.json / processor config structural facts (hf_config /
//      hf_processor) — a real vision_config block, a real image processor.
//   3. ARCHITECTURE_RULES (architecture_registry) — this codebase's own
//      hardcoded architecture-class -> capability table, used ONLY as a
//      fallback when the Hub gave no pipeline_tag and no structural block
//      is present. Deliberately the weakest automated source: it's a
//      manually-maintained lookup that only covers architectures someone
//      remembered to add a row for, unlike (1) and (2) which need no
//      per-architecture maintenance at all.
//
// The regex-based repo-name heuristic still exists (detectModalitiesFrom
// SourceModelId, unchanged) but is weaker still — explicitly LOW-confidence
// evidence, never the primary signal, and never labeled VERIFIED — a
// naming-convention guess is not verification.
//
// Provider coverage beyond vLLM (Bedrock, Azure OpenAI/Foundry, Anthropic
// Messages API — pre-existing hosted endpoints this platform only
// registers) is implemented below, each against a real, documented API —
// never a fake adapter guessing at a shape. Triton and Ray Serve, like
// vLLM, serve Hugging Face weights in this platform, so they reuse the
// same HF discovery above rather than needing their own provider-specific
// logic (Triton additionally layers its own live KServe v2 model-config
// endpoint as a second, weaker signal — see the Provider adapters section
// below). A generic OpenAI/Anthropic-shaped runtime probe covers Ray Serve
// and anything else with no metadata API at all as a strongest-tier,
// opt-in fallback. Still deliberately out of scope: scheduled
// re-discovery/drift (nothing here re-checks on a timer).

export type CapabilityEvidenceSource =
  | "runtime_probe"
  | "hf_config"
  | "hf_processor"
  | "provider_metadata"
  | "hf_metadata"
  | "architecture_registry"
  | "heuristic"
  | "admin_declared";
export type CapabilityConfidence = "HIGH" | "MEDIUM" | "LOW";
export type CapabilityStatus = "SUPPORTED" | "UNSUPPORTED" | "UNKNOWN";

export type ModalityKey = "text" | "image" | "audio" | "video";
export type TaskKey = "generate" | "embed" | "rerank" | "classify";

// "image_input", "video_output", "task_generate", etc.
export type CapabilityKey = `${ModalityKey}_input` | `${ModalityKey}_output` | `task_${TaskKey}`;

// Every evidence item is tagged with the capability it speaks to at the
// point it's produced — no reverse-parsing of human-readable reason text
// to figure out what a piece of evidence is "about."
export type CapabilityEvidenceItem = {
  capability: CapabilityKey;
  source: CapabilityEvidenceSource;
  confidence: CapabilityConfidence;
  status: CapabilityStatus;
  reason: string;
  /** Raw file/field this evidence came from, for audit — e.g. "config.json#architectures". Omitted for heuristic/admin evidence. */
  origin?: string;
};

export type CapabilityResult = {
  capability: CapabilityKey;
  status: CapabilityStatus;
  confidence: CapabilityConfidence | "UNKNOWN";
  /** Every contributing item, strongest first — nothing is discarded, even when it lost precedence. */
  evidence: CapabilityEvidenceItem[];
};

export type CapabilityProfile = {
  tasks: Record<TaskKey, CapabilityStatus>;
  inputModalities: Record<ModalityKey, CapabilityStatus>;
  outputModalities: Record<ModalityKey, CapabilityStatus>;
  /** Flattened evidence across every capability this run produced. */
  evidence: CapabilityEvidenceItem[];
  /** Which HF files were actually reachable — for observability/debugging a discovery run. */
  inspectedFiles: string[];
  /** Set when the repository could not be reached at all (network/egress/404/etc.) — the profile still returns a safe all-UNKNOWN shape rather than throwing. */
  discoveryError?: string;
};

// ── Precedence ────────────────────────────────────────────────────────────
// runtime_probe (an actual live request against the deployed endpoint,
// strongest possible evidence) > hf_config/hf_processor (structural facts
// read directly out of the repo's own files — a real `vision_config` block,
// a real image processor) > provider_metadata (the provider's own declared
// capability — Bedrock's GetFoundationModel, Azure's Models List,
// Anthropic's documented model family, Triton's model config) > hf_metadata
// (the Hugging Face Hub's own curated `pipeline_tag`/`tags` classification
// — GET /api/models/{repo}, publisher/HF-curated, architecture-agnostic) >
// architecture_registry (this codebase's own hardcoded architecture-class
// -> capability table, ARCHITECTURE_RULES below — deliberately the weakest
// automated source, since it's a manually-maintained fallback that only
// covers architectures someone remembered to add a row for; HF's own
// pipeline_tag is real curated data and should win whenever it's available)
// > heuristic. admin_declared is a human declaration, not automated
// discovery — recorded as its own evidence for audit, but excluded from
// this precedence chain by default (resolveCapability's `includeDeclared`
// param) so a discovered result can never silently be overridden by, or
// silently override, what an admin typed; the two are shown side by side,
// never merged into one "winner."
const SOURCE_RANK: Record<CapabilityEvidenceSource, number> = {
  runtime_probe: 0,
  hf_config: 1,
  hf_processor: 1,
  provider_metadata: 2,
  hf_metadata: 3,
  architecture_registry: 4,
  heuristic: 5,
  admin_declared: 6
};

export const resolveCapability = (
  capability: CapabilityKey,
  items: CapabilityEvidenceItem[],
  options: { includeDeclared?: boolean } = {}
): CapabilityResult => {
  const considered = options.includeDeclared === false ? items.filter((i) => i.source !== "admin_declared") : items;
  if (considered.length === 0) {
    return { capability, status: "UNKNOWN", confidence: "UNKNOWN", evidence: [] };
  }
  const sorted = [...considered].sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]);
  const winner = sorted[0]!;
  return { capability, status: winner.status, confidence: winner.confidence, evidence: sorted };
};

// ── Regex heuristic (kept as a LOW-confidence fallback only) ────────────
//
// Not exhaustive, and deliberately conservative: a false negative just
// means no low-confidence hint is offered; a false positive would nudge an
// admin toward flags a text-only model doesn't need. This is a naming
// guess, never a verification — resolveCapability always ranks a
// "heuristic" item last.
const IMAGE_VLM_PATTERN = /(?:^|[-_/])(?:vl|vlm|vision|llava|paligemma|idefics|pixtral|molmo|fuyu)(?:[-_]|$)/i;
const VIDEO_VLM_PATTERN = /(?:^|[-_/])(?:video[-_]?llava|video-?llm)(?:[-_]|$)/i;

export const detectModalitiesFromSourceModelId = (
  sourceModelId: string
): Array<{ modality: "image" | "video"; confidence: "LOW"; source: "heuristic"; detail: string }> => {
  const results: Array<{ modality: "image" | "video"; confidence: "LOW"; source: "heuristic"; detail: string }> = [];
  if (IMAGE_VLM_PATTERN.test(sourceModelId)) {
    results.push({
      modality: "image",
      confidence: "LOW",
      source: "heuristic",
      detail: `Repo id "${sourceModelId}" matches a known vision-language model naming convention (unverified — no HF config evidence).`
    });
  }
  if (VIDEO_VLM_PATTERN.test(sourceModelId)) {
    results.push({
      modality: "video",
      confidence: "LOW",
      source: "heuristic",
      detail: `Repo id "${sourceModelId}" matches a known video-language model naming convention (unverified — no HF config evidence).`
    });
  }
  return results;
};

const heuristicEvidence = (sourceModelId: string): CapabilityEvidenceItem[] =>
  detectModalitiesFromSourceModelId(sourceModelId).map((d) => ({
    capability: `${d.modality}_input` as CapabilityKey,
    source: "heuristic" as const,
    confidence: "LOW" as const,
    status: "SUPPORTED" as const,
    reason: d.detail
  }));

// ── Architecture rule registry ───────────────────────────────────────────
//
// Explicit table instead of scattered if/else — add a row to extend
// coverage. Not exhaustive; an architecture missing here just falls
// through to processor/metadata evidence or UNKNOWN, never a wrong guess.
//
// Why hardcoded at all, rather than derived: HF's config.json only exposes
// an architecture *class name string* (a Python class in the transformers
// library's source) — there is no published, queryable API that maps that
// name to capabilities. Something has to know the mapping ahead of time.
// This is deliberately the weakest, most-fallback evidence source this
// module produces (sourced as "architecture_registry", ranked below the
// Hub's own curated pipeline_tag — see fetchHuggingFaceHubMetadata and the
// SOURCE_RANK precedence comment above) precisely because it's a
// hand-maintained lookup with real coverage gaps for any architecture
// released after this file was last updated, unlike pipeline_tag or the
// structural config.json/processor checks, which need no per-architecture
// maintenance at all.
type ArchitectureRule = {
  inputModalities: ModalityKey[];
  outputModalities: ModalityKey[];
  tasks: TaskKey[];
};

export const ARCHITECTURE_RULES: Record<string, ArchitectureRule> = {
  // Vision-language, text-generation output
  Qwen2VLForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  Qwen2_5_VLForConditionalGeneration: { inputModalities: ["text", "image", "video"], outputModalities: ["text"], tasks: ["generate"] },
  LlavaForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  LlavaNextForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  LlavaNextVideoForConditionalGeneration: { inputModalities: ["text", "image", "video"], outputModalities: ["text"], tasks: ["generate"] },
  PaliGemmaForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  Idefics2ForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  Idefics3ForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  PixtralForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  FuyuForCausalLM: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  MllamaForConditionalGeneration: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  MolmoForCausalLM: { inputModalities: ["text", "image"], outputModalities: ["text"], tasks: ["generate"] },
  // Text-only causal LMs
  Qwen2ForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  Qwen2_5ForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  LlamaForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  MistralForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  GemmaForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  Gemma2ForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  Phi3ForCausalLM: { inputModalities: ["text"], outputModalities: ["text"], tasks: ["generate"] },
  // Text-embedding / encoder architectures
  BertModel: { inputModalities: ["text"], outputModalities: [], tasks: ["embed"] },
  XLMRobertaModel: { inputModalities: ["text"], outputModalities: [], tasks: ["embed"] },
  NomicBertModel: { inputModalities: ["text"], outputModalities: [], tasks: ["embed"] },
  GteModel: { inputModalities: ["text"], outputModalities: [], tasks: ["embed"] }
};

// ── HF Hub fetch ──────────────────────────────────────────────────────────
//
// Raw-content endpoint (https://huggingface.co/{repo}/raw/{revision}/{file})
// — no client library, matches this codebase's existing pattern (a plain
// injected `fetch`, e.g. HuggingFaceModelRevisionResolver in
// ai-studio-validators.ts, ExternalOpenAiCompatibleInferenceAdapter in
// inference-provider.ts). Checked against the same egress policy that
// resolver already respects, so an air-gapped/sovereign deployment (whose
// SOVEREIGN_DENY_RULES already blocks huggingface.co — egress-policy.ts)
// never attempts the call at all rather than failing only because the
// network happens to be unreachable.
export type HfDiscoveryOptions = {
  fetcher?: typeof fetch;
  hfToken?: string;
  timeoutMs?: number;
  revision?: string;
  egressPolicyEngine?: { check(url: string): { allowed: boolean; reason: string } };
};

/** A repo's JSON file (config.json, …), or undefined when it can't be read. */
export const fetchHuggingFaceJsonFile = async (
  sourceModelId: string,
  filename: string,
  options: HfDiscoveryOptions
): Promise<{ json: Record<string, unknown>; origin: string } | undefined> => {
  const repo = hfRepoId(sourceModelId);
  const revision = hfRevision(options.revision ?? "main");
  const file = hfFileName(filename);
  if (!repo || !revision || !file) return undefined;
  const url = `https://huggingface.co/${repo}/raw/${revision}/${file}`;
  if (options.egressPolicyEngine) {
    const egressCheck = options.egressPolicyEngine.check(url);
    if (!egressCheck.allowed) return undefined; // sovereign profile — never attempted, not a failure to report loudly
  }
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, {
      headers: options.hfToken ? { Authorization: `Bearer ${options.hfToken}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
    });
    if (!response.ok) return undefined; // 404 (file doesn't exist for this repo), gated/private without a token, rate-limited, etc. — all equally "no evidence from this file"
    const text = await response.text();
    const json = JSON.parse(text) as Record<string, unknown>;
    if (typeof json !== "object" || json === null) return undefined;
    return { json, origin: `${filename}@${revision}` };
  } catch {
    // Network error, timeout, malformed JSON — every failure mode here
    // degrades to "no evidence," never throws. Capability discovery must
    // never be able to break a deploy.
    return undefined;
  }
};

// ── config.json analysis ─────────────────────────────────────────────────

const asStringArray = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const ALL_MODALITIES: ModalityKey[] = ["text", "image", "audio", "video"];
const ALL_TASKS: TaskKey[] = ["generate", "embed", "rerank", "classify"];

const analyzeConfigJson = (config: Record<string, unknown>, origin: string): CapabilityEvidenceItem[] => {
  const evidence: CapabilityEvidenceItem[] = [];
  const architectures = asStringArray(config.architectures);
  const modelType = typeof config.model_type === "string" ? config.model_type : undefined;

  let rule: ArchitectureRule | undefined;
  let matchedOn: string | undefined;
  for (const architecture of architectures) {
    if (ARCHITECTURE_RULES[architecture]) {
      rule = ARCHITECTURE_RULES[architecture];
      matchedOn = `architectures=${architecture}`;
      break;
    }
  }

  // Deliberately sourced as "architecture_registry", not "hf_config": this
  // is our own hardcoded ARCHITECTURE_RULES lookup on the architecture
  // class name, not a structural fact read directly out of the file — see
  // the precedence comment above SOURCE_RANK for why it's ranked as a
  // fallback beneath the Hub's own curated pipeline_tag (hf_metadata).
  if (rule && matchedOn) {
    for (const modality of ALL_MODALITIES) {
      const supported = rule.inputModalities.includes(modality);
      evidence.push({
        capability: `${modality}_input`,
        source: "architecture_registry",
        confidence: "HIGH",
        status: supported ? "SUPPORTED" : "UNSUPPORTED",
        reason: `${matchedOn} is a known architecture; ${supported ? "supports" : "does not support"} ${modality} input.`,
        origin: `${origin}#architectures`
      });
    }
    // ArchitectureRule.outputModalities was previously declared on every
    // rule but never read here — dead data (see assembleCapabilityProfile's
    // doc comment for the matching output-modality bug this was paired
    // with). Wired up the same way inputModalities/tasks already are, just
    // above/below.
    for (const modality of ALL_MODALITIES) {
      const supported = rule.outputModalities.includes(modality);
      evidence.push({
        capability: `${modality}_output`,
        source: "architecture_registry",
        confidence: "HIGH",
        status: supported ? "SUPPORTED" : "UNSUPPORTED",
        reason: `${matchedOn} is a known architecture; ${supported ? "supports" : "does not support"} ${modality} output.`,
        origin: `${origin}#architectures`
      });
    }
    for (const task of ALL_TASKS) {
      const supported = rule.tasks.includes(task);
      evidence.push({
        capability: `task_${task}`,
        source: "architecture_registry",
        confidence: "HIGH",
        status: supported ? "SUPPORTED" : "UNSUPPORTED",
        reason: `${matchedOn} is a known architecture; ${supported ? "supports" : "does not support"} ${task}.`,
        origin: `${origin}#architectures`
      });
    }
  } else if (architectures.length > 0 || modelType) {
    // Architecture/model_type present but not in our registry — real
    // evidence the repo has a real config, just not one we can map yet, so
    // every modality/task stays MEDIUM/UNKNOWN rather than a wrong guess.
    const unmappedReason = `Architecture "${architectures[0] ?? modelType}" is not in this platform's rule registry — cannot infer modalities/tasks from config.json alone.`;
    for (const modality of ALL_MODALITIES) {
      evidence.push({ capability: `${modality}_input`, source: "architecture_registry", confidence: "MEDIUM", status: "UNKNOWN", reason: unmappedReason, origin: `${origin}#architectures` });
    }
    for (const task of ALL_TASKS) {
      evidence.push({ capability: `task_${task}`, source: "architecture_registry", confidence: "MEDIUM", status: "UNKNOWN", reason: unmappedReason, origin: `${origin}#architectures` });
    }
  }

  // Modality-specific config blocks are direct, strong evidence regardless
  // of whether the architecture name was recognized above — many VLM repos
  // carry a `vision_config` block even under an architecture name this
  // registry doesn't yet know.
  const modalityBlocks: Array<{ key: string; modality: ModalityKey }> = [
    { key: "vision_config", modality: "image" },
    { key: "audio_config", modality: "audio" },
    { key: "video_config", modality: "video" }
  ];
  for (const { key, modality } of modalityBlocks) {
    if (config[key] && typeof config[key] === "object") {
      evidence.push({
        capability: `${modality}_input`,
        source: "hf_config",
        confidence: "HIGH",
        status: "SUPPORTED",
        reason: `config.json has a "${key}" block — this model has a real ${modality} encoder.`,
        origin: `${origin}#${key}`
      });
    }
  }

  return evidence;
};

// ── processor/preprocessor config analysis ───────────────────────────────

const analyzeProcessorJson = (config: Record<string, unknown>, origin: string): CapabilityEvidenceItem[] => {
  const evidence: CapabilityEvidenceItem[] = [];
  const processorClass = typeof config.processor_class === "string" ? config.processor_class : undefined;
  const imageProcessorType = typeof config.image_processor_type === "string" ? config.image_processor_type : undefined;
  const featureExtractorType = typeof config.feature_extractor_type === "string" ? config.feature_extractor_type : undefined;
  const videoProcessorType = typeof config.video_processor_type === "string" ? config.video_processor_type : undefined;

  if (imageProcessorType || /image/i.test(processorClass ?? "")) {
    evidence.push({
      capability: "image_input",
      source: "hf_processor",
      confidence: "HIGH",
      status: "SUPPORTED",
      reason: `Image processor detected (${imageProcessorType ?? processorClass}).`,
      origin: `${origin}#image_processor_type`
    });
  }
  if (videoProcessorType || /video/i.test(processorClass ?? "")) {
    evidence.push({
      capability: "video_input",
      source: "hf_processor",
      confidence: "HIGH",
      status: "SUPPORTED",
      reason: `Video processor detected (${videoProcessorType ?? processorClass}).`,
      origin: `${origin}#video_processor_type`
    });
  }
  if (featureExtractorType && /audio|wav2vec|whisper|speech/i.test(featureExtractorType)) {
    evidence.push({
      capability: "audio_input",
      source: "hf_processor",
      confidence: "HIGH",
      status: "SUPPORTED",
      reason: `Audio feature extractor detected (${featureExtractorType}).`,
      origin: `${origin}#feature_extractor_type`
    });
  }
  return evidence;
};

// Presence of a real tokenizer_config.json is weak-but-real confirmation
// this is a legitimate text-processing model — MEDIUM, since it says
// nothing about image/video/audio either way, only that text input works.
const analyzeTokenizerJson = (origin: string): CapabilityEvidenceItem[] => [
  {
    capability: "text_input",
    source: "hf_metadata",
    confidence: "MEDIUM",
    status: "SUPPORTED",
    reason: "tokenizer_config.json present — confirms text input processing.",
    origin
  }
];

// ── Hub metadata (pipeline_tag) ──────────────────────────────────────────
//
// GET /api/models/{repo} — the same Hub metadata endpoint this codebase
// already calls elsewhere (HuggingFaceModelRevisionResolver in
// ai-studio-validators.ts, for the repo's current commit sha). `pipeline_tag`
// is HF's own curated, architecture-agnostic classification of what the
// model does (set by the publisher or inferred by the Hub itself from the
// model card) — real data, not something this codebase maintains, unlike
// ARCHITECTURE_RULES below. Ranked above architecture_registry for exactly
// that reason: it doesn't need someone here to have anticipated this
// specific architecture class.
const PIPELINE_TAG_TASKS: Partial<Record<string, TaskKey>> = {
  "text-generation": "generate",
  "text2text-generation": "generate",
  "conversational": "generate",
  // Text out from image / video / audio in: a vision- or audio-language
  // model that writes its answer (Qwen3.5, Gemma 3, LLaVA...). Without
  // these a vision model's task stayed unresolved — its input modality
  // was read from the same tag, but not that it generates text.
  "image-text-to-text": "generate",
  "visual-question-answering": "generate",
  "image-to-text": "generate",
  "video-text-to-text": "generate",
  "audio-text-to-text": "generate",
  "feature-extraction": "embed",
  "sentence-similarity": "embed",
  "text-classification": "classify",
  "zero-shot-classification": "classify",
  "text-ranking": "rerank"
};
const PIPELINE_TAG_INPUT_MODALITIES: Partial<Record<string, ModalityKey>> = {
  "image-text-to-text": "image",
  // Image in, image/video out: the model renders from a reference image.
  "image-to-image": "image",
  "image-to-video": "image",
  "visual-question-answering": "image",
  "image-to-text": "image",
  "video-text-to-text": "video",
  "video-classification": "video",
  "automatic-speech-recognition": "audio",
  "audio-text-to-text": "audio",
  "audio-classification": "audio"
};
const PIPELINE_TAG_OUTPUT_MODALITIES: Partial<Record<string, ModalityKey>> = {
  "text-to-image": "image",
  "image-to-image": "image",
  "text-to-video": "video",
  "text-to-speech": "audio",
  "text-to-audio": "audio"
};

const fetchHuggingFaceHubMetadata = async (
  sourceModelId: string,
  options: HfDiscoveryOptions
): Promise<{ evidence: CapabilityEvidenceItem[]; origin: string } | undefined> => {
  const repo = hfRepoId(sourceModelId);
  if (!repo) return undefined;
  const url = `https://huggingface.co/api/models/${repo}`;
  if (options.egressPolicyEngine) {
    const check = options.egressPolicyEngine.check(url);
    if (!check.allowed) return undefined;
  }
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, {
      headers: options.hfToken ? { Authorization: `Bearer ${options.hfToken}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { pipeline_tag?: unknown };
    const pipelineTag = typeof body.pipeline_tag === "string" ? body.pipeline_tag : undefined;
    if (!pipelineTag) return undefined;

    const origin = "hub_api:models#pipeline_tag";
    const evidence: CapabilityEvidenceItem[] = [];
    const task = PIPELINE_TAG_TASKS[pipelineTag];
    if (task) {
      evidence.push({
        capability: `task_${task}`,
        source: "hf_metadata",
        confidence: "HIGH",
        status: "SUPPORTED",
        reason: `Hugging Face Hub reports pipeline_tag="${pipelineTag}" for this repo.`,
        origin
      });
    }
    const inputModality = PIPELINE_TAG_INPUT_MODALITIES[pipelineTag];
    if (inputModality) {
      evidence.push({
        capability: `${inputModality}_input`,
        source: "hf_metadata",
        confidence: "HIGH",
        status: "SUPPORTED",
        reason: `Hugging Face Hub reports pipeline_tag="${pipelineTag}" for this repo.`,
        origin
      });
    }
    const outputModality = PIPELINE_TAG_OUTPUT_MODALITIES[pipelineTag];
    if (outputModality) {
      evidence.push({
        capability: `${outputModality}_output`,
        source: "hf_metadata",
        confidence: "HIGH",
        status: "SUPPORTED",
        reason: `Hugging Face Hub reports pipeline_tag="${pipelineTag}" for this repo.`,
        origin
      });
    }
    return evidence.length > 0 ? { evidence, origin } : undefined;
  } catch {
    return undefined;
  }
};

// ── Orchestration ─────────────────────────────────────────────────────────

export type HuggingFaceDiscoveryResult = {
  evidence: CapabilityEvidenceItem[];
  inspectedFiles: string[];
  error?: string;
};

export const discoverHuggingFaceCapabilityEvidence = async (
  sourceModelId: string,
  options: HfDiscoveryOptions = {}
): Promise<HuggingFaceDiscoveryResult> => {
  const evidence: CapabilityEvidenceItem[] = [];
  const inspectedFiles: string[] = [];

  if (options.egressPolicyEngine) {
    const check = options.egressPolicyEngine.check(`https://huggingface.co/${sourceModelId}`);
    if (!check.allowed) {
      return { evidence: [], inspectedFiles: [], error: `blocked by egress policy: ${check.reason}` };
    }
  }

  const hubMetadata = await fetchHuggingFaceHubMetadata(sourceModelId, options);
  if (hubMetadata) {
    inspectedFiles.push(hubMetadata.origin);
    evidence.push(...hubMetadata.evidence);
  }

  const config = await fetchHuggingFaceJsonFile(sourceModelId, "config.json", options);
  if (config) {
    inspectedFiles.push(config.origin);
    evidence.push(...analyzeConfigJson(config.json, "config.json"));
  }

  for (const filename of ["processor_config.json", "preprocessor_config.json"] as const) {
    const processorConfig = await fetchHuggingFaceJsonFile(sourceModelId, filename, options);
    if (processorConfig) {
      inspectedFiles.push(processorConfig.origin);
      evidence.push(...analyzeProcessorJson(processorConfig.json, filename));
    }
  }

  const tokenizerConfig = await fetchHuggingFaceJsonFile(sourceModelId, "tokenizer_config.json", options);
  if (tokenizerConfig) {
    inspectedFiles.push(tokenizerConfig.origin);
    evidence.push(...analyzeTokenizerJson("tokenizer_config.json"));
  }

  // generation_config.json is inspected (per spec) but currently carries no
  // modality/task signal this analyzer maps to (it's sampling params —
  // temperature, max_new_tokens) — fetched for inspectedFiles/observability
  // completeness, not because it changes any capability evidence today.
  const generationConfig = await fetchHuggingFaceJsonFile(sourceModelId, "generation_config.json", options);
  if (generationConfig) inspectedFiles.push(generationConfig.origin);

  if (inspectedFiles.length === 0) {
    return {
      evidence: [],
      inspectedFiles: [],
      error: "No Hugging Face config files were reachable (repository not found, private without credentials, network error, or unreachable)."
    };
  }

  return { evidence, inspectedFiles };
};

export type BuildCapabilityProfileOptions = HfDiscoveryOptions & {
  declaredInputModalities?: ModalityKey[];
};

// Structured, secret-free observability for a discovery run — no tokens,
// no request headers, just the modelId/revision/result shape asked for.
// One line per non-UNKNOWN input modality/task, so a real vision deploy's
// logs read as "image_input=SUPPORTED confidence=HIGH sources=hf_config"
// instead of only ever surfacing through the one-line deploy-response
// warning.
export const logCapabilityDiscoveryResult = (sourceModelId: string, profile: CapabilityProfile, revision?: string): void => {
  const lines: string[] = [];
  for (const modality of ALL_MODALITIES) {
    const status = profile.inputModalities[modality];
    if (status === "UNKNOWN") continue;
    const result = resolveCapability(`${modality}_input`, profile.evidence.filter((e) => e.capability === `${modality}_input`), {
      includeDeclared: false
    });
    const sources = [...new Set(result.evidence.map((e) => e.source))].join(",");
    lines.push(`${modality}_input=${status} confidence=${result.confidence} sources=${sources || "none"}`);
  }
  console.log(
    `capability discovery completed model=${sourceModelId} revision=${revision ?? "main"} provider=huggingface ${lines.join(" ")}${
      profile.discoveryError ? ` discoveryError="${profile.discoveryError}"` : ""
    }`
  );
};

// Shared by every discovery path (HF and provider-adapter alike): merges a
// flat evidence list into the normalized CapabilityProfile shape, applying
// precedence per capability.
//
// Output modalities: real evidence DOES exist for this today —
// fetchHuggingFaceHubMetadata (below) produces `${modality}_output` items
// for pipeline_tag values like "text-to-image"/"text-to-video" (Triton's
// pytorch_diffusion backend deploys exactly these repos). Previously this
// function discarded that evidence entirely and hardcoded
// text=SUPPORTED/everything-else=UNKNOWN unconditionally — a real bug
// (found while wiring the Triton backend/capability compatibility gate in
// model-builds.ts, which needs an honest image/video-output signal to
// avoid deploying a diffusion model behind a text-generation backend or
// vice versa). Fixed to actually resolve output evidence when it exists,
// while preserving the exact previous default (text SUPPORTED, rest
// UNKNOWN) for the common case where no output evidence of any kind was
// collected — zero behavior change for every model this ran against before
// pipeline_tag output evidence existed.
const assembleCapabilityProfile = (
  evidence: CapabilityEvidenceItem[],
  inspectedFiles: string[],
  discoveryError?: string
): CapabilityProfile => {
  const byCapability = (capability: CapabilityKey) => evidence.filter((e) => e.capability === capability);
  const inputModalities = {} as Record<ModalityKey, CapabilityStatus>;
  const outputModalities = {} as Record<ModalityKey, CapabilityStatus>;
  const tasks = {} as Record<TaskKey, CapabilityStatus>;

  const anyOutputEvidence = ALL_MODALITIES.some((modality) => byCapability(`${modality}_output`).length > 0);
  for (const modality of ALL_MODALITIES) {
    inputModalities[modality] = resolveCapability(`${modality}_input`, byCapability(`${modality}_input`), { includeDeclared: false }).status;
    const resolvedOutput = resolveCapability(`${modality}_output`, byCapability(`${modality}_output`), { includeDeclared: false });
    if (resolvedOutput.evidence.length > 0) {
      outputModalities[modality] = resolvedOutput.status;
    } else if (modality === "text" && !anyOutputEvidence) {
      outputModalities[modality] = "SUPPORTED";
    } else {
      outputModalities[modality] = "UNKNOWN";
    }
  }
  for (const task of ALL_TASKS) {
    tasks[task] = resolveCapability(`task_${task}`, byCapability(`task_${task}`)).status;
  }

  return { tasks, inputModalities, outputModalities, evidence, inspectedFiles, ...(discoveryError ? { discoveryError } : {}) };
};

const declaredEvidenceFor = (declaredInputModalities: ModalityKey[] | undefined): CapabilityEvidenceItem[] =>
  (declaredInputModalities ?? [])
    .filter((m) => m !== "text")
    .map((modality) => ({
      capability: `${modality}_input` as CapabilityKey,
      source: "admin_declared" as const,
      confidence: "MEDIUM" as const,
      status: "SUPPORTED" as const,
      reason: `Administrator declared ${modality} input support at deploy time.`
    }));

export const buildCapabilityProfile = async (
  sourceModelId: string,
  options: BuildCapabilityProfileOptions = {}
): Promise<CapabilityProfile> => {
  const hf = await discoverHuggingFaceCapabilityEvidence(sourceModelId, options);
  const allEvidence = [...hf.evidence, ...declaredEvidenceFor(options.declaredInputModalities), ...heuristicEvidence(sourceModelId)];
  return assembleCapabilityProfile(allEvidence, hf.inspectedFiles, hf.error);
};

// ── Provider adapters (Bedrock, Azure OpenAI/Foundry, Anthropic, Triton, Ray Serve) ──
//
// Each adapter reads a real, documented API — never a fake/guessed shape:
//   - Bedrock: GetFoundationModel (bedrock control-plane API, SigV4-signed
//     with this codebase's existing signRequest — see aws-sigv4.ts, reused
//     from BedrockConverseInferenceAdapter in inference-provider.ts) returns
//     modelDetails.inputModalities/outputModalities directly.
//   - Azure OpenAI/Foundry: the Models List API
//     (GET {endpoint}/openai/models?api-version=...) returns each
//     deployment's `capabilities` object (chat_completion/embeddings/etc.)
//     — real data, but Azure's schema has no image/video field, so this
//     only ever produces task evidence, never a modality claim it can't
//     back up.
//   - Anthropic: the Messages API has no capability-discovery endpoint at
//     all — this is a small, explicit, documented model-family table
//     (Claude 3+ supports image input), the same "explicit registry, not
//     scattered guessing" principle as ARCHITECTURE_RULES, just for a
//     vendor with no live config to fetch. Confidence MEDIUM: it's real
//     vendor documentation, not a live per-instance check.
//   - Triton / Ray Serve: unlike Bedrock/Azure/Anthropic (pre-existing
//     hosted endpoints this platform only registers), Triton and Ray Serve
//     in this platform serve Hugging Face weights, exactly like vLLM — the
//     catalog's providerModelId IS the real HF repo id for these targets
//     (see model-builds.ts's weights-based deploy paths). So the primary
//     signal is the same real HF config.json/processor/Hub-pipeline_tag
//     discovery vLLM gets (discoverHuggingFaceCapabilityEvidence), not a
//     provider-specific adapter. Triton additionally layers its own live
//     KServe v2 model-config endpoint (GET {url}/v2/models/{model}/config —
//     real input/output tensor definitions) as a second, independent,
//     weaker (structural, provider_metadata/MEDIUM) signal when the server
//     is already reachable; HF evidence still outranks it when both exist.
//     Ray Serve has no equivalent live introspection endpoint in this
//     platform, so HF discovery plus the opt-in runtime probe below are its
//     only two signals.
//
// Runtime probing (below) is the one mechanism that works for every
// provider uniformly, including any OpenAI/Anthropic-shaped endpoint with
// no metadata API at all.

export type ProviderDiscoveryOptions = {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  egressPolicyEngine?: { check(url: string): { allowed: boolean; reason: string } };
};

const withEgressCheck = (url: string, options: ProviderDiscoveryOptions): string | undefined => {
  if (!options.egressPolicyEngine) return undefined;
  const check = options.egressPolicyEngine.check(url);
  return check.allowed ? undefined : check.reason;
};

// Real, dynamic reachability check for an already-configured external
// endpoint (external_openai/external_anthropic/bedrock) — deliberately a
// separate, minimal request rather than reusing one of the capability-
// specific discovery calls below and trying to infer reachability from
// their error strings: `fetch()` only ever throws on a genuine network-
// level failure (DNS, connection refused, TLS, timeout) — a non-2xx HTTP
// response is NOT a thrown exception, so "we got any response at all,
// regardless of status" is the real, non-hardcoded reachability signal.
// Used to hard-block a deploy against a genuinely unreachable endpoint
// (confirmed live incident: endpoints were previously registered with zero
// reachability check at all) without needing to special-case any specific
// provider's response shape.
export const checkEndpointReachable = async (
  endpointUrl: string,
  options: ProviderDiscoveryOptions = {}
): Promise<{ reachable: boolean; error?: string }> => {
  const egressDenied = withEgressCheck(endpointUrl, options);
  if (egressDenied) return { reachable: false, error: `blocked by egress policy: ${egressDenied}` };
  const internalTarget = await blockedInternalTarget(endpointUrl);
  if (internalTarget) return { reachable: false, error: internalTarget };
  const fetcher = options.fetcher ?? fetch;
  try {
    await fetcher(endpointUrl, {
      method: "GET",
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
    });
    // Any completed response — including a 404/405/401 — proves something
    // is actually listening and speaking HTTP at this address; the exact
    // status is irrelevant to reachability (it's real evidence for the
    // capability-specific discovery calls elsewhere to interpret, not this
    // check's job).
    return { reachable: true };
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) };
  }
};

// ── Bedrock ────────────────────────────────────────────────────────────
export const discoverBedrockCapabilityEvidence = async (
  providerModelId: string,
  credentials: { region: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  options: ProviderDiscoveryOptions = {}
): Promise<{ evidence: CapabilityEvidenceItem[]; error?: string }> => {
  // Lazily imported to avoid a hard module-load-time dependency between
  // capability-discovery.ts and aws-sigv4.ts for code paths that never
  // touch Bedrock.
  const { signRequest } = await import("@federis/aws-sigv4");
  const url = `https://bedrock.${credentials.region}.amazonaws.com/foundation-models/${encodeURIComponent(providerModelId)}`;
  const egressDenied = withEgressCheck(url, options);
  if (egressDenied) return { evidence: [], error: `blocked by egress policy: ${egressDenied}` };
  if (!credentials.accessKeyId || !credentials.secretAccessKey) {
    return { evidence: [], error: "AWS credentials not configured for Bedrock capability discovery." };
  }
  const fetcher = options.fetcher ?? fetch;
  try {
    const signed = signRequest({
      method: "GET",
      url,
      headers: {},
      body: "",
      credentials: { ...credentials, service: "bedrock" }
    });
    const response = await fetcher(signed.url, {
      method: signed.method,
      headers: signed.headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
    });
    if (!response.ok) return { evidence: [], error: `Bedrock GetFoundationModel returned HTTP ${response.status}.` };
    const body = (await response.json()) as { modelDetails?: { inputModalities?: unknown; outputModalities?: unknown } };
    const inputModalities = asStringArray(body.modelDetails?.inputModalities).map((m) => m.toLowerCase());
    const outputModalitiesRaw = asStringArray(body.modelDetails?.outputModalities).map((m) => m.toLowerCase());
    if (inputModalities.length === 0) return { evidence: [], error: "Bedrock response had no modelDetails.inputModalities." };
    const evidence: CapabilityEvidenceItem[] = [];
    for (const modality of ALL_MODALITIES) {
      evidence.push({
        capability: `${modality}_input`,
        source: "provider_metadata",
        confidence: "HIGH",
        status: inputModalities.includes(modality) ? "SUPPORTED" : "UNSUPPORTED",
        reason: `Bedrock GetFoundationModel reports inputModalities=[${inputModalities.join(",")}] for ${providerModelId}.`,
        origin: "bedrock:GetFoundationModel#modelDetails.inputModalities"
      });
      if (outputModalitiesRaw.length > 0) {
        evidence.push({
          capability: `${modality}_output`,
          source: "provider_metadata",
          confidence: "HIGH",
          status: outputModalitiesRaw.includes(modality) ? "SUPPORTED" : "UNSUPPORTED",
          reason: `Bedrock GetFoundationModel reports outputModalities=[${outputModalitiesRaw.join(",")}] for ${providerModelId}.`,
          origin: "bedrock:GetFoundationModel#modelDetails.outputModalities"
        });
      }
    }
    return { evidence };
  } catch (error) {
    return { evidence: [], error: error instanceof Error ? error.message : String(error) };
  }
};

// ── Azure OpenAI / Azure AI Foundry (external_openai) ────────────────────
export const discoverAzureOpenAiCapabilityEvidence = async (
  endpointUrl: string,
  providerModelId: string,
  apiKey: string | undefined,
  options: ProviderDiscoveryOptions = {}
): Promise<{ evidence: CapabilityEvidenceItem[]; error?: string }> => {
  const base = endpointUrl.replace(/\/(openai\/)?(chat\/completions|deployments\/.*)?$/i, "").replace(/\/+$/, "");
  const url = `${base}/openai/models?api-version=2024-10-21`;
  const egressDenied = withEgressCheck(url, options);
  if (egressDenied) return { evidence: [], error: `blocked by egress policy: ${egressDenied}` };
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, {
      headers: apiKey ? { "api-key": apiKey } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
    });
    if (!response.ok) return { evidence: [], error: `Azure OpenAI Models List returned HTTP ${response.status}.` };
    const body = (await response.json()) as { data?: Array<{ id?: unknown; capabilities?: Record<string, unknown> }> };
    const entry = (body.data ?? []).find((m) => m.id === providerModelId);
    if (!entry?.capabilities) return { evidence: [], error: `No matching model/capabilities entry for "${providerModelId}" in Azure Models List response.` };
    const evidence: CapabilityEvidenceItem[] = [];
    const taskMap: Partial<Record<TaskKey, string>> = { generate: "chat_completion", embed: "embeddings" };
    for (const [task, field] of Object.entries(taskMap) as Array<[TaskKey, string]>) {
      if (typeof entry.capabilities[field] === "boolean") {
        evidence.push({
          capability: `task_${task}`,
          source: "provider_metadata",
          confidence: "HIGH",
          status: entry.capabilities[field] ? "SUPPORTED" : "UNSUPPORTED",
          reason: `Azure OpenAI Models List reports capabilities.${field}=${entry.capabilities[field]} for "${providerModelId}".`,
          origin: "azure_openai:models_list#capabilities"
        });
      }
    }
    // Azure's Models List schema has no image/video/audio modality field —
    // deliberately no modality evidence is produced here, so this adapter
    // never claims to know something it can't back up. Vision support for
    // an Azure-hosted GPT-4o/4-vision-class deployment is only established
    // by the runtime probe below.
    return { evidence };
  } catch (error) {
    return { evidence: [], error: error instanceof Error ? error.message : String(error) };
  }
};

// ── Anthropic (external_anthropic) ────────────────────────────────────────
//
// No capability-discovery endpoint exists on Anthropic's API — this is an
// explicit, documented model-family table, not a per-instance live check.
const ANTHROPIC_VISION_FAMILIES = [/claude-3/i, /claude-sonnet-4/i, /claude-opus-4/i, /claude-haiku-4/i, /claude-4/i];

export const discoverAnthropicCapabilityEvidence = (providerModelId: string): { evidence: CapabilityEvidenceItem[] } => {
  const supportsVision = ANTHROPIC_VISION_FAMILIES.some((pattern) => pattern.test(providerModelId));
  return {
    evidence: [
      {
        capability: "image_input",
        source: "provider_metadata",
        confidence: "MEDIUM",
        status: supportsVision ? "SUPPORTED" : "UNKNOWN",
        reason: supportsVision
          ? `"${providerModelId}" matches Anthropic's documented Claude 3+ model family, which supports image input via the Messages API (vendor documentation, not a live per-instance check).`
          : `"${providerModelId}" does not match a known Anthropic vision-capable model family in this platform's registry.`,
        origin: "anthropic:known_model_families"
      }
    ]
  };
};

// ── Triton (KServe v2 model config) ───────────────────────────────────────
export const discoverTritonCapabilityEvidence = async (
  baseUrl: string,
  modelName: string,
  options: ProviderDiscoveryOptions = {}
): Promise<{ evidence: CapabilityEvidenceItem[]; error?: string }> => {
  // A per-model deploy's endpointUrl already ends in /v2/models/<id>; a
  // shared server's is the bare base URL — same resolution as /infer.
  const url = resolveTritonInferUrl(baseUrl, modelName).replace(/\/infer$/u, "/config");
  const egressDenied = withEgressCheck(url, options);
  if (egressDenied) return { evidence: [], error: `blocked by egress policy: ${egressDenied}` };
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 8_000) });
    if (!response.ok) return { evidence: [], error: `Triton model-config endpoint returned HTTP ${response.status}.` };
    const body = (await response.json()) as {
      input?: Array<{ name?: unknown; data_type?: unknown; dims?: unknown; optional?: unknown }>;
    };
    const inputs = body.input ?? [];
    if (inputs.length === 0) return { evidence: [], error: "Triton model-config response had no input tensors." };
    const evidence: CapabilityEvidenceItem[] = [];
    // Required tensors only: an optional one is a parameter the serving
    // backend accepts for any model it hosts (the diffusion backend's
    // reference_image), not evidence that this model reads images.
    const hasImageTensor = inputs.some(
      (t) => t.optional !== true && typeof t.name === "string" && /image|pixel|visual/i.test(t.name)
    );
    evidence.push({
      capability: "image_input",
      source: "provider_metadata",
      confidence: "MEDIUM",
      status: hasImageTensor ? "SUPPORTED" : "UNKNOWN",
      reason: hasImageTensor
        ? `Triton model config for "${modelName}" has an input tensor named/typed like image data.`
        : `Triton model config for "${modelName}" has no input tensor suggesting image support — inconclusive, not a negative confirmation.`,
      origin: "triton:v2_model_config#input"
    });
    return { evidence };
  } catch (error) {
    return { evidence: [], error: error instanceof Error ? error.message : String(error) };
  }
};

// ── Generic runtime probe ──────────────────────────────────────────────
//
// The one mechanism that works uniformly across any live endpoint,
// including Ray Serve and anything else with no metadata API: send one
// real, minimal (1x1 pixel PNG) multimodal request and observe whether it
// succeeds. Strongest possible evidence (runtime_probe outranks every
// static/config source) because it's not inference about the model, it's
// the model actually being asked. Deliberately NOT run automatically on
// every deploy — it costs a real, possibly billed, live call to an
// external endpoint and adds latency to what would otherwise be an
// instant catalog write; callers opt in explicitly (see the
// probe-capabilities admin route).
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const probeRuntimeMultimodalSupport = async (
  endpointUrl: string,
  providerModelId: string,
  protocol: "openai" | "anthropic" | "triton",
  options: ProviderDiscoveryOptions & { apiKey?: string; anthropicVersion?: string } = {}
): Promise<{ evidence: CapabilityEvidenceItem[]; error?: string }> => {
  const egressDenied = withEgressCheck(endpointUrl, options);
  if (egressDenied) return { evidence: [], error: `blocked by egress policy: ${egressDenied}` };
  const fetcher = options.fetcher ?? fetch;
  const url =
    protocol === "triton"
      ? resolveTritonInferUrl(endpointUrl, providerModelId)
      : protocol === "openai"
        ? `${endpointUrl.replace(/\/+$/, "")}/chat/completions`
        : `${endpointUrl.replace(/\/+$/, "")}/messages`;
  const probeText = "Reply with the single word OK.";
  const imagePart = { type: "image_url" as const, image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` } };
  const body =
    protocol === "triton"
      ? // Triton's vllm backend takes image parts inside the messages tensor.
        buildTritonInferRequestBody({
          prompt: probeText,
          messages: [{ role: "user", content: [{ type: "text", text: probeText }, imagePart] }],
          maxTokens: 5
        })
      : protocol === "openai"
      ? {
          model: providerModelId,
          max_tokens: 5,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Reply with the single word OK." },
                { type: "image_url", image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` } }
              ]
            }
          ]
        }
      : {
          model: providerModelId,
          max_tokens: 5,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Reply with the single word OK." },
                { type: "image", source: { type: "base64", media_type: "image/png", data: ONE_PIXEL_PNG_BASE64 } }
              ]
            }
          ]
        };
  const headers: Record<string, string> =
    protocol !== "anthropic"
      ? { "content-type": "application/json", ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) }
      : {
          "content-type": "application/json",
          "anthropic-version": options.anthropicVersion ?? "2023-06-01",
          ...(options.apiKey ? { "x-api-key": options.apiKey } : {})
        };
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000)
    });
    if (response.ok) {
      return {
        evidence: [
          {
            capability: "image_input",
            source: "runtime_probe",
            confidence: "HIGH",
            status: "SUPPORTED",
            reason: `Live probe request with an image content part to ${url} succeeded (HTTP ${response.status}).`,
            origin: `runtime_probe:${protocol}`
          }
        ]
      };
    }
    // A 4xx that clearly names the content type as the problem is a real
    // negative confirmation, not just "the request failed for some
    // unrelated reason" (auth, rate limit, malformed body) — those stay
    // UNKNOWN rather than a wrong guess.
    const responseText = await response.text().catch(() => "");
    const rejectsMultimodal = response.status < 500 && /image|multimodal|content.?type|unsupported/i.test(responseText);
    if (rejectsMultimodal) {
      return {
        evidence: [
          {
            capability: "image_input",
            source: "runtime_probe",
            confidence: "HIGH",
            status: "UNSUPPORTED",
            reason: `Live probe request with an image content part to ${url} was rejected (HTTP ${response.status}): ${responseText.slice(0, 200)}`,
            origin: `runtime_probe:${protocol}`
          }
        ]
      };
    }
    return { evidence: [], error: `Probe request failed with HTTP ${response.status} for a reason unrelated to image support — inconclusive.` };
  } catch (error) {
    return { evidence: [], error: error instanceof Error ? error.message : String(error) };
  }
};

// ── Orchestration across every provider ───────────────────────────────────
export type ProviderContext = {
  runtimeTarget: "vllm" | "triton" | "ray_serve" | "external_openai" | "external_anthropic" | "bedrock" | "nvidia_nim" | "mock" | "ollama";
  providerModelId: string;
  endpointUrl?: string;
  apiKey?: string;
  awsCredentials?: { region: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  includeRuntimeProbe?: boolean;
};

export const buildProviderCapabilityProfile = async (
  context: ProviderContext,
  options: ProviderDiscoveryOptions = {}
): Promise<CapabilityProfile> => {
  let evidence: CapabilityEvidenceItem[] = [];
  let error: string | undefined;

  if (context.runtimeTarget === "bedrock" && context.awsCredentials) {
    const result = await discoverBedrockCapabilityEvidence(context.providerModelId, context.awsCredentials, options);
    evidence = result.evidence;
    error = result.error;
  } else if (context.runtimeTarget === "external_openai" && context.endpointUrl) {
    const result = await discoverAzureOpenAiCapabilityEvidence(context.endpointUrl, context.providerModelId, context.apiKey, options);
    evidence = result.evidence;
    error = result.error;
  } else if (context.runtimeTarget === "external_anthropic") {
    evidence = discoverAnthropicCapabilityEvidence(context.providerModelId).evidence;
  } else if (context.runtimeTarget === "triton" || context.runtimeTarget === "ray_serve") {
    // Triton and Ray Serve, in this platform, serve Hugging Face weights —
    // same as vLLM, not a pre-existing hosted endpoint the way Bedrock/
    // Azure/Anthropic are. providerModelId on a weights-based catalog
    // record IS the real HF repo id (see model-builds.ts's
    // `providerModelId: record.value.sourceModelId` at deploy time), so the
    // same real HF config/processor/Hub-metadata discovery vLLM gets
    // applies here too — this is real evidence, not a guess, and correctly
    // outranks Triton's own structural tensor-name inspection below when
    // both are available (hf_config/hf_metadata rank above provider_metadata
    // in SOURCE_RANK).
    const hf = await discoverHuggingFaceCapabilityEvidence(context.providerModelId, options);
    evidence = [...evidence, ...hf.evidence];
    if (hf.error) error = hf.error;

    // Triton's own live model-config endpoint is a second, independent
    // signal when the server is already reachable (e.g. capability
    // discovery re-run against an already-deployed Triton instance) —
    // merged in, not a replacement; a real vision_config block from HF
    // config.json still outranks this structural tensor-name guess.
    if (context.runtimeTarget === "triton" && context.endpointUrl) {
      const tritonResult = await discoverTritonCapabilityEvidence(context.endpointUrl, context.providerModelId, options);
      evidence = [...evidence, ...tritonResult.evidence];
      if (tritonResult.error && !error) error = tritonResult.error;
    }
  }

  if (context.includeRuntimeProbe && context.endpointUrl) {
    const protocol =
      context.runtimeTarget === "external_anthropic" ? "anthropic" : context.runtimeTarget === "triton" ? "triton" : "openai";
    const probe = await probeRuntimeMultimodalSupport(context.endpointUrl, context.providerModelId, protocol, {
      ...options,
      apiKey: context.apiKey
    });
    evidence = [...evidence, ...probe.evidence];
    if (probe.error && !error) error = probe.error;
  }

  return assembleCapabilityProfile(evidence, [], error);
};

// ── Backward-compatible / upgraded surface for existing callers ──────────
//
// model-builds.ts previously called a synchronous, regex-only
// detectCapabilityConflicts at deploy time. The deploy flow already does
// other async work (k8s capacity checks), so it now awaits the real
// discovery-based comparison below instead — this is the one behavioral
// change from "regex only" to "real discovery," and it stays purely
// informational per the spec: it returns a warning string plus the full
// profile, and never mutates the requested deploy configuration.
export const detectCapabilityConflictsViaDiscovery = async (
  sourceModelId: string,
  declaredInputModalities: ModalityKey[] | undefined,
  options: HfDiscoveryOptions = {}
): Promise<{ warning?: string; profile: CapabilityProfile }> => {
  const profile = await buildCapabilityProfile(sourceModelId, { ...options, declaredInputModalities });
  const undeclared = (["image", "video", "audio"] as ModalityKey[]).filter(
    (modality) => profile.inputModalities[modality] === "SUPPORTED" && !declaredInputModalities?.includes(modality)
  );
  if (undeclared.length === 0) return { profile };
  const details = undeclared
    .map((modality) => {
      const result = resolveCapability(`${modality}_input`, profile.evidence.filter((e) => e.capability === `${modality}_input`), {
        includeDeclared: false
      });
      const strongest = result.evidence[0];
      return `${modality} input appears supported (${result.confidence} confidence, ${strongest?.source ?? "unknown source"}: ${strongest?.reason ?? "no detail"}).`;
    })
    .join(" ");
  return {
    warning: `Possible undeclared capability: ${details} Consider enabling ${undeclared.join("/")} input for this model.`,
    profile
  };
};

// Pure, synchronous, zero-network variant — kept for callers that can't or
// shouldn't await (matches this file's pre-upgrade behavior exactly,
// heuristic-only). No longer used by the deploy path (see above), but kept
// exported since it's still a legitimate, instant, LOW-confidence sanity
// check with no network dependency.
export const detectCapabilityConflicts = (
  sourceModelId: string,
  declaredInputModalities: Array<"text" | "image" | "video" | "audio"> | undefined
): string | undefined => {
  const detected = detectModalitiesFromSourceModelId(sourceModelId);
  const undeclared = detected.filter((d) => !declaredInputModalities?.includes(d.modality));
  if (undeclared.length === 0) return undefined;
  return `Possible undeclared capability (LOW confidence, heuristic only): ${undeclared.map((d) => d.detail).join(" ")} Consider enabling ${undeclared.map((d) => d.modality).join("/")} input for this model.`;
};

// ── Persistence ────────────────────────────────────────────────────────────
//
// capability_evidence (migration 0109 — supersedes 0108's narrower
// DECLARED/VERIFIED shape now that real discovery exists) stores every
// CapabilityEvidenceItem this session produces, append-only, so a model's
// capability history stays auditable rather than only visible in the
// single deploy-response warning. Best-effort/non-blocking — a write
// failure here must never fail the deploy, same pattern as every other
// deploy-time side write this platform already has (model_lifecycle_events,
// the federis_model_versions bridge, the GPU deployment queue).

const CapabilityEvidenceRowSchema = z.object({
  status: z.enum(["SUPPORTED", "UNSUPPORTED", "UNKNOWN"]),
  confidence: z.enum(["HIGH", "MEDIUM", "LOW"]),
  source: z.enum(["runtime_probe", "hf_config", "hf_processor", "provider_metadata", "hf_metadata", "architecture_registry", "heuristic", "admin_declared"]),
  reason: z.string(),
  origin: z.string().nullable()
});

export const recordCapabilityEvidence = async (pool: Pool, modelId: string, profile: CapabilityProfile, revision?: string): Promise<void> => {
  try {
    for (const item of profile.evidence) {
      await pool.query(
        `insert into capability_evidence
           (model_id, capability, status, confidence, source, reason, origin, revision, detector_version)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [modelId, item.capability, item.status, item.confidence, item.source, item.reason, item.origin ?? null, revision ?? null, "2"]
      );
    }
  } catch (error) {
    console.warn(`Could not record capability evidence for model "${modelId}".`, error);
  }
};

export const resolveEffectiveCapability = async (pool: Pool, modelId: string, capability: CapabilityKey): Promise<CapabilityResult> => {
  const result = await pool.query<{ status: string; confidence: string; source: string; reason: string; origin: string | null }>(
    `select status, confidence, source, reason, origin
       from capability_evidence
      where model_id = $1 and capability = $2 and source != 'admin_declared'
      order by
        case source
          when 'runtime_probe' then 0
          when 'hf_config' then 1
          when 'hf_processor' then 1
          when 'provider_metadata' then 2
          when 'hf_metadata' then 3
          when 'architecture_registry' then 4
          else 5
        end,
        detected_at desc`,
    [modelId, capability]
  );
  if (result.rows.length === 0) return { capability, status: "UNKNOWN", confidence: "UNKNOWN", evidence: [] };
  const evidence = result.rows.map((row) => {
    const parsed = CapabilityEvidenceRowSchema.parse({ ...row });
    return { capability, ...parsed, origin: parsed.origin ?? undefined };
  });
  return { capability, status: evidence[0]!.status, confidence: evidence[0]!.confidence, evidence };
};

// ── Chat UI gating ─────────────────────────────────────────────────────
//
// The single source of truth for "should the chat UI show an image
// upload/generation option for this conversation's selected model" —
// combines the catalog's own declared inputModalities/outputModalities
// (ApprovedModelRecordSchema — set by an admin at deploy time, the same
// field model-deployment-provider.ts's real vLLM multimodal flags key off)
// with persisted, non-admin-declared discovery evidence (HF config/
// processor inspection, provider adapters, runtime probes), so a model an
// admin forgot to tag but discovery has since confirmed still lights up
// the chat feature. Either source being SUPPORTED is enough — this is a
// UI-visibility gate, not a deploy-time configuration mutation (that rule
// only ever applied to vLLM CLI flags, never to this).
export type ChatModalitySupport = {
  supported: boolean;
  source: "catalog_declared" | "discovery" | "mock_runtime" | "runtime_unsupported" | "none";
};

/**
 * Whether a model renders from a reference image (a chat image edit): its
 * runtime can (rendersFromReferenceImages) and the model declares image
 * input or discovery confirmed it (Hugging Face "image-to-image").
 */
export const resolveReferenceImageSupport = async (
  pool: Pool | undefined,
  model:
    | { id: string; runtimeTarget?: string; tritonBackend?: ModalityServingTarget["tritonBackend"]; inputModalities?: string[] }
    | undefined
): Promise<boolean> => {
  if (!model || !rendersFromReferenceImages(model)) return false;
  if (model.inputModalities?.includes("image")) return true;
  if (!pool) return false;
  try {
    return (await resolveEffectiveCapability(pool, model.id, "image_input")).status === "SUPPORTED";
  } catch {
    return false;
  }
};

export const resolveChatModalitySupport = async (
  pool: Pool | undefined,
  model:
    | { id: string; runtimeTarget?: string; tritonBackend?: ModalityServingTarget["tritonBackend"]; inputModalities?: string[]; outputModalities?: string[] }
    | undefined,
  modality: "image" | "video" | "audio",
  direction: "input" | "output"
): Promise<ChatModalitySupport> => {
  // The serving runtime is a hard ceiling: a vision model deployed on a
  // text-only backend still can't see images, whatever it's declared as.
  if (model && runtimeSupportsModality(model, modality, direction) === false) {
    return { supported: false, source: "runtime_unsupported" };
  }
  const declared = (direction === "input" ? model?.inputModalities : model?.outputModalities)?.includes(modality) ?? false;
  if (declared) return { supported: true, source: "catalog_declared" };
  // A "mock" runtimeTarget has no real backing deployment at all (demo/
  // local-demo fixtures, governance-only placeholders) — no capability
  // discovery could ever have run against it, and blocking it would just
  // enforce a rule no demo/test setup can satisfy. Real runtime targets
  // (vllm/bedrock/external_openai/external_anthropic/triton/ray_serve)
  // always go through the real capability gate below.
  if (model?.runtimeTarget === "mock") return { supported: true, source: "mock_runtime" };
  if (!pool || !model) return { supported: false, source: "none" };
  try {
    const result = await resolveEffectiveCapability(pool, model.id, `${modality}_${direction}` as CapabilityKey);
    if (result.status === "SUPPORTED") return { supported: true, source: "discovery" };
  } catch {
    // Discovery lookup failing must never break chat UI capability gating
    // — degrade to "not supported by declaration or confirmed discovery,"
    // same UNKNOWN-unless-proven default this module uses everywhere else.
  }
  return { supported: false, source: "none" };
};
