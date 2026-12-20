/**
 * Real NVIDIA Triton Inference Server KServe v2 HTTP/REST protocol —
 * request building + endpoint resolution, shared by every place in this
 * platform that calls a deployed Triton model:
 *   - apps/inference-gateway/src/runtime.ts's `callTriton` (the real
 *     production path — gateway mode, `runtimeTarget: "triton"`)
 *   - apps/api/src/infrastructure/inference-provider.ts's
 *     `TritonInferenceAdapter` (the in-process fallback path)
 *
 * Why this exists: both call sites previously sent a flat, Federis-specific
 * JSON body (`{model_name, text_input, parameters: {temperature, max_tokens}}`)
 * directly to a model's base resource URL. That is NOT Triton's real wire
 * protocol. A real Triton server's HTTP inference endpoint is
 * `POST {base}/v2/models/{model_name}[/versions/{version}]/infer` with a
 * body shaped `{"inputs":[{"name","shape","datatype","data"}], "outputs":[...]}`
 * — confirmed against the Triton serving image's own Python backends
 * (config.pbtxt declares exactly these input tensor names/dtypes; each
 * backend's `execute()` reads them via `pb_utils.get_input_tensor_by_name`).
 * The two call sites' *response* parsing already tolerated this real shape
 * as a fallback (see each file's own `parseTextOutput`/
 * `findTritonOutputTensorValue` — deliberately NOT duplicated here, since
 * those already work correctly and weren't the actual gap); only *request
 * construction* and *endpoint resolution* needed a real implementation.
 *
 * Deliberately living in @federis/contracts (not a new package): the only
 * dependency both apps/inference-gateway and apps/api already share, so
 * this needs no new workspace dependency to be usable from both.
 */

// ── Request building ────────────────────────────────────────────────────

export type TritonInferTensorInput = {
  name: string;
  shape: number[];
  datatype: "BYTES" | "BOOL" | "FP32" | "INT32";
  data: Array<string | boolean | number>;
};

export type TritonInferRequestBody = {
  id?: string;
  inputs: TritonInferTensorInput[];
  outputs: Array<{ name: string }>;
};

export class TritonProtocolValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TritonProtocolValidationError";
  }
}

export type TritonChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** OpenAI-style content parts — only the vllm backend of a model deployed with
 * image input accepts image parts, and only as base64 `data:image/...` URIs. */
export type TritonChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type TritonMultimodalChatMessage = {
  role: "system" | "user" | "assistant";
  content: string | TritonChatContentPart[];
};

export type BuildTritonInferRequestOptions = {
  prompt: string;
  /**
   * The same prompt as chat turns. Sent as the JSON-encoded `messages`
   * tensor so a text backend can apply the model's own chat template — what
   * vLLM's OpenAI server does for the standalone vLLM path. `prompt` stays
   * the flattened form for models with no chat template.
   */
  messages?: Array<TritonChatMessage | TritonMultimodalChatMessage>;
  /**
   * JSON Schema the generation must follow — sent as the `json_schema`
   * tensor, which only the vllm backend declares (vLLM structured outputs).
   */
  jsonSchema?: Record<string, unknown>;
  /**
   * Falls back to this platform's previous hardcoded default (0.1) when
   * omitted — every existing caller (callTriton/TritonInferenceAdapter)
   * omitted this before this module existed, so this preserves their exact
   * prior behavior; a future caller that does supply a per-request value
   * now has it actually honored end-to-end (see
   * the serving image's vllm_backend/model.py and
   * pytorch_text_backend/model.py, which read this same optional tensor).
   */
  temperature?: number;
  /** Falls back to this platform's previous hardcoded default (512) when omitted — see temperature's doc comment for why. */
  maxTokens?: number;
  loraName?: string;
  /**
   * Real per-token streaming request flag. When true, downstream backends
   * and gateways handle progressive token streaming.
   */
  stream?: boolean;
  requestId?: string;
  /**
   * Custom input tensor name (defaults to "text_input", but models expecting
   * "prompt", "text", or "query" can configure this explicitly).
   */
  inputTensorName?: string;
  /**
   * Custom output tensor names to request (defaults to ["text_output"]).
   */
  outputTensorNames?: string[];
  /**
   * Send only the primary input — for models whose config declares nothing
   * else (the perception backends: owlv2, whisper). Triton rejects inputs a
   * model doesn't declare, including the generation defaults below.
   */
  textInputOnly?: boolean;
};

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Builds a real Triton v2 `/infer` request body. Validates
 * temperature/maxTokens when supplied (never silently clamps or drops an
 * invalid value — this platform's `AskUserQuestion`/error-reporting
 * philosophy elsewhere is "tell the operator exactly what's wrong," not
 * "guess a safe substitute"). Supports custom input/output tensor contracts.
 */
