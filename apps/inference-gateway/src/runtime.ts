import type {
  ApprovedModelRecord,
  EmbeddingsRequest,
  EmbeddingsResponse,
  InferenceFabricRequest,
  InferenceFabricResponse,
  ChatRoleMessage,
  RetrievalResult,
  TritonChatMessage,
  TritonMultimodalChatMessage
} from "@federis/contracts";
import { signRequest } from "@federis/aws-sigv4";
import {
  anthropicRequestFor,
  openAiMessagesFor,
  openAiToolFields,
  parseAnthropicToolCalls,
  parseOpenAiToolCalls
} from "./message-shapes.js";
import {
  adjustChatCompletionBodyForUnsupportedParamError,
  isOpenAiCompatibleEngine,
  buildConversationMessages,
  buildTranslationPrompt,
  buildTritonInferRequestBody,
  describeLanguage,
  flattenConversationMessages,
  splitSystemMessage,
  withAssistantSelfDescription,
  EmbeddingsResponseSchema,
  InferenceFabricResponseSchema,
  type InferenceUsage,
  isConversationalMessage,
  requiresGroundedEvidence
} from "@federis/contracts";

export type RuntimeMode = "mock" | "vllm_openai" | "triton_http" | "ray_serve" | "nvidia_nim";

// Thrown instead of a plain Error when an upstream model HTTP call fails, so
// callers (the worker loop, the /v1/generate route) can tell a rate limit
// apart from a genuine outage/timeout and react differently — without this,
// every upstream failure looked identical and got treated (and retried) the
// same way regardless of whether retrying could possibly help.
export class InferenceUpstreamError extends Error {
  readonly status: number;
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number | undefined;
  readonly remainingRequests?: number | undefined;
  readonly remainingTokens?: number | undefined;

  constructor(
    message: string,
    info: {
      status: number;
      retryAfterMs?: number | undefined;
      remainingRequests?: number | undefined;
      remainingTokens?: number | undefined;
    }
  ) {
    super(message);
    this.name = "InferenceUpstreamError";
    this.status = info.status;
    this.rateLimited = info.status === 429;
    this.retryAfterMs = info.retryAfterMs;
    this.remainingRequests = info.remainingRequests;
    this.remainingTokens = info.remainingTokens;
  }
}

// Azure OpenAI/AI Foundry (and most OpenAI-compatible gateways) report rate
// limit state via these headers. Header names vary slightly by provider, so
// this checks the common variants rather than assuming one vendor's exact
// spelling; anything not reported is simply left undefined rather than
// guessed at.
const parseRateLimitHeaders = (
  headers: Headers
): {
  retryAfterMs?: number | undefined;
  remainingRequests?: number | undefined;
  remainingTokens?: number | undefined;
} => {
  const readIntHeader = (...names: string[]): number | undefined => {
    for (const name of names) {
      const raw = headers.get(name);
      if (raw === null) continue;
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  };

  const retryAfterSeconds = readIntHeader("retry-after");
  const retryAfterMsHeader = readIntHeader("retry-after-ms", "x-ratelimit-reset-after-ms");

  return {
    retryAfterMs: retryAfterMsHeader ?? (retryAfterSeconds !== undefined ? retryAfterSeconds * 1000 : undefined),
    // Anthropic's Messages API reports remaining quota under its own
    // `anthropic-ratelimit-*` header names rather than the `x-ratelimit-*`
    // convention most OpenAI-compatible upstreams use — checked alongside
    // those rather than in a separate function so callAnthropic gets the
    // same rate-limit-aware InferenceUpstreamError as every other adapter.
    remainingRequests: readIntHeader(
      "x-ratelimit-remaining-requests",
      "x-ratelimit-remaining-request",
      "anthropic-ratelimit-requests-remaining"
    ),
    remainingTokens: readIntHeader(
      "x-ratelimit-remaining-tokens",
      "x-ratelimit-remaining-token",
      "anthropic-ratelimit-tokens-remaining"
    )
  };
};

// Builds an InferenceUpstreamError from a failed fetch Response, capturing
// whatever rate-limit metadata the upstream provided instead of discarding
// it the moment `!response.ok` is seen.
const upstreamErrorFromResponse = (upstreamName: string, response: Response): InferenceUpstreamError => {
  const rateLimitInfo = parseRateLimitHeaders(response.headers);
  return new InferenceUpstreamError(
    `${upstreamName} upstream responded with status ${response.status}`,
    { status: response.status, ...rateLimitInfo }
  );
};

// Triton answers a failed /infer with `{"error": "..."}` naming the exact
// cause (bad tensor shape, unknown input, model not loaded) — kept in the
// message, since the status alone doesn't say which.
const tritonUpstreamError = async (response: Response): Promise<InferenceUpstreamError> => {
  const detail = await response
    .json()
    .then((body: unknown) => (body as { error?: unknown } | null)?.error)
    .catch(() => undefined);
  return new InferenceUpstreamError(
    `Triton upstream responded with status ${response.status}` +
      (typeof detail === "string" && detail.trim() ? `: ${detail.trim()}` : ""),
    { status: response.status, ...parseRateLimitHeaders(response.headers) }
  );
};

// One structured, prompt-free log line per upstream call outcome — this is
// what makes "was it RPM, TPM, or a timeout?" answerable from logs going
// forward instead of requiring a live investigation against the provider's
// own portal.
// Diagnosing only (FEDERIS_INFERENCE_GATEWAY_EMPTY_REPLY_DUMP_DIR): the exact
// request that got an empty reply, to replay against the engine. Never fails
// the call it describes.
const saveEmptyReplyRequest = async (dir: string, model: string, body: unknown): Promise<void> => {
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `empty-reply-${model.replace(/[^\w.-]+/gu, "_")}-${Date.now()}.json`);
    await writeFile(file, JSON.stringify(body, null, 2), { mode: 0o600 });
    console.info(JSON.stringify({ event: "inference_upstream_empty_saved", model, file }));
  } catch (error) {
    console.info(JSON.stringify({ event: "inference_upstream_empty_save_failed", model, error: String(error) }));
  }
};

const logInferenceCallOutcome = (event: {
  provider: string;
  model: string;
  outcome: "success" | "failure";
  durationMs: number;
  status?: number | undefined;
  rateLimited?: boolean | undefined;
  retryAfterMs?: number | undefined;
  remainingRequests?: number | undefined;
  remainingTokens?: number | undefined;
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
}): void => {
  console.info(
    JSON.stringify({
      event: "inference_upstream_call",
      ...event,
      durationMs: Math.round(event.durationMs)
    })
  );
};

