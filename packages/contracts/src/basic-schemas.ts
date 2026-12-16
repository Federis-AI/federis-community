import { z } from "zod/v3";

export const RegionSchema = z.enum(["IN", "US", "EU", "GLOBAL"]);
export type Region = z.infer<typeof RegionSchema>;

export const ClassificationSchema = z.enum([
  "PUBLIC",
  "CONFIDENTIAL",
  "SECRET",
  "TOP_SECRET"
]);
export type Classification = z.infer<typeof ClassificationSchema>;

// Which backend actually serves a given model id — shared by the governed
// model catalog (index.ts's ApprovedModelRecordSchema) and the Model
// Registry (model-registry.ts's RegisteredModelSchema). Kept in this leaf
// file (no imports of its own) rather than in index.ts so model-registry.ts
// can import it directly without a circular import through index.ts.
export const ApprovedModelRuntimeTargetSchema = z.enum([
  "mock",
  "vllm",
  "triton",
  // A model served by Ollama (an external engine, reached over its
  // OpenAI-compatible /v1 API like vLLM). Previously recorded as "vllm",
  // which is how it was routed but not what serves it.
  "ollama",
  "ray_serve",
  "external_openai",
  // A model reached through Anthropic's own Messages API — most concretely
  // an Azure AI Foundry "Models from Partners and Community" Claude
  // deployment, which is Anthropic's own model on Anthropic's own wire
  // format, not an OpenAI-compatible passthrough the way Azure's own gpt-*
  // deployments are. Genuinely different request/response shape and auth
  // header (x-api-key + anthropic-version, not Bearer/api-key) from
  // "external_openai" — see callAnthropic in the inference gateway.
  "external_anthropic",
  "nvidia_nim",
  "bedrock"
]);
export type ApprovedModelRuntimeTarget = z.infer<
  typeof ApprovedModelRuntimeTargetSchema
>;

/**
 * A self-hosted engine reached over its OpenAI-compatible API (vLLM,
 * Ollama): the gateway calls it the same way, whichever engine it is.
 */
/** Runtimes whose APIs take tools (OpenAI function calling): OpenAI-compatible engines and endpoints, Anthropic. */
export const runtimeSupportsToolCalling = (runtimeTarget: string | undefined): boolean =>
  ["vllm", "ollama", "external_openai", "external_anthropic", "nvidia_nim"].includes(runtimeTarget ?? "");

export const isOpenAiCompatibleEngine = (runtimeTarget: string | undefined): boolean =>
  runtimeTarget === "vllm" || runtimeTarget === "ollama";

// The Triton serving image's Python backends a model can be deployed on:
// text generation (vllm, pytorch),
// image/video generation (pytorch_diffusion), and perception models that
// serve the perception image (owlv2: open-vocabulary object detection;
// whisper: speech-to-text on CTranslate2).
export const TritonBackendSchema = z.enum(["vllm", "pytorch", "pytorch_diffusion", "owlv2", "whisper"]);
export type TritonBackend = z.infer<typeof TritonBackendSchema>;

/**
 * What a perception backend's models do and take — they serve their own
 * endpoint (/v1/detections, /v1/audio/transcriptions), never chat. Undefined
 * for the generation backends.
 */
export const perceptionServingFor = (
  backend: string | undefined
): { task: "detect" | "transcribe"; inputModalities: Array<"text" | "image" | "audio">; outputModalities: Array<"text"> } | undefined =>
  backend === "owlv2"
    ? { task: "detect", inputModalities: ["text", "image"], outputModalities: ["text"] }
    : backend === "whisper"
      ? { task: "transcribe", inputModalities: ["audio"], outputModalities: ["text"] }
      : undefined;

/** Backends whose models are perception models, not chat models; they run on the perception image. */
export const isPerceptionTritonBackend = (backend: string | undefined): boolean => perceptionServingFor(backend) !== undefined;