export const buildTritonInferRequestBody = (options: BuildTritonInferRequestOptions): TritonInferRequestBody => {
  if (!options.prompt.trim()) {
    throw new TritonProtocolValidationError("prompt must be a non-empty string.");
  }
  if (options.temperature !== undefined) {
    if (!isFiniteNumber(options.temperature) || options.temperature < 0) {
      throw new TritonProtocolValidationError(
        `temperature must be a finite number >= 0 (got ${JSON.stringify(options.temperature)}).`
      );
    }
  }
  if (options.maxTokens !== undefined) {
    if (!isFiniteNumber(options.maxTokens) || !Number.isInteger(options.maxTokens) || options.maxTokens <= 0) {
      throw new TritonProtocolValidationError(
        `maxTokens must be a positive integer (got ${JSON.stringify(options.maxTokens)}).`
      );
    }
  }
  if (options.messages !== undefined && options.messages.length === 0) {
    throw new TritonProtocolValidationError("messages, when supplied, must contain at least one message.");
  }
  if (options.loraName !== undefined && !options.loraName.trim()) {
    throw new TritonProtocolValidationError("loraName, when supplied, must be a non-empty string.");
  }

  const primaryInputName = options.inputTensorName ?? "text_input";
  const inputs: TritonInferTensorInput[] = [{ name: primaryInputName, shape: [1], datatype: "BYTES", data: [options.prompt] }];
  if (options.messages) {
    inputs.push({ name: "messages", shape: [1], datatype: "BYTES", data: [JSON.stringify(options.messages)] });
  }
  if (options.jsonSchema) {
    inputs.push({ name: "json_schema", shape: [1], datatype: "BYTES", data: [JSON.stringify(options.jsonSchema)] });
  }
  if (options.stream !== undefined) {
    inputs.push({ name: "stream", shape: [1], datatype: "BOOL", data: [options.stream] });
  }
  // Preserve this platform's previous hardcoded defaults exactly when the
  // caller doesn't supply a value — see BuildTritonInferRequestOptions's
  // doc comments.
  if (!options.textInputOnly) {
    inputs.push({ name: "temperature", shape: [1], datatype: "FP32", data: [options.temperature ?? 0.1] });
    inputs.push({ name: "max_tokens", shape: [1], datatype: "INT32", data: [options.maxTokens ?? 512] });
  }
  if (options.loraName) {
    inputs.push({ name: "lora_name", shape: [1], datatype: "BYTES", data: [options.loraName] });
  }

  const outputNames = options.outputTensorNames && options.outputTensorNames.length > 0
    ? options.outputTensorNames
    : ["text_output"];

  return {
    ...(options.requestId ? { id: options.requestId } : {}),
    inputs,
    outputs: outputNames.map((name) => ({ name }))
  };
};

/**
 * The `/infer` body for Triton's pytorch_diffusion backend: its config.pbtxt
 * declares the `text_input` prompt plus two optional inputs (apps/api's
 * buildConfigPbtxt) — `reference_image`, a data URI the pipeline renders
 * from (an edit), and `aspect_ratio` ("16:9"), sized by the backend from
 * the pipeline's own native resolution. Triton rejects any undeclared input,
 * so none of the text backends' sampling tensors are sent.
 */