// Real per-request token counts reported by an OpenAI-compatible upstream
// (vLLM, NVIDIA NIM). Returns undefined when the upstream did not report
// usage, so callers fall back to a character-count estimate rather than
// inventing a number.
const usageFromOpenAiCompatiblePayload = (
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined
): InferenceUsage | undefined => {
  if (!usage || (usage.prompt_tokens === undefined && usage.completion_tokens === undefined)) {
    return undefined;
  }
  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: usage.total_tokens ?? promptTokens + completionTokens,
    source: "provider"
  };
};

const firstNumber = (data: unknown): number | undefined => {
  if (!Array.isArray(data)) return undefined;
  for (const item of data) {
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item === "string" && item.trim() !== "" && Number.isFinite(Number(item))) return Number(item);
  }
  return undefined;
};

// Triton's KServe v2 inference protocol carries model outputs as a generic
// { outputs: [{ name, data }] } array with no standard token-usage contract.
// Some backends (notably TensorRT-LLM) expose token counts as named output
// tensors; this scans for the conventional names opportunistically.
const findTritonOutputTensorValue = (payload: unknown, candidates: string[]): number | undefined => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const outputs = (payload as { outputs?: unknown }).outputs;
  if (!Array.isArray(outputs)) return undefined;
  const lowerCandidates = candidates.map((c) => c.toLowerCase());
  for (const output of outputs) {
    if (typeof output !== "object" || output === null) continue;
    const name = (output as { name?: unknown }).name;
    if (typeof name !== "string" || !lowerCandidates.includes(name.toLowerCase())) continue;
    const value = firstNumber((output as { data?: unknown }).data);
    if (value !== undefined) return value;
  }
  return undefined;
};

// Best-effort Triton usage extraction: real numbers when the deployed
// backend happens to emit them (either a directly embedded `usage` object,
// as some custom Python-backend wrappers do, or named output tensors such as
// TensorRT-LLM's `sequence_length`). Returns undefined — never a fabricated
// split — when neither a completion nor a prompt token count is found, so
// callers fall back to the character-count estimate.
export const usageFromTritonPayload = (payload: unknown): InferenceUsage | undefined => {
  if (typeof payload === "object" && payload !== null) {
    const directUsage = (payload as { usage?: unknown }).usage;
    if (directUsage && typeof directUsage === "object") {
      const parsed = usageFromOpenAiCompatiblePayload(
        directUsage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
      );
      if (parsed) return parsed;
    }
  }
  const completionTokens = findTritonOutputTensorValue(payload, [
    "sequence_length",
    "output_token_count",
    "num_output_tokens",
    "completion_tokens",
    "gen_tokens"
  ]);
  const promptTokens = findTritonOutputTensorValue(payload, [
    "input_lengths",
    "context_length",
    "num_input_tokens",
    "prompt_tokens",
    "input_token_count"
  ]);
  if (completionTokens === undefined || promptTokens === undefined) {
    return undefined;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    source: "provider"
  };
};

// Ray Serve deployments in this platform are custom application code (often
// a thin wrapper around vLLM). When the deployed app echoes an OpenAI-style
// `usage` object, use it; otherwise undefined, so callers fall back to the
// character-count estimate instead of fabricating a split.
export const usageFromRayServePayload = (payload: unknown): InferenceUsage | undefined => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  return usageFromOpenAiCompatiblePayload(
    usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  );
};

const buildGroundedAnswer = (
  question: string,
  retrieval: RetrievalResult
): string => {
  const leadCitation = retrieval.citations[0];
  const supportingCitation = retrieval.citations.find(
    (citation, index) => index > 0 && citation.score >= 0.4
  );
  const leadDocument = retrieval.documents.find(
    (document) => document.id === leadCitation?.documentId
  );
  const supportingDocument = retrieval.documents.find(
    (document) => document.id === supportingCitation?.documentId
  );

  if (!leadDocument) {
    return "Federis AI inference gateway could not find sufficient grounded evidence to answer safely.";
  }

  const fragments = [
    `Grounded assessment: ${(leadDocument.body.split(".")[0] ?? leadDocument.body).trim()}.`
  ];

  if (supportingDocument) {
    fragments.push(
      `Supporting source: ${(supportingDocument.body.split(".")[0] ?? supportingDocument.body).trim()}.`
    );
  }

  if (question.toLowerCase().includes("recommended next step")) {
    fragments.push(
      "Recommended next step: maintain cross-sensor validation and elevate only on corroborated movement."
    );
  }

  return fragments.join(" ");
};

export const buildMockInferenceResponse = (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord
): InferenceFabricResponse => ({
  provider: isOpenAiCompatibleEngine(approvedModel.runtimeTarget) ? "vllm-compatible-gateway" : "inference-gateway-mock",
  model: input.requestedModel,
  answer: buildGroundedAnswer(input.question, input.retrieval),
  confidence: Number(
    (input.retrieval.documents.length === 0 ? 0.2 : input.retrieval.evidenceScore).toFixed(2)
  ),
  citations: input.retrieval.citations,
  notes: [
    "Served by the Federis AI inference gateway mock runtime.",
    `Admitted model ${approvedModel.id} targeting ${approvedModel.runtimeTarget}.`,
    `Inference executed for user ${input.user.id}.`
  ],
  latencyMs: input.retrieval.documents.length === 0 ? 40 : 160,
  degraded: false
});

// The gateway's prompt as its two real parts: instructions (system) and the
// question plus any evidence (user). A small instruct model refused 8/8
// grounded questions with the instructions inside the user turn and
// answered 6/6 from the evidence once they were a system turn (live,
// Llama-3.2-1B-Instruct on Triton), so every runtime gets real chat turns:
// system (+ response-language instruction), prior conversation turns, and
// the current turn — built once here via @federis/contracts so vLLM,
// external providers, Anthropic, NIM, Triton and Ray Serve all see the
// same conversation.
type PromptSections = { system: string; user: string };

const buildGatewayMessages = (input: InferenceFabricRequest): ChatRoleMessage[] => {
  // Internal instruction prompts (intent routing) run exactly as written.
  if (input.task === "instruction") {
    return [{ role: "user", content: input.question }];
  }
  // A guard model reads the exchange it checks as the conversation itself.
  if (input.task === "guard") {
    if (!input.guardTarget) throw new Error("A guard task needs a guardTarget.");
    return input.guardTarget.response === undefined
      ? [{ role: "user", content: input.guardTarget.prompt }]
      : [
          { role: "user", content: input.guardTarget.prompt },
          { role: "assistant", content: input.guardTarget.response }
        ];
  }
  if (input.task === "translate") {
    if (!input.responseLanguage) {
      throw new Error("A translate task needs a responseLanguage.");
    }
    return [
      { role: "system", content: buildTranslationPrompt(describeLanguage(input.responseLanguage)) },
      { role: "user", content: input.question }
    ];
  }
  const { system, user } = buildPromptSections(input);
  return buildConversationMessages({
    system,
    user,
    history: input.history,
    responseLanguage: input.responseLanguage
  });
};

// OpenAI-style structured output for a caller-supplied JSON Schema (vLLM's
// OpenAI server and Azure/OpenAI both enforce it; a provider that rejects
// it is retried without — see adjustChatCompletionBodyForUnsupportedParamError).
// The caller's chat-template arguments (vLLM chat_template_kwargs), sent
// only when given — an engine that doesn't know the field never sees it.
const chatTemplateKwargsFor = (input: InferenceFabricRequest): Record<string, unknown> =>
  input.chatTemplateKwargs ? { chat_template_kwargs: input.chatTemplateKwargs } : {};

const responseFormatFor = (input: InferenceFabricRequest): Record<string, unknown> =>
  input.responseSchema
    ? { response_format: { type: "json_schema", json_schema: { name: "federis_response", strict: true, schema: input.responseSchema } } }
    : {};

// Only Triton's vllm backend declares the json_schema input; any other
// backend would reject the unknown tensor.
const tritonJsonSchemaFor = (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord
): { jsonSchema?: Record<string, unknown> } =>
  input.responseSchema && approvedModel.tritonBackend === "vllm" ? { jsonSchema: input.responseSchema } : {};

// Text-only runtimes (Ray Serve, Triton's raw text_input) get the same
// conversation as one prompt.
const buildGatewayPrompt = (input: InferenceFabricRequest): string =>
  flattenConversationMessages(buildGatewayMessages(input));

// The turn's images go in the messages tensor as OpenAI image parts — the
// shape the Triton serving image's vllm backend reads.
const buildTritonPrompt = (
  input: InferenceFabricRequest
): { prompt: string; messages: Array<TritonChatMessage | TritonMultimodalChatMessage> } => {
  const messages = buildGatewayMessages(input);
  return {
    prompt: flattenConversationMessages(messages),
    messages: openAiMessagesFor(input, messages) as Array<TritonChatMessage | TritonMultimodalChatMessage>
  };
};

// chat.ts wraps the current turn as "[attachment/web context]\n\n[user] <message>";
// the tag is transport framing, not something the model should read.
const presentQuestion = (question: string): string => {
  const index = question.lastIndexOf("[user]");
  return index === -1 ? question : `${question.slice(0, index)}${question.slice(index + "[user]".length).trimStart()}`;
};

// How an answer turn is prompted (and sampled): small talk, a general-
// knowledge question the model answers itself, or an answer grounded in
// retrieved evidence. The LLM routing decision, when the caller made one,
// replaces the keyword classifiers; they remain only for callers that send
// none.
type AnswerMode = "conversational" | "general" | "grounded";

const answerModeFor = (input: InferenceFabricRequest): AnswerMode => {
  const conversational = input.intent ? input.intent.route === "CONVERSATIONAL" : isConversationalMessage(input.question);
  if (conversational) return "conversational";
  const groundingRequired = input.intent ? input.intent.requiresGrounding : requiresGroundedEvidence(input.question);
  return input.retrieval.citations.length === 0 && !groundingRequired ? "general" : "grounded";
};

// Sampling per turn type, measured live on the 1B/2B Triton models: 0.1
// (near-greedy) made small talk flat and repetitive ("Tumko kaise ho?" to
// every greeting); 0.7 broke coherence in low-resource scripts (Tamil,
// Bengali); 0.4 read naturally in English, Spanish, Hindi and Hinglish.
// Grounded answers and internal calls (routing JSON, translation) stay
// near-greedy — they must be faithful, not lively.
export const temperatureFor = (input: InferenceFabricRequest): number => {
  if (input.task === "guard") return 0;
  if (input.task === "instruction" || input.task === "translate") return 0.1;
  if (input.sampling?.temperature !== undefined) return input.sampling.temperature;
  const mode = answerModeFor(input);
  return mode === "conversational" ? 0.4 : mode === "general" ? 0.3 : 0.1;
};

// With no language instruction from the caller (the detector recognises
// scripts and Hinglish, not every Latin-script language), the reply still
// The caller's top_p / stop / max_tokens (OpenAI-compatible request fields),
// for answers only — internal calls keep the engine's defaults.
const openAiSamplingFields = (input: InferenceFabricRequest): Record<string, unknown> => {
  const sampling = input.task === "instruction" || input.task === "translate" || input.task === "guard" ? undefined : input.sampling;
  return {
    ...(sampling?.topP !== undefined ? { top_p: sampling.topP } : {}),
    ...(sampling?.stop?.length ? { stop: sampling.stop } : {}),
    ...(sampling?.maxTokens ? { max_tokens: sampling.maxTokens } : {})
  };
};

// Triton's Python backends take temperature and max_tokens (top_p / stop are
// not part of their input contract).
const tritonMaxTokensFor = (input: InferenceFabricRequest): { maxTokens?: number } => {
  const maxTokens = openAiSamplingFields(input).max_tokens;
  return typeof maxTokens === "number" ? { maxTokens } : {};
};

// follows the user: live, "hola, ¿qué tal?" carried no instruction at all.
const SAME_LANGUAGE = "Always reply in the same language and script the user writes in.";