export const buildTritonDiffusionRequestBody = (
  prompt: string,
  options: { referenceImage?: string; aspectRatio?: string } = {}
): TritonInferRequestBody => {
  if (!prompt.trim()) {
    throw new TritonProtocolValidationError("prompt must be a non-empty string.");
  }
  if (options.referenceImage !== undefined && !/^data:image\/[a-z+]+;base64,/u.test(options.referenceImage)) {
    throw new TritonProtocolValidationError("referenceImage must be a base64 image data URI.");
  }
  const inputs: TritonInferTensorInput[] = [{ name: "text_input", shape: [1], datatype: "BYTES", data: [prompt] }];
  if (options.referenceImage) {
    inputs.push({ name: "reference_image", shape: [1], datatype: "BYTES", data: [options.referenceImage] });
  }
  if (options.aspectRatio) {
    inputs.push({ name: "aspect_ratio", shape: [1], datatype: "BYTES", data: [options.aspectRatio] });
  }
  return { inputs, outputs: [{ name: "text_output" }] };
};

// ── Response reading ────────────────────────────────────────────────────

/** The first value of the `text_output` tensor of a v2 `/infer` response. */
export const readTritonTextOutput = (payload: unknown): string | undefined => {
  const outputs = (payload as { outputs?: Array<{ name?: unknown; data?: unknown }> } | null)?.outputs;
  const value = Array.isArray(outputs) ? outputs.find((output) => output.name === "text_output")?.data : undefined;
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
};

// ── Endpoint resolution ─────────────────────────────────────────────────

/**
 * Resolves the real Triton v2 `/infer` URL for a model, from either:
 *   - a per-model dynamic-deploy `endpointUrl`
 *     (TritonModelDeploymentProvider.deployTritonModel already returns
 *     `http://triton-model-<slug>.<ns>.svc.cluster.local:8000/v2/models/<modelId>`
 *     — this just appends `/infer`), or
 *   - a bare Triton server base URL (the pre-existing shared poll-mode
 *     `federis-triton` StatefulSet, one server hosting multiple models,
 *     addressed by a single static config value — `modelName` selects
 *     which loaded model to hit, the same real purpose the old flat body's
 *     `model_name` field served, now expressed as a URL path segment
 *     instead, which is what Triton's real protocol actually requires).
 *
 * Mirrors apps/inference-gateway/src/app.ts's `vllmUrlForModel`'s existing
 * endpointUrl-vs-static-fallback pattern (same real bug class: a per-model
 * deploy's endpointUrl is a base resource URL, not a ready-to-POST
 * completions/infer URL — appending the wrong thing, or not appending at
 * all, 404s against a real deployment exactly the way that function's own
 * doc comment describes for vLLM).
 */
export const resolveTritonInferUrl = (endpointUrlOrBaseUrl: string, modelName: string): string => {
  let end = endpointUrlOrBaseUrl.length;
  while (end > 0 && endpointUrlOrBaseUrl.charCodeAt(end - 1) === 47) end -= 1;
  const trimmed = endpointUrlOrBaseUrl.slice(0, end);
  if (trimmed.endsWith("/infer")) {
    return trimmed; // already a complete infer URL — don't double-append
  }
  if (/\/v2\/models\/[^/]+$/u.test(trimmed)) {
    // Already a per-model resource URL (the per-model dynamic-deploy shape).
    return `${trimmed}/infer`;
  }
  // Bare server base URL — build the full per-model path ourselves.
  return `${trimmed}/v2/models/${encodeURIComponent(modelName)}/infer`;
};

/**
 * Resolves the Triton v2 `/generate_stream` URL for streaming models.
 */
export const resolveTritonStreamUrl = (endpointUrlOrBaseUrl: string, modelName: string): string => {
  const inferUrl = resolveTritonInferUrl(endpointUrlOrBaseUrl, modelName);
  return inferUrl.replace(/\/infer$/, "/generate_stream");
};