const buildPromptSections = (input: InferenceFabricRequest): PromptSections => {
  const question = presentQuestion(input.question);
  const mode = answerModeFor(input);
  const sameLanguage = input.responseLanguage ? [] : [SAME_LANGUAGE];
  // Small talk ("hello", "thanks") has no factual claim to ground — telling
  // the model to "answer only from the supplied grounded evidence" for a
  // bare greeting is exactly what made it reply with a stilted "no grounded
  // evidence was supplied" disclaimer instead of just greeting back, which
  // the hallucination shield then refused as an unsupported claim. Skip the
  // grounding instruction entirely for these; the shield-side
  // isConversationalMessage check (query-service.ts) still lets the answer
  // through even if the model adds a caveat anyway.
  // The user's words as they wrote them — framed as "Message: ..." a small
  // model treated them as text to process, not someone to talk to — under a
  // friendly persona (measured live against the old "inference fabric"
  // persona, which read like a product pitch: "Kya aapko kisi bhi product
  // ya service ki zaroorat hai?").
  if (mode === "conversational") {
    return {
      system: withAssistantSelfDescription(
        [
          "You are Federis AI, a friendly and helpful assistant.",
          "Chat warmly and naturally, like a helpful friend: respond to what the user actually said, keep it short, and invite them to share what they need.",
          "Do not mention evidence, documents, or citations.",
          ...sameLanguage
        ].join("\n"),
        input.assistantCapabilities,
        input.assistantLimitations
      ),
      user: question
    };
  }

  // No retrieved evidence, and the question isn't about anything regulated,
  // Federis-internal, account-specific, or time-sensitive (see
  // requiresGroundedEvidence — a denylist, not an allowlist). This is a
  // trained LLM: it already knows what Kubernetes is, who wrote a given
  // book, how to explain a general concept. Forcing "answer only from
  // supplied evidence" onto a question that never needed a document just
  // makes it refuse things it's fully capable of answering. If retrieval
  // DID find citations, fall through to the strict grounded prompt below
  // regardless — real evidence should still be used when it exists.
  if (mode === "general") {
    return {
      system: withAssistantSelfDescription(
        [
          "You are Federis AI, a knowledgeable and friendly assistant.",
          "No internal document evidence was retrieved for this question, and it does not concern Federis-internal, regulated/financial-rate, account-specific, or time-sensitive information.",
          "Answer it directly from your own general knowledge — do not refuse or claim insufficient evidence.",
          "Lead with the direct answer, then explain clearly: short paragraphs, and bullet points or steps where they help.",
          "If part of the question genuinely does need current, internal, or account-specific data you don't have, say that part explicitly instead of guessing — but still answer the general-knowledge part.",
          ...sameLanguage
        ].join("\n"),
        input.assistantCapabilities,
        input.assistantLimitations
      ),
      user: question
    };
  }

  const evidence = input.retrieval.citations
    .map(
      (citation, index) =>
        `[${index + 1}] ${citation.title}: ${citation.excerpt} (region=${citation.region}, classification=${citation.classification})`
    )
    .join("\n");

  // Evidence first, then the question, and no internal bookkeeping
  // ("Approved model: ...", "Requested model: ...") — live on
  // Llama-3.2-1B-Instruct those two lines turned 4/4 correct grounded
  // answers into 0/4 refusals, and evidence-first answered 4/4.
  return {
    system: withAssistantSelfDescription(
      [
        "You are Federis AI.",
        "Answer only from the supplied grounded evidence.",
        "If evidence is insufficient, say so explicitly."
      ].join("\n"),
      input.assistantCapabilities,
        input.assistantLimitations
    ),
    user: ["Evidence:", evidence, "", `Question: ${question}`].join("\n")
  };
};

const parseTextOutput = (
  payload: unknown,
  candidates: string[]
): string | undefined => {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }

  for (const key of candidates) {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  const outputs = (payload as { outputs?: unknown }).outputs;
  if (Array.isArray(outputs)) {
    for (const output of outputs) {
      if (typeof output !== "object" || output === null) {
        continue;
      }

      const data = (output as { data?: unknown }).data;
      if (Array.isArray(data)) {
        const text = data.find(
          (item): item is string => typeof item === "string" && item.trim().length > 0
        );
        if (text) {
          return text.trim();
        }
      }
    }
  }

  return undefined;
};

export const callVllm = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    // Every existing caller (self-hosted vllm/triton/ray_serve/nvidia_nim,
    // all authenticated with the single shared
    // FEDERIS_INFERENCE_GATEWAY_API_KEY) speaks Bearer auth, hence the
    // default — Azure AI Foundry/Azure OpenAI is the one runtime target
    // (external_openai, see app.ts) that instead needs its per-model
    // apiKey sent as a literal `api-key` header, so it opts into this
    // explicitly rather than changing the default for everyone else.
    apiKeyHeaderStyle?: "bearer" | "api-key";
    /** OpenAI `reasoning_effort` (vLLM, Ollama); omitted when unset. */
    reasoningEffort?: string;
    /** Diagnosing only: where to save the request body of an empty reply. */
    emptyReplyDumpDir?: string;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();

  try {
    const headers = {
      "content-type": "application/json",
      ...(options.apiKey
        ? options.apiKeyHeaderStyle === "api-key"
          ? { "api-key": options.apiKey }
          : { authorization: `Bearer ${options.apiKey}` }
        : {})
    };
    let requestBody: Record<string, unknown> = {
      model: approvedModel.providerModelId,
      messages: openAiMessagesFor(input, buildGatewayMessages(input)),
      ...responseFormatFor(input),
      ...chatTemplateKwargsFor(input),
      temperature: temperatureFor(input),
      ...openAiSamplingFields(input),
      ...openAiToolFields(input),
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {})
    };
    let response = await options.fetcher(options.url, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    // Some models (confirmed against a live Azure gpt-5-mini
    // deployment — a plain chat-completion model, not a distinct
    // "reasoning" product) 400 on a fixed field like the non-default
    // temperature above, with a distinct, self-describing error naming
    // exactly which field it didn't like — see
    // adjustChatCompletionBodyForUnsupportedParamError. React to that
    // directly rather than guessing which models need this from their
    // name or runtimeTarget: at most 2 retries (one per adjustable field,
    // should this body ever grow another one), and any 400 that isn't
    // this exact recognized shape falls straight through unretried, into
    // the normal upstreamErrorFromResponse handling below.
    for (let attempt = 0; !response.ok && response.status === 400 && attempt < 2; attempt += 1) {
      const errorJson = await response
        .clone()
        .json()
        .catch(() => undefined);
      const adjusted = adjustChatCompletionBodyForUnsupportedParamError(requestBody, errorJson);
      if (!adjusted) break;
      requestBody = adjusted;
      response = await options.fetcher(options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });
    }

    if (!response.ok) {
      const error = upstreamErrorFromResponse("vLLM", response);
      logInferenceCallOutcome({
        provider: "vllm-compatible-gateway",
        model: input.requestedModel,
        outcome: "failure",
        durationMs: performance.now() - startedAt,
        status: error.status,
        rateLimited: error.rateLimited,
        retryAfterMs: error.retryAfterMs,
        remainingRequests: error.remainingRequests,
        remainingTokens: error.remainingTokens
      });
      throw error;
    }

    const payload = (await response.json()) as {
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          tool_calls?: unknown;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    const answer = payload.choices?.[0]?.message?.content?.trim() ?? "";
    const toolCalls = parseOpenAiToolCalls(payload.choices?.[0]?.message);

    if (!answer && !toolCalls) {
      // Why it was empty, without its content: the finish reason, which
      // fields the reply carried, and what the request asked for.
      const choice = payload.choices?.[0];
      const message = (choice?.message ?? {}) as Record<string, unknown>;
      console.info(
        JSON.stringify({
          event: "inference_upstream_empty",
          model: input.requestedModel,
          finishReason: choice?.finish_reason ?? null,
          messageFields: Object.keys(message),
          nonEmptyFields: Object.entries(message)
            .filter(([, value]) => value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0))
            .map(([key]) => key),
          completionTokens: payload.usage?.completion_tokens,
          promptTokens: payload.usage?.prompt_tokens,
          requestFields: Object.keys(requestBody),
          maxTokens: (requestBody as { max_tokens?: unknown }).max_tokens ?? null,
          providerModel: (requestBody as { model?: unknown }).model,
          messageChars: Array.isArray((requestBody as { messages?: unknown }).messages)
            ? ((requestBody as { messages: Array<{ content?: unknown }> }).messages).map((m) =>
                typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length)
            : [],
          requestHadTools: Array.isArray((requestBody as { tools?: unknown }).tools),
          requestRoles: Array.isArray((requestBody as { messages?: unknown }).messages)
            ? ((requestBody as { messages: Array<{ role?: unknown }> }).messages).map((m) => String(m.role))
            : []
        })
      );
      if (options.emptyReplyDumpDir) await saveEmptyReplyRequest(options.emptyReplyDumpDir, input.requestedModel, requestBody);
      throw new Error("vLLM upstream returned an empty completion");
    }

    const durationMs = performance.now() - startedAt;
    const rateLimitInfo = parseRateLimitHeaders(response.headers);
    logInferenceCallOutcome({
      provider: "vllm-compatible-gateway",
      model: input.requestedModel,
      outcome: "success",
      durationMs,
      status: response.status,
      remainingRequests: rateLimitInfo.remainingRequests,
      remainingTokens: rateLimitInfo.remainingTokens,
      promptTokens: payload.usage?.prompt_tokens,
      completionTokens: payload.usage?.completion_tokens
    });

    return InferenceFabricResponseSchema.parse({
      provider: "vllm-compatible-gateway",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via OpenAI-compatible vLLM upstream.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`,
        `Completion tokens: ${payload.usage?.completion_tokens ?? 0}.`
      ],
      // Real measured wall-clock duration of this call — previously this
      // just echoed the configured timeout value regardless of how long the
      // call actually took, which made this field useless for diagnosing
      // whether the model itself was slow.
      latencyMs: Math.round(durationMs),
      degraded: false,
      usage: usageFromOpenAiCompatiblePayload(payload.usage),
      ...(toolCalls ? { toolCalls } : {})
    });
  } finally {
    clearTimeout(timeout);
  }
};

// Anthropic's own token-count field names (`input_tokens`/`output_tokens`,
// not OpenAI's `prompt_tokens`/`completion_tokens`) — a distinct mapper
// rather than teaching usageFromOpenAiCompatiblePayload two vocabularies.
const usageFromAnthropicPayload = (
  usage: { input_tokens?: number; output_tokens?: number } | undefined
): InferenceUsage | undefined => {
  if (!usage || (usage.input_tokens === undefined && usage.output_tokens === undefined)) {
    return undefined;
  }
  const promptTokens = usage.input_tokens ?? 0;
  const completionTokens = usage.output_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    source: "provider"
  };
};

// Calls a model hosted behind Anthropic's own Messages API — genuinely
// different from every other adapter in this file, which all speak some
// flavor of the OpenAI chat-completions shape (`{model, messages}` ->
// `{choices: [{message: {content}}]}`). Anthropic's wire format is
// unrelated: `{model, max_tokens, messages}` -> `{content: [{type: "text",
// text}], usage: {input_tokens, output_tokens}}`, authenticated with an
// `x-api-key` header (never Bearer or Azure's `api-key`) plus a required
// `anthropic-version` header. This exists specifically for Claude models
// reached through Azure AI Foundry's "Models from Partners and Community"
// serverless deployments (runtimeTarget "external_anthropic") — those are
// Anthropic's own model served over Anthropic's own API, not an
// OpenAI-compatible passthrough the way Azure's own gpt-* deployments are,
// so registering one as "external_openai" and pointing callVllm at it
// would send the wrong request shape entirely and get back a response
// shaped nothing like `{choices: [...]}`.
//
// Deliberately no adaptive body-retry here the way callVllm has for
// OpenAI's `{"error": {"param", "code"}}` shape (see
// adjustChatCompletionBodyForUnsupportedParamError) — Anthropic's error
// body is `{"type": "error", "error": {"type", "message"}}`, a genuinely
// different contract, and there's no confirmed case yet of a Claude
// deployment rejecting a field in this request the way gpt-5-mini did.
// Adding a speculative retry for an error shape that's never actually been
// observed would be guessing, not fixing a confirmed problem.
export const callAnthropic = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    // Anthropic's own API version, sent as a required header on every
    // Messages API request — not a URL query param the way Azure OpenAI's
    // `api-version` is. "2023-06-01" is the current stable version and has
    // been since the Messages API's general availability; only override
    // this if Anthropic later ships a breaking version bump.
    anthropicVersion?: string;
    maxTokens?: number;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();

  try {
    const requestBody = {
      model: approvedModel.providerModelId,
      max_tokens: (input.task === "answer" || !input.task ? input.sampling?.maxTokens : undefined) ?? options.maxTokens ?? 1024,
      temperature: temperatureFor(input),
      ...(() => {
        const { top_p, stop } = openAiSamplingFields(input);
        return { ...(top_p !== undefined ? { top_p } : {}), ...(stop ? { stop_sequences: stop } : {}) };
      })(),
      // Anthropic takes the system prompt as its own field, not a turn.
      ...anthropicRequestFor(input, buildGatewayMessages(input))
    };
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": options.anthropicVersion ?? "2023-06-01",
        ...(options.apiKey ? { "x-api-key": options.apiKey } : {})
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    if (!response.ok) {
      // Surface Anthropic's own error message when the body actually has
      // one — `upstreamErrorFromResponse`'s generic "responded with status
      // N" is accurate but throws away exactly the detail
      // ("model: claude-... not found", "credit balance too low", ...)
      // that would otherwise require a live provider-side investigation.
      const errorJson = await response
        .clone()
        .json()
        .catch(() => undefined) as { error?: { message?: string } } | undefined;
      const baseError = upstreamErrorFromResponse("Anthropic", response);
      const error =
        errorJson?.error?.message
          ? new InferenceUpstreamError(
              `Anthropic upstream responded with status ${response.status}: ${errorJson.error.message}`,
              {
                status: baseError.status,
                retryAfterMs: baseError.retryAfterMs,
                remainingRequests: baseError.remainingRequests,
                remainingTokens: baseError.remainingTokens
              }
            )
          : baseError;
      logInferenceCallOutcome({
        provider: "anthropic-messages-api",
        model: input.requestedModel,
        outcome: "failure",
        durationMs: performance.now() - startedAt,
        status: error.status,
        rateLimited: error.rateLimited,
        retryAfterMs: error.retryAfterMs,
        remainingRequests: error.remainingRequests,
        remainingTokens: error.remainingTokens
      });
      throw error;
    }

    const payload = (await response.json()) as {
      content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const answer = (payload.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("")
      .trim();
    const toolCalls = parseAnthropicToolCalls(payload.content);

    if (!answer && !toolCalls) {
      throw new Error("Anthropic upstream returned no text content");
    }

    const durationMs = performance.now() - startedAt;
    const rateLimitInfo = parseRateLimitHeaders(response.headers);
    logInferenceCallOutcome({
      provider: "anthropic-messages-api",
      model: input.requestedModel,
      outcome: "success",
      durationMs,
      status: response.status,
      remainingRequests: rateLimitInfo.remainingRequests,
      remainingTokens: rateLimitInfo.remainingTokens,
      promptTokens: payload.usage?.input_tokens,
      completionTokens: payload.usage?.output_tokens
    });

    return InferenceFabricResponseSchema.parse({
      provider: "anthropic-messages-api",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via Anthropic's native Messages API.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`,
        `Completion tokens: ${payload.usage?.output_tokens ?? 0}.`
      ],
      latencyMs: Math.round(durationMs),
      degraded: false,
      usage: usageFromAnthropicPayload(payload.usage),
      ...(toolCalls ? { toolCalls } : {})
    });
  } finally {
    clearTimeout(timeout);
  }
};

// Amazon Bedrock's Converse API, SigV4-signed — the gateway path for
// runtimeTarget "bedrock" (previously only the API's direct adapter served
// it, so a gateway deployment refused every Bedrock model). Same
// conversation every runtime gets; the turn's images as Converse image
// blocks; the caller's sampling.
export const callBedrock = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    region: string;
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    timeoutMs: number;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();
  try {
    const { system, turns } = splitSystemMessage(buildGatewayMessages(input));
    const lastUser = turns.map((turn) => turn.role).lastIndexOf("user");
    const sampling = openAiSamplingFields(input);
    const body = JSON.stringify({
      messages: turns.map((turn, index) => ({
        role: turn.role,
        content: [
          ...(index === lastUser
            ? (input.images ?? []).map((image) => ({ image: { format: image.mediaType.split("/")[1], source: { bytes: image.dataBase64 } } }))
            : []),
          { text: turn.content }
        ]
      })),
      ...(system ? { system: [{ text: system }] } : {}),
      inferenceConfig: {
        temperature: temperatureFor(input),
        maxTokens: typeof sampling.max_tokens === "number" ? sampling.max_tokens : 2048,
        ...(typeof sampling.top_p === "number" ? { topP: sampling.top_p } : {}),
        ...(Array.isArray(sampling.stop) ? { stopSequences: sampling.stop } : {})
      }
    });
    const signed = signRequest({
      method: "POST",
      url: `https://bedrock-runtime.${options.region}.amazonaws.com/model/${encodeURIComponent(approvedModel.providerModelId)}/converse`,
      headers: { "content-type": "application/json" },
      body,
      credentials: { ...options.credentials, region: options.region, service: "bedrock" }
    });
    const response = await options.fetcher(signed.url, { method: signed.method, headers: signed.headers, body: signed.body, signal: controller.signal });
    if (!response.ok) {
      const error = upstreamErrorFromResponse("Bedrock", response);
      logInferenceCallOutcome({
        provider: "bedrock-converse",
        model: input.requestedModel,
        outcome: "failure",
        durationMs: performance.now() - startedAt,
        status: error.status,
        rateLimited: error.rateLimited,
        retryAfterMs: error.retryAfterMs,
        remainingRequests: error.remainingRequests,
        remainingTokens: error.remainingTokens
      });
      throw error;
    }
    const payload = (await response.json()) as {
      output?: { message?: { content?: Array<{ text?: string }> } };
      usage?: { inputTokens?: number; outputTokens?: number };
    };
    const answer = (payload.output?.message?.content ?? []).map((block) => block.text ?? "").join("").trim();
    if (!answer) throw new Error("Bedrock upstream returned no text content");
    const durationMs = performance.now() - startedAt;
    logInferenceCallOutcome({
      provider: "bedrock-converse",
      model: input.requestedModel,
      outcome: "success",
      durationMs,
      status: response.status,
      promptTokens: payload.usage?.inputTokens,
      completionTokens: payload.usage?.outputTokens
    });
    return InferenceFabricResponseSchema.parse({
      provider: "bedrock-converse",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via Amazon Bedrock's Converse API.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`
      ],
      latencyMs: Math.round(durationMs),
      degraded: false,
      usage: usageFromAnthropicPayload(
        payload.usage
          ? {
              ...(payload.usage.inputTokens !== undefined ? { input_tokens: payload.usage.inputTokens } : {}),
              ...(payload.usage.outputTokens !== undefined ? { output_tokens: payload.usage.outputTokens } : {})
            }
          : undefined
      )
    });
  } finally {
    clearTimeout(timeout);
  }
};

// Streaming twin of callVllm — same OpenAI-compatible endpoint, same
// prompt-building, but with stream:true and real SSE parsing instead of
// awaiting one buffered JSON body. Mirrors the parsing loop already proven
// in apps/api's ExternalOpenAiCompatibleInferenceAdapter.generateStream
// (inference-provider.ts) since stock vLLM (docker.io/vllm/vllm-openai,
// see the vllm-router StatefulSet) speaks the identical OpenAI SSE format —
// `data: {"choices":[{"delta":{"content":"..."}}]}\n\n` per token, then
// `data: [DONE]\n\n`.
export const callVllmStream = async function* (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    /** OpenAI `reasoning_effort` (vLLM, Ollama); omitted when unset. */
    reasoningEffort?: string;
    fetcher: typeof fetch;
    /** Aborts the upstream call, e.g. when the client has disconnected. */
    signal?: AbortSignal;
  }
): AsyncGenerator<{ type: "token"; token: string } | { type: "done"; result: InferenceFabricResponse }> {
  const controller = new AbortController();
  // Streaming holds the connection open for the whole generation rather
  // than one round trip, so it gets a longer budget than the buffered
  // call's per-request timeout — same 2x rationale as the apps/api
  // streaming adapter.
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs * 2);
  const onCallerAbort = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const startedAt = performance.now();

  try {
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: approvedModel.providerModelId,
        stream: true,
        // OpenAI-compatible engines (vLLM, Ollama) send token usage on a
        // stream only when asked — in the last chunk.
        stream_options: { include_usage: true },
        messages: openAiMessagesFor(input, buildGatewayMessages(input)),
        ...responseFormatFor(input),
        ...chatTemplateKwargsFor(input),
        temperature: temperatureFor(input),
        ...openAiSamplingFields(input),
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {})
      }),
      signal: controller.signal
    });

    if (!response.ok || !response.body) {
      const error = upstreamErrorFromResponse("vLLM", response);
      logInferenceCallOutcome({
        provider: "vllm-compatible-gateway",
        model: input.requestedModel,
        outcome: "failure",
        durationMs: performance.now() - startedAt,
        status: error.status,
        rateLimited: error.rateLimited,
        retryAfterMs: error.retryAfterMs,
        remainingRequests: error.remainingRequests,
        remainingTokens: error.remainingTokens
      });
      throw error;
    }

    let answer = "";
    let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data) as {
              choices?: Array<{ delta?: { content?: string } }>;
              usage?: typeof usage;
            };
            const token = parsed.choices?.[0]?.delta?.content ?? "";
            if (token) {
              answer += token;
              yield { type: "token", token };
            }
            if (parsed.usage) usage = parsed.usage;
          } catch {
            // skip malformed SSE chunk — same tolerance as the buffered path,
            // which treats a single bad payload as unusable rather than
            // aborting a token stream that's otherwise working.
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }

    if (!answer.trim()) {
      throw new Error("vLLM upstream returned an empty completion");
    }

    const durationMs = performance.now() - startedAt;
    const rateLimitInfo = parseRateLimitHeaders(response.headers);
    logInferenceCallOutcome({
      provider: "vllm-compatible-gateway",
      model: input.requestedModel,
      outcome: "success",
      durationMs,
      status: response.status,
      remainingRequests: rateLimitInfo.remainingRequests,
      remainingTokens: rateLimitInfo.remainingTokens,
      promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens
    });

    yield {
      type: "done",
      result: InferenceFabricResponseSchema.parse({
        provider: "vllm-compatible-gateway",
        model: input.requestedModel,
        answer: answer.trim(),
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: [
          "Served by the Federis AI inference gateway via OpenAI-compatible vLLM upstream (streaming).",
          `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`,
          `Completion tokens: ${usage?.completion_tokens ?? 0}.`
        ],
        latencyMs: Math.round(durationMs),
        degraded: false,
        usage: usageFromOpenAiCompatiblePayload(usage)
      })
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
};

// Same failure/success log lines callVllm emits, so Triton calls are as
// diagnosable from `kubectl logs` as every other upstream.
const failTritonCall = async (
  input: InferenceFabricRequest,
  response: Response,
  startedAt: number
): Promise<InferenceUpstreamError> => {
  const error = await tritonUpstreamError(response);
  logInferenceCallOutcome({
    provider: "triton-gateway",
    model: input.requestedModel,
    outcome: "failure",
    durationMs: performance.now() - startedAt,
    status: error.status,
    rateLimited: error.rateLimited,
    retryAfterMs: error.retryAfterMs,
    remainingRequests: error.remainingRequests,
    remainingTokens: error.remainingTokens
  });
  return error;
};

const logTritonSuccess = (
  input: InferenceFabricRequest,
  response: Response,
  durationMs: number,
  usage: InferenceUsage | undefined
): void => {
  logInferenceCallOutcome({
    provider: "triton-gateway",
    model: input.requestedModel,
    outcome: "success",
    durationMs,
    status: response.status,
    promptTokens: usage?.promptTokens,
    completionTokens: usage?.completionTokens
  });
};

export const callTriton = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    /**
     * A real, complete Triton v2 `/infer` URL — the caller (app.ts's
     * `tritonUrlForModel`) resolves this from either the model's own
     * per-model `endpointUrl` or the static shared-server config, mirroring
     * `vllmUrlForModel`'s existing pattern. Previously this was the model's
     * bare resource URL (or a single shared static URL with no per-model
     * path at all) — neither is a real Triton inference endpoint; see
     * @federis/contracts's triton-protocol.ts for why.
     */
    url: string;
    timeoutMs: number;
    apiKey?: string;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();

  try {
    // Real Triton v2 `/infer` request body — see triton-protocol.ts's doc
    // comment for what this replaced (a flat, non-standard
    // `{model_name, text_input, parameters}` body that a real Triton server
    // does not accept at this endpoint).
    const requestBody = buildTritonInferRequestBody({
      ...buildTritonPrompt(input),
      ...tritonJsonSchemaFor(input, approvedModel),
      temperature: temperatureFor(input),
      ...tritonMaxTokensFor(input)
    });
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    if (!response.ok) {
      throw await failTritonCall(input, response, startedAt);
    }

    const payload = (await response.json()) as unknown;
    const answer = parseTextOutput(payload, [
      "text_output",
      "generated_text",
      "output",
      "OUTPUT_0",
      "text",
      "answer"
    ]);

    if (!answer) {
      throw new Error("Triton upstream returned an empty generation");
    }

    const usage = usageFromTritonPayload(payload);
    const durationMs = performance.now() - startedAt;
    logTritonSuccess(input, response, durationMs, usage);

    return InferenceFabricResponseSchema.parse({
      provider: "triton-gateway",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via Triton HTTP upstream.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`
      ],
      latencyMs: Math.round(durationMs),
      degraded: false,
      usage
    });
  } finally {
    clearTimeout(timeout);
  }
};

export const callTritonStream = async function* (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    fetcher: typeof fetch;
    /** Aborts the upstream call, e.g. when the client has disconnected. */
    signal?: AbortSignal;
  }
): AsyncGenerator<{ type: "token"; token: string } | { type: "done"; result: InferenceFabricResponse }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs * 2);
  const onCallerAbort = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const startedAt = performance.now();

  try {
    const requestBody = buildTritonInferRequestBody({
      ...buildTritonPrompt(input),
      ...tritonJsonSchemaFor(input, approvedModel),
      temperature: temperatureFor(input),
      ...tritonMaxTokensFor(input),
      stream: true
    });

    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    if (!response.ok) {
      throw await failTritonCall(input, response, startedAt);
    }

    const contentType = response.headers.get("content-type") ?? "";
    let answer = "";
    let usage: InferenceUsage | undefined;

    // Real SSE streaming response
    if (contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data) as unknown;
            const token = parseTextOutput(parsed, [
              "text_output",
              "generated_text",
              "output",
              "OUTPUT_0",
              "text",
              "delta"
            ]);
            if (token) {
              answer += token;
              yield { type: "token", token };
            }
          } catch {
            // skip malformed chunk
          }
        }
      }
    } else {
      // Buffered JSON response from standard /infer — stream progressively
      const payload = (await response.json()) as unknown;
      usage = usageFromTritonPayload(payload);
      answer =
        parseTextOutput(payload, [
          "text_output",
          "generated_text",
          "output",
          "OUTPUT_0",
          "text",
          "answer"
        ]) ?? "";

      if (!answer) {
        throw new Error("Triton upstream returned an empty generation");
      }

      // Stream tokens progressively so caller receives token events
      const tokens = answer.match(/\S+\s*|\s+/g) ?? [answer];
      for (const token of tokens) {
        yield { type: "token", token };
      }
    }

    if (!answer.trim()) {
      throw new Error("Triton upstream returned an empty generation");
    }

    const durationMs = performance.now() - startedAt;
    logTritonSuccess(input, response, durationMs, usage);
    yield {
      type: "done",
      result: InferenceFabricResponseSchema.parse({
        provider: "triton-gateway",
        model: input.requestedModel,
        answer: answer.trim(),
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: [
          "Served by the Federis AI inference gateway via Triton HTTP upstream (streaming).",
          `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`
        ],
        latencyMs: Math.round(durationMs),
        degraded: false,
        // Only real upstream-reported usage; absent means callers estimate.
        usage
      })
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
};

export const callRayServe = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: approvedModel.providerModelId,
        prompt: buildGatewayPrompt(input),
        question: input.question,
        evidence: input.retrieval.citations
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`Ray Serve upstream responded with status ${response.status}`);
    }

    const payload = (await response.json()) as unknown;
    const answer = parseTextOutput(payload, ["answer", "text", "output"]);

    if (!answer) {
      throw new Error("Ray Serve upstream returned an empty generation");
    }

    return InferenceFabricResponseSchema.parse({
      provider: "ray-serve-gateway",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via Ray Serve upstream.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`
      ],
      latencyMs: Math.min(options.timeoutMs, 30_000),
      degraded: false,
      usage: usageFromRayServePayload(payload)
    });
  } finally {
    clearTimeout(timeout);
  }
};

export const callNvidiaNim = async (
  input: InferenceFabricRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    fetcher: typeof fetch;
  }
): Promise<InferenceFabricResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: approvedModel.providerModelId,
        messages: openAiMessagesFor(input, buildGatewayMessages(input)),
        ...responseFormatFor(input),
        ...chatTemplateKwargsFor(input),
        temperature: temperatureFor(input),
        ...openAiSamplingFields(input),
        ...openAiToolFields(input)
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`NVIDIA NIM upstream responded with status ${response.status}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    const answer = payload.choices?.[0]?.message?.content?.trim();

    if (!answer) {
      throw new Error("NVIDIA NIM upstream returned an empty completion");
    }

    return InferenceFabricResponseSchema.parse({
      provider: "nvidia-nim-gateway",
      model: input.requestedModel,
      answer,
      confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
      citations: input.retrieval.citations,
      notes: [
        "Served by the Federis AI inference gateway via NVIDIA NIM upstream.",
        `Admitted model ${approvedModel.id} -> ${approvedModel.providerModelId}.`,
        `Completion tokens: ${payload.usage?.completion_tokens ?? 0}.`
      ],
      latencyMs: Math.min(options.timeoutMs, 30_000),
      degraded: false,
      usage: usageFromOpenAiCompatiblePayload(payload.usage)
    });
  } finally {
    clearTimeout(timeout);
  }
};

// POST /v1/embeddings against a vLLM deployment launched with `--task
// embed` (see model-deployment-provider.ts). Genuinely distinct wire shape
// from callVllm above: request carries `input` (text, not chat messages),
// response carries `data: [{embedding, index}]` vectors, not a `choices`
// completion — so this doesn't reuse buildVllmPrompt or the
// InferenceFabricRequest/Response contract at all, only the same
// OpenAI-compatible upstream and Bearer-auth convention.
export const callVllmEmbedding = async (
  input: EmbeddingsRequest,
  approvedModel: ApprovedModelRecord,
  options: {
    url: string;
    timeoutMs: number;
    apiKey?: string;
    // See callVllm's own doc comment on this same option — an external_openai
    // embedding target (e.g. Azure AI Foundry/Azure OpenAI's
    // text-embedding-3-small) needs its per-model apiKey sent as a literal
    // `api-key` header, not `Authorization: Bearer`; Azure 401s on the
    // latter for a raw resource key. Previously this option didn't exist
    // here at all, so every external_openai embedding target silently used
    // the shared gateway-wide key as a Bearer token regardless of what the
    // model itself required — the same class of gap callVllm's own comment
    // describes and fixes for chat completions, just never mirrored here.
    apiKeyHeaderStyle?: "bearer" | "api-key";
    fetcher: typeof fetch;
  }
): Promise<EmbeddingsResponse> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();

  try {
    const response = await options.fetcher(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey
          ? options.apiKeyHeaderStyle === "api-key"
            ? { "api-key": options.apiKey }
            : { authorization: `Bearer ${options.apiKey}` }
          : {})
      },
      body: JSON.stringify({
        model: approvedModel.providerModelId,
        input: input.input
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const error = upstreamErrorFromResponse("vLLM embeddings", response);
      logInferenceCallOutcome({
        provider: "vllm-compatible-gateway-embeddings",
        model: input.requestedModel,
        outcome: "failure",
        durationMs: performance.now() - startedAt,
        status: error.status,
        rateLimited: error.rateLimited,
        retryAfterMs: error.retryAfterMs,
        remainingRequests: error.remainingRequests,
        remainingTokens: error.remainingTokens
      });
      throw error;
    }

    const payload = (await response.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    const data = (payload.data ?? [])
      .filter((entry): entry is { embedding: number[]; index?: number } => Array.isArray(entry.embedding))
      .map((entry, fallbackIndex) => ({
        index: entry.index ?? fallbackIndex,
        embedding: entry.embedding
      }));

    if (data.length === 0) {
      throw new Error("vLLM embeddings upstream returned no vectors");
    }

    const durationMs = performance.now() - startedAt;
    logInferenceCallOutcome({
      provider: "vllm-compatible-gateway-embeddings",
      model: input.requestedModel,
      outcome: "success",
      durationMs,
      status: response.status,
      promptTokens: payload.usage?.prompt_tokens
    });

    return EmbeddingsResponseSchema.parse({
      provider: "vllm-compatible-gateway-embeddings",
      model: input.requestedModel,
      data,
      ...(payload.usage
        ? {
            usage: {
              promptTokens: payload.usage.prompt_tokens ?? 0,
              totalTokens: payload.usage.total_tokens ?? payload.usage.prompt_tokens ?? 0
            }
          }
        : {}),
      latencyMs: Math.round(durationMs)
    });
  } finally {
    clearTimeout(timeout);
  }
};

export const loadTritonModel = async (
  modelName: string,
  options: {
    baseUrl: string;
    timeoutMs: number;
    apiKey?: string | undefined;
    fetcher: typeof fetch;
  }
): Promise<void> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const url = `${options.baseUrl}/v2/repository/models/${modelName}/load`;
    const response = await options.fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`Triton load model failed with status ${response.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
};

export const unloadTritonModel = async (
  modelName: string,
  options: {
    baseUrl: string;
    timeoutMs: number;
    apiKey?: string | undefined;
    fetcher: typeof fetch;
  }
): Promise<void> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const url = `${options.baseUrl}/v2/repository/models/${modelName}/unload`;
    const response = await options.fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {})
      },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`Triton unload model failed with status ${response.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
};
