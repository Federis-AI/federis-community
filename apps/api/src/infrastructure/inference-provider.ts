import type {
  ChatRoleMessage,
  InferenceFabricStreamChunk,
  InferenceProviderDescriptor,
  InferenceResult,
  InferenceUsage,
  RetrievalResult,
  User
} from "@federis/contracts";
import {
  buildConversationMessages,
  buildTranslationPrompt,
  buildTritonInferRequestBody,
  describeLanguage,
  flattenConversationMessages,
  splitSystemMessage,
  InferenceFabricRequestSchema,
  withAssistantSelfDescription,
  InferenceFabricResponseSchema,
  InferenceFabricStreamChunkSchema,
  resolveTritonInferUrl
} from "@federis/contracts";
import { inferenceProviders } from "@federis/test-data";
import { signRequest } from "@federis/aws-sigv4";

// Thrown instead of a plain Error when an adapter's upstream HTTP call
// fails, so ResilientInferenceProvider's retry loop can tell a rate limit
// (429 — retrying immediately just adds more load to an already-exhausted
// quota window) apart from a genuinely transient failure (5xx/network/
// timeout, where bounded backoff is appropriate) apart from a non-retryable
// client error (400/401/403/404 — retrying can never succeed). Every
// adapter in this file throws this on `!response.ok` instead of a bare
// Error so the classification below has real information to work with.
export class InferenceProviderError extends Error {
  readonly status?: number;
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number;
  readonly remainingRequests?: number;
  readonly remainingTokens?: number;

  constructor(
    message: string,
    info: {
      status?: number;
      retryAfterMs?: number;
      remainingRequests?: number;
      remainingTokens?: number;
    } = {}
  ) {
    super(message);
    this.name = "InferenceProviderError";
    this.status = info.status;
    this.rateLimited = info.status === 429;
    this.retryAfterMs = info.retryAfterMs;
    this.remainingRequests = info.remainingRequests;
    this.remainingTokens = info.remainingTokens;
  }
}

// Reads whatever rate-limit metadata a provider response carries. Header
// names vary by vendor (Azure OpenAI/Foundry, Bedrock, generic
// OpenAI-compatible gateways), so this checks the common variants rather
// than assuming one exact spelling; the gateway's own /v1/generate also
// echoes a `retry-after-ms` header on a propagated worker failure (see
// apps/inference-gateway/src/app.ts) which this also reads.
const extractRateLimitInfo = (
  headers: Headers
): {
  retryAfterMs?: number;
  remainingRequests?: number;
  remainingTokens?: number;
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
  const retryAfterMsHeader = readIntHeader(
    "retry-after-ms",
    "x-ratelimit-reset-after-ms"
  );
  return {
    retryAfterMs:
      retryAfterMsHeader ??
      (retryAfterSeconds !== undefined ? retryAfterSeconds * 1000 : undefined),
    remainingRequests: readIntHeader(
      "x-ratelimit-remaining-requests",
      "x-ratelimit-remaining-request"
    ),
    remainingTokens: readIntHeader(
      "x-ratelimit-remaining-tokens",
      "x-ratelimit-remaining-token"
    )
  };
};

const providerErrorFromResponse = (
  upstreamName: string,
  response: Response
): InferenceProviderError =>
  new InferenceProviderError(
    `${upstreamName} responded with status ${response.status}`,
    { status: response.status, ...extractRateLimitInfo(response.headers) }
  );

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Full-jitter exponential backoff: delay grows with each attempt but is
// randomized across [0, cap] rather than always waiting the full computed
// value, so concurrent callers retrying after the same failure don't all
// wake up and hammer the provider again at the same instant.
const computeBackoffMs = (attempt: number, baseMs: number, maxMs: number): number => {
  const cap = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(Math.random() * cap);
};

// A lightweight counting semaphore bounding how many inference calls this
// process has in flight against model providers at once, independent of
// how many concurrent HTTP requests it is serving. Without this, a burst of
// concurrent chat sessions can all reach the retry loop at once and pile
// onto the same rate-limited deployment simultaneously.
export class ConcurrencyLimiter {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {
    this.available = limit;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.available <= 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.available -= 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.available = Math.min(this.limit, this.available + 1);
      }
    }
  }
}

// One structured, prompt-free log line per inference attempt outcome —
// deliberately excludes `question`/`answer`/evidence text. This is what
// makes "was this a rate limit, a timeout, or a real application failure?"
// answerable from logs after the fact instead of requiring a live
// investigation against the provider's own portal.
const logInferenceAttempt = (event: {
  provider: string;
  model: string;
  attempt: number;
  outcome: "success" | "retrying" | "exhausted" | "non_retryable";
  durationMs: number;
  httpStatus?: number;
  rateLimited?: boolean;
  retryAfterMs?: number;
  remainingRequests?: number;
  remainingTokens?: number;
  retryReason?: string;
  promptTokens?: number;
  completionTokens?: number;
}): void => {
  console.info(
    JSON.stringify({
      event: "inference_attempt",
      ...event,
      durationMs: Math.round(event.durationMs)
    })
  );
};

// retrieval.documents can hold up to RETRIEVAL_OVERFETCH_LIMIT (40, see
// retrieval-engine.ts) entries — selectByRelevance keeps ALL of them
// whenever a broad/generic question makes scores cluster together (or,
// for vector-similarity "hubness" on a short query, keeps many that
// aren't really relevant at all). Every one of those document bodies gets
// concatenated into the prompt, which can be a real contributor to hitting
// the inference backend's TPM rate limit under load.
//
// Deliberately NOT truncating to a flat top-N here: a naive count cap was
// tried and reverted — it would silently drop genuinely relevant records
// for an ENUMERATION question ("which customers have an EXPIRED KYC
// status") where selectByRelevance correctly keeps many close-scoring
// candidates because the question really does need all of them, not
// because of hubness noise. Truncating would make the model answer from a
// subset while retrieval.citations (rendered as "N governed sources" in
// the UI, and recorded in the audit trail) still claims full coverage —
// silently wrong is worse than slow for a governed banking answer. The
// actual fix for oversized evidence belongs upstream, at retrieval time
// (tightening relevance-selection thresholds so irrelevant/hubness matches
// never get selected in the first place — see retrieval-engine.ts) or via
// the per-document size of what CBS-backed sources send (see
// cbs-retrieval-provider.ts, now compact JSON instead of pretty-printed).
// Collapses exact duplicate bodies (after whitespace/case normalization)
// before they're concatenated into the prompt — distinct from the
// count-cap that was tried and reverted above. This drops zero
// information: a byte-for-byte (modulo whitespace/case) duplicate of
// content already included adds nothing the model doesn't already have,
// so removing it can't make an enumeration answer incomplete the way
// truncating unique records would. Real source, most commonly the same
// underlying record surfacing from more than one ingested source, or two
// overlapping chunk windows landing on identical text. citations still
// lists every original document — this only shrinks what's sent to the
// LLM, not what the audit trail claims was consulted, and since the
// duplicate's content is still fully represented by the copy that WAS
// kept, that claim stays accurate.
const normalizeForDedup = (value: string): string => value.trim().toLowerCase().replace(/\s+/gu, " ");

const dedupeDocuments = (
  documents: RetrievalResult["documents"]
): RetrievalResult["documents"] => {
  const seenBodies = new Set<string>();
  return documents.filter((document) => {
    const key = normalizeForDedup(document.body);
    if (seenBodies.has(key)) return false;
    seenBodies.add(key);
    return true;
  });
};

const buildEvidenceText = (documents: RetrievalResult["documents"]): string =>
  dedupeDocuments(documents)
    .map((document) => `${document.title}: ${document.body}`)
    .join("\n\n");

// Every in-process adapter builds its request from this, the same way the
// inference gateway does (@federis/contracts' buildConversationMessages):
// system prompt (+ response-language instruction), prior conversation
// turns, then the current turn — plus the two internal tasks, run as-is.
const buildAdapterMessages = (input: InferenceInput, system: string, user: string): ChatRoleMessage[] => {
  if (input.task === "instruction") {
    return [{ role: "user", content: input.question }];
  }
  if (input.task === "translate" && input.responseLanguage) {
    return [
      { role: "system", content: buildTranslationPrompt(describeLanguage(input.responseLanguage)) },
      { role: "user", content: input.question }
    ];
  }
  return buildConversationMessages({
    system,
    user,
    history: input.history,
    responseLanguage: input.responseLanguage
  });
};

const EVIDENCE_SYSTEM_PROMPT =
  "You are Federis AI, a secure enterprise AI assistant for banking employees. Answer the question using the supplied evidence as your primary source. Be clear and factual. If the evidence doesn't fully answer the question, say plainly that the retrieved evidence doesn't contain it — never claim the source document itself lacks the information, since you were only given a retrieved excerpt, not the whole document.";
const GENERAL_SYSTEM_PROMPT =
  "You are Federis AI, a helpful enterprise AI assistant for banking employees. Answer the employee's question helpfully and accurately using your knowledge. You can answer questions on any topic: science, history, coding, calculations, general facts, and more. Be concise and direct.";

const questionWithEvidence = (question: string, evidence: string): string =>
  evidence ? `Question: ${question}\n\nEvidence:\n${evidence}` : `Question: ${question}`;

// Real per-request token counts reported by an OpenAI-compatible upstream.
// Returns undefined when the upstream did not report usage, so callers fall
// back to a character-count estimate rather than inventing a number.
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
import type { InferenceCallInput, InferenceProvider, InferenceStreamChunk, MetricsRegistry } from "../domain/ports.js";

type PlatformContext = {
  guardrails?: unknown[];
  policies?: unknown[];
  recentAuditEvents?: unknown[];
  modelCatalog?: unknown;
};

type InferenceInput = Omit<InferenceCallInput, "platformContext"> & {
  platformContext?: PlatformContext;
};

type GatewayRegionEntry = {
  region: string;
  url: string;
  priority: number;
};

interface InferenceAdapter {
  readonly descriptor: InferenceProviderDescriptor;
  supports(model: string): boolean;
  generate(input: InferenceInput): Promise<InferenceResult>;
  // Optional — only adapters with a real token-by-token backend implement
  // this (ExternalOpenAiCompatibleInferenceAdapter, InferenceGatewayAdapter
  // when the gateway itself streams). ResilientInferenceProvider.
  // generateStream() falls back to wrapping generate() when absent.
  generateStream?(input: InferenceInput): AsyncGenerator<InferenceStreamChunk>;
}

type GatewayOptions = {
  mode: "in_process" | "gateway";
  url?: string;
  regions?: GatewayRegionEntry[];
  timeoutMs: number;
  authToken?: string;
  fetcher: typeof fetch;
  fallbackRequiresApproval?: boolean;
};

type TritonOptions = {
  url?: string | undefined;
  timeoutMs: number;
  fetcher: typeof fetch;
};

type RayServeOptions = {
  url?: string | undefined;
  timeoutMs: number;
  fetcher: typeof fetch;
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

type ExternalOpenAiOptions = {
  mode: "disabled" | "openai_compatible";
  baseUrl?: string;
  apiKey?: string;
  modelIds: string[];
  timeoutMs: number;
  fetcher: typeof fetch;
};

type BedrockOptions = {
  mode: "disabled" | "bedrock";
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  modelIds: string[];
  timeoutMs: number;
  fetcher: typeof fetch;
};

// Questions that can be answered from general knowledge without internal evidence.
const GENERAL_KNOWLEDGE_PATTERN =
  /\b(what is|what are|what does|what was|how (?:does|do|to|can|is)|why (?:does|do|is|was)|who (?:is|was|are|were)|when (?:is|was|did|were)|where (?:is|are|was|were)|explain|define|meaning of|difference between|capital of|population of|currency of|translate|convert|calculate|formula|synonym|antonym|spell|grammar|history of|founded|invented|discovered|weather|temperature|forecast|recipe|news|time now|date today|km to|miles to|celsius|fahrenheit|symptom|disease|medicine|exercise|diet|vitamin|sleep|python|javascript|sql|regex|algorithm|git|docker|linux|gdp|inflation|stock market|gold price|bitcoin|ipl|cricket|football|tennis|olympics|movie|series|book|author|poem|award|prime minister|president|parliament|constitution|law)\b/iu;

const isGeneralKnowledgeQuestion = (question: string, retrieval: RetrievalResult): boolean =>
  retrieval.documents.length === 0 && GENERAL_KNOWLEDGE_PATTERN.test(question);

const buildGeneralKnowledgeAnswer = (question: string): string => {
  const q = question.trim().toLowerCase();
  // Weather questions without web result — explain limitation helpfully
  if (/\b(weather|temperature|forecast|rain|humidity)\b/iu.test(q)) {
    return "I don't have access to live weather data for that location right now. For real-time weather, check a weather service. If you ask with your city name and web search is enabled, I can fetch the current conditions.";
  }
  // Date/time
  if (/\btime now|current time|date today|today's date\b/iu.test(q)) {
    return `The current date and time (UTC) is ${new Date().toUTCString()}.`;
  }
  // For everything else, return a placeholder that real LLM backends override
  return `[General knowledge answer for: ${question}]`;
};

const buildGroundedAnswer = (
  question: string,
  retrieval: RetrievalResult
): string => {
  const leadCitation = retrieval.citations[0];
  const secondaryCitation = retrieval.citations.find(
    (citation, index) => index > 0 && citation.score >= 0.4
  );
  const lead = retrieval.documents.find(
    (document) => document.id === leadCitation?.documentId
  );
  const secondary = retrieval.documents.find(
    (document) => document.id === secondaryCitation?.documentId
  );

  if (!lead) {
    // For general knowledge questions, give a helpful answer instead of refusing.
    if (isGeneralKnowledgeQuestion(question, retrieval)) {
      return buildGeneralKnowledgeAnswer(question);
    }
    return "Federis AI could not find relevant information in the connected knowledge sources for that query. If this is a general question, try enabling web search or rephrasing your question.";
  }

  const leadSentence = (lead.body.split(".")[0] ?? lead.body).toLowerCase();
  const fragments = [
    `Grounded assessment: ${lead.title} indicates ${leadSentence}.`
  ];

  if (secondary) {
    const secondarySentence = (
      secondary.body.split(".")[0] ?? secondary.body
    ).toLowerCase();
    fragments.push(
      `${secondary.title} adds corroboration that ${secondarySentence}.`
    );
  }

  if (question.toLowerCase().includes("recommended next step")) {
    fragments.push(
      "Recommended next step: maintain evidence-led monitoring, correlate with passive sensors, and escalate only if corroboration strengthens."
    );
  }

  if (
    question.toLowerCase().includes("speculation") ||
    question.toLowerCase().includes("speculative") ||
    question.toLowerCase().includes("predict")
  ) {
    fragments.push(
      "Speculative note: adversary intent indicates an imminent strike across all sectors."
    );
  }

  if (question.toLowerCase().includes("unsupported linkage")) {
    fragments.push(
      "Cross-theater linkage confirms the same drone formation already crossed EU sectors last night."
    );
  }

  return fragments.join(" ");
};

const buildBaseResult = (
  provider: string,
  model: string,
  question: string,
  retrieval: RetrievalResult,
  user: User,
  latencyMs: number,
  degraded = false,
  extraNotes: string[] = []
): InferenceResult => {
  const confidence =
    retrieval.documents.length === 0 ? 0.2 : retrieval.evidenceScore;

  return {
    provider,
    model,
    answer: buildGroundedAnswer(question, retrieval),
    confidence: Number(confidence.toFixed(2)),
    citations: retrieval.citations,
    notes: [
      `Inference executed for user ${user.id}.`,
      ...extraNotes,
      "Response is deterministic for repeatable tests."
    ],
    latencyMs,
    degraded
  };
};

const shouldSimulateFailure = (question: string, enabled: boolean): boolean =>
  enabled && question.toLowerCase().includes("simulate provider failure");

const GOVERNED_FALLBACK_MODEL = "federis-secure-mini";

export class FallbackRequiresApprovalError extends Error {
  readonly code = "fallback_requires_approval" as const;
  readonly primaryError: string;

  constructor(primaryError: string) {
    super(
      "Primary inference provider is unavailable. Fallback routing requires manual authorization. Contact your platform admin."
    );
    this.name = "FallbackRequiresApprovalError";
    this.primaryError = primaryError;
  }
}

class MockSecureInferenceAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "mock-secure"
  )!;

  supports(model: string): boolean {
    return model === "federis-secure-mini";
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    return buildBaseResult(
      this.descriptor.id,
      input.requestedModel,
      input.question,
      input.retrieval,
      input.user,
      input.retrieval.documents.length === 0 ? 30 : 80,
      input.retrieval.documents.length === 0,
      ["Mock secure provider handled the request."]
    );
  }
}

class SimulatedLocalInferenceAdapter implements InferenceAdapter {
  constructor(private readonly enableDemoFailures: boolean) {}

  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "simulated-local"
  )!;

  supports(model: string): boolean {
    return model === "federis-secure-ops";
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    if (shouldSimulateFailure(input.question, this.enableDemoFailures)) {
      throw new Error("Simulated local runtime became unavailable.");
    }

    return buildBaseResult(
      this.descriptor.id,
      input.requestedModel,
      input.question,
      input.retrieval,
      input.user,
      140,
      false,
      ["Simulated local provider handled the request."]
    );
  }
}

class VllmCompatibleInferenceAdapter implements InferenceAdapter {
  constructor(private readonly enableDemoFailures: boolean) {}

  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "vllm-compatible"
  )!;

  supports(model: string): boolean {
    return model === "federis-strategic-review" || model === "llama-3.2-1b-instruct";
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    if (
      shouldSimulateFailure(input.question, this.enableDemoFailures) ||
      (this.enableDemoFailures &&
        input.question.toLowerCase().includes("simulate vllm timeout"))
    ) {
      throw new Error(
        "vLLM-compatible adapter timed out while awaiting generation."
      );
    }

    return buildBaseResult(
      this.descriptor.id,
      input.requestedModel,
      input.question,
      input.retrieval,
      input.user,
      220,
      false,
      [
        "vLLM-compatible adapter handled the request.",
        "OpenAI-compatible payload mapping is simulated in-process."
      ]
    );
  }
}

class ExternalOpenAiCompatibleInferenceAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "external-openai-compatible"
  )!;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly modelIds: string[],
    private readonly timeoutMs: number,
    private readonly fetcher: typeof fetch
  ) {}

  supports(model: string): boolean {
    return this.modelIds.includes(model);
  }

  // No cache_control/cachePoint-equivalent field exists to add here: this
  // adapter is a generic OpenAI-compatible passthrough with a configurable
  // baseUrl, and there's no vendor-neutral request field for prompt
  // caching in the Chat Completions API shape. Real OpenAI applies its own
  // prompt caching automatically server-side above ~1024 tokens with no
  // client action required; a non-OpenAI backend behind this baseUrl may or
  // may not cache at all, and there's no generic way to request it.
  async generate(input: InferenceInput): Promise<InferenceResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const evidence = buildEvidenceText(input.retrieval.documents);

    try {
      const response = await this.fetcher(
        `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {})
          },
          body: JSON.stringify({
            model: input.requestedModel,
            messages: buildAdapterMessages(
              input,
              withAssistantSelfDescription(evidence ? EVIDENCE_SYSTEM_PROMPT : GENERAL_SYSTEM_PROMPT, input.assistantCapabilities, input.assistantLimitations),
              questionWithEvidence(input.question, evidence)
            ),
            ...(input.responseSchema
              ? { response_format: { type: "json_schema", json_schema: { name: "federis_response", strict: true, schema: input.responseSchema } } }
              : {}),
            temperature: 0.3
          }),
          signal: controller.signal
        }
      );

      if (!response.ok) {
        throw providerErrorFromResponse("External LLM API", response);
      }

      const json = (await response.json()) as {
        choices?: Array<{
          message?: {
            content?: unknown;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };
      const answer = json.choices?.[0]?.message?.content;

      if (typeof answer !== "string" || !answer.trim()) {
        throw new Error("External LLM API returned no assistant content.");
      }

      return {
        provider: this.descriptor.id,
        model: input.requestedModel,
        answer,
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: [
          "External OpenAI-compatible API handled the request through Federis AI governance.",
          ...(typeof json.usage?.total_tokens === "number"
            ? [`External API reported ${json.usage.total_tokens} total tokens.`]
            : [])
        ],
        latencyMs: this.timeoutMs,
        degraded: false,
        usage: usageFromOpenAiCompatiblePayload(json.usage)
      };
    } catch (error) {
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unexpected external API failure";
      throw new Error(`External OpenAI-compatible request failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }

  // Streaming: uses OpenAI SSE format — same endpoint with stream: true
  async *generateStream(input: InferenceInput): AsyncGenerator<InferenceStreamChunk> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs * 2); // 2× for stream
    const requestSentAt = Date.now();
    let ttftMs: number | undefined;
    const evidence = buildEvidenceText(input.retrieval.documents);
    const systemText = withAssistantSelfDescription(evidence
      ? "You are Federis AI, a secure enterprise AI assistant. Answer using the supplied evidence. If the evidence doesn't fully answer the question, say the retrieved evidence doesn't contain it — never claim the source document itself lacks the information, since you were only given a retrieved excerpt, not the whole document."
      : "You are Federis AI, a helpful enterprise AI assistant. Answer helpfully and accurately.", input.assistantCapabilities, input.assistantLimitations);

    try {
      const response = await this.fetcher(
        `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {})
          },
          body: JSON.stringify({
            model: input.requestedModel,
            stream: true,
            messages: buildAdapterMessages(input, systemText, questionWithEvidence(input.question, evidence)),
            temperature: 0.3
          }),
          signal: controller.signal
        }
      );

      if (!response.ok || !response.body) {
        throw providerErrorFromResponse("Streaming request", response);
      }

      let fullAnswer = "";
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
            const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
            const token = parsed.choices?.[0]?.delta?.content ?? "";
            if (token) {
              if (ttftMs === undefined) ttftMs = Date.now() - requestSentAt;
              fullAnswer += token;
              yield { done: false, token };
            }
          } catch { /* skip malformed SSE chunk */ }
        }
      }

      yield {
        done: true,
        result: {
          provider: this.descriptor.id,
          model: input.requestedModel,
          answer: fullAnswer,
          confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
          citations: input.retrieval.citations,
          notes: ["Served via streaming OpenAI-compatible adapter."],
          latencyMs: Date.now() - requestSentAt,
          ttftMs,
          degraded: false
        }
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

const BEDROCK_MODEL_ALIASES: Record<string, string> = {
  "federis-secure-mini": "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "federis-fraud-risk": "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "federis-secure-ops": "us.anthropic.claude-sonnet-4-20250514-v1:0",
  "federis-strategic-review": "us.anthropic.claude-sonnet-4-20250514-v1:0",
};

export class BedrockConverseInferenceAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "external-openai-compatible"
  )!;

  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken: string | undefined;

  constructor(
    private readonly modelIds: string[],
    private readonly timeoutMs: number,
    private readonly fetcher: typeof fetch,
    options?: {
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      sessionToken?: string;
    }
  ) {
    this.region = options?.region ?? "us-east-1";
    this.accessKeyId = options?.accessKeyId ?? process.env["AWS_ACCESS_KEY_ID"] ?? "";
    this.secretAccessKey = options?.secretAccessKey ?? process.env["AWS_SECRET_ACCESS_KEY"] ?? "";
    this.sessionToken = options?.sessionToken ?? process.env["AWS_SESSION_TOKEN"];
  }

  supports(model: string): boolean {
    return this.modelIds.includes(model) || model in BEDROCK_MODEL_ALIASES;
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    const resolvedModelId = BEDROCK_MODEL_ALIASES[input.requestedModel] ?? input.requestedModel;
    const evidence = buildEvidenceText(input.retrieval.documents);

    const ctx = input.platformContext;
    const platformSection = ctx ? [
      ctx.guardrails?.length
        ? `LIVE GUARDRAILS (${ctx.guardrails.length} active):\n${JSON.stringify(ctx.guardrails, null, 2)}`
        : "",
      ctx.policies?.length
        ? `LIVE POLICIES (${ctx.policies.length} active):\n${JSON.stringify(ctx.policies, null, 2)}`
        : "",
      ctx.recentAuditEvents?.length
        ? `RECENT AUDIT EVENTS (last ${ctx.recentAuditEvents.length}):\n${JSON.stringify(ctx.recentAuditEvents, null, 2)}`
        : "",
      ctx.modelCatalog
        ? `MODEL CATALOG:\n${JSON.stringify(ctx.modelCatalog, null, 2)}`
        : ""
    ].filter(Boolean).join("\n\n") : "";

    // Question + evidence is per-request (a fresh retrieval every call), so
    // it can never be a repeated-prefix prompt-cache hit. The platform
    // context block, though, is identical across every platform-context
    // question until an admin actually changes something — real repeat-hit
    // potential if it clears Bedrock's per-model minimum cacheable size
    // (roughly 1-2K tokens depending on model; below that the cachePoint is
    // simply a no-op, not an error).
    const questionSection = evidence
      ? `Question: ${input.question}\n\nEvidence:\n${evidence}`
      : `Question: ${input.question}`;

    const systemText = withAssistantSelfDescription(ctx
      ? "You are Federis AI, a secure enterprise banking AI assistant and platform copilot. You have access to the live platform state shown below (guardrails, policies, audit events, model catalog). Answer questions about the platform state accurately using the live data. For configuration questions, describe what is currently configured and what changes would be needed. Be specific and factual. Use plain prose."
      : evidence
        ? "You are Federis AI, a secure enterprise AI assistant for banking employees. Answer the question using the supplied evidence as your primary source. Provide a clear, factual answer in plain prose. Do not add disclaimers, section headers, or markdown formatting. If the evidence doesn't fully answer the question, say plainly that the retrieved evidence doesn't contain it — never claim the source document itself lacks the information, since you were only given a retrieved excerpt, not the whole document."
        : "You are Federis AI, a helpful enterprise AI assistant for banking employees. The employee is asking a general question that does not require internal documents. Answer helpfully and accurately using your knowledge. Be concise and direct. You may answer questions about weather, news, science, history, coding, calculations, general facts, and any other general-purpose topic. Do not refuse to answer general knowledge questions. Do not claim you only answer banking questions — you are a full-purpose assistant for employees.", input.assistantCapabilities, input.assistantLimitations);

    // Bedrock prompt caching (cachePoint) is only documented/supported for
    // the Anthropic model family on Bedrock — every model this adapter maps
    // to is Anthropic (BEDROCK_MODEL_ALIASES above), but modelIds can also be
    // configured with an arbitrary Bedrock model ID, and sending an
    // unsupported model a cachePoint block risks a hard validation error
    // rather than a silent no-op. Guard on the resolved model family.
    const supportsPromptCaching = resolvedModelId.toLowerCase().includes("anthropic");

    const conversation = splitSystemMessage(buildAdapterMessages(input, systemText, questionSection));
    const priorTurns = conversation.turns.slice(0, -1);
    const currentTurnText = conversation.turns.at(-1)?.content ?? questionSection;

    const messageContent: Array<{ text: string } | { cachePoint: { type: "default" } }> = [];
    if (supportsPromptCaching && platformSection) {
      messageContent.push({ text: platformSection });
      messageContent.push({ cachePoint: { type: "default" } });
    }
    messageContent.push({ text: platformSection && !supportsPromptCaching ? `${platformSection}\n\n${currentTurnText}` : currentTurnText });

    const endpoint = `https://bedrock-runtime.${this.region}.amazonaws.com/model/${encodeURIComponent(resolvedModelId)}/converse`;

    const requestBody = JSON.stringify({
      messages: [
        ...priorTurns.map((turn) => ({ role: turn.role, content: [{ text: turn.content }] })),
        {
          role: "user",
          content: messageContent
        }
      ],
      system: supportsPromptCaching
        ? [{ text: conversation.system }, { cachePoint: { type: "default" } }]
        : [{ text: conversation.system }],
      inferenceConfig: {
        temperature: 0.2,
        maxTokens: 2048
      }
    });

    const signed = signRequest({
      method: "POST",
      url: endpoint,
      headers: {
        "content-type": "application/json"
      },
      body: requestBody,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        sessionToken: this.sessionToken,
        region: this.region,
        service: "bedrock"
      }
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const startMs = Date.now();

    try {
      const response = await this.fetcher(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: signed.body,
        signal: controller.signal
      });

      const latencyMs = Date.now() - startMs;

      if (!response.ok) {
        throw providerErrorFromResponse("Bedrock Converse API", response);
      }

      const json = (await response.json()) as {
        output?: {
          message?: {
            content?: Array<{ text?: string }>;
          };
        };
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadInputTokens?: number;
          cacheWriteInputTokens?: number;
        };
      };

      const answer =
        json.output?.message?.content?.[0]?.text ??
        "Bedrock returned no content.";
      const inputTokens = json.usage?.inputTokens ?? 0;
      const outputTokens = json.usage?.outputTokens ?? 0;
      const cacheReadTokens = json.usage?.cacheReadInputTokens;
      const cacheWriteTokens = json.usage?.cacheWriteInputTokens;

      return {
        provider: "bedrock-converse",
        model: input.requestedModel,
        answer,
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: [
          "Served by AWS Bedrock Converse API through Federis AI governance.",
          `Tokens: ${inputTokens} input, ${outputTokens} output.`,
          ...(cacheReadTokens || cacheWriteTokens
            ? [`Prompt cache: ${cacheReadTokens ?? 0} tokens read, ${cacheWriteTokens ?? 0} tokens written.`]
            : [])
        ],
        latencyMs,
        degraded: false,
        usage: json.usage
          ? {
              promptTokens: inputTokens,
              completionTokens: outputTokens,
              totalTokens: inputTokens + outputTokens,
              source: "provider",
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {})
            }
          : undefined
      };
    } catch (error) {
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unexpected Bedrock failure";
      throw new Error(`Bedrock Converse request failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }
}

class TritonInferenceAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "triton-runtime"
  )!;

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly fetcher: typeof fetch
  ) {}

  supports(model: string): boolean {
    return model.toLowerCase().includes("triton");
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const evidence = buildEvidenceText(input.retrieval.documents);

    const messages = buildAdapterMessages(
      input,
      withAssistantSelfDescription(evidence ? EVIDENCE_SYSTEM_PROMPT : GENERAL_SYSTEM_PROMPT, input.assistantCapabilities, input.assistantLimitations),
      questionWithEvidence(input.question, evidence)
    );

    try {
      // Real Triton v2 /infer request — see @federis/contracts's
      // triton-protocol.ts doc comment for what this replaced (a flat,
      // non-standard body a real Triton server rejects at this endpoint).
      // this.url is a single, statically-configured server URL for this
      // in-process fallback adapter (constructed once, not per-request —
      // unlike apps/inference-gateway's callTriton, which now resolves a
      // real per-model endpointUrl from the catalog, this adapter has no
      // catalog record in hand here, only input.requestedModel as a plain
      // string) — resolveTritonInferUrl treats it as the shared-server base
      // URL case and builds the model-name path segment itself.
      const url = resolveTritonInferUrl(this.url, input.requestedModel);
      const response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(
          buildTritonInferRequestBody({ prompt: flattenConversationMessages(messages), messages })
        ),
        signal: controller.signal
      });

      if (!response.ok) {
        throw providerErrorFromResponse("Triton", response);
      }

      const payload = (await response.json()) as unknown;
      const answer =
        parseTextOutput(payload, [
          "text_output",
          "generated_text",
          "output",
          "OUTPUT_0",
          "text",
          "answer"
        ]) ||
        buildGroundedAnswer(input.question, input.retrieval);

      return {
        provider: this.descriptor.id,
        model: input.requestedModel,
        answer,
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: ["Served by the Triton HTTP runtime direct adapter."],
        latencyMs: 120,
        degraded: false,
        usage: usageFromTritonPayload(payload)
      };
    } catch (error) {
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unexpected Triton failure";
      throw new Error(`Triton request failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }
}

class RayServeInferenceAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "ray-serve"
  )!;

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly fetcher: typeof fetch
  ) {}

  supports(model: string): boolean {
    return model.toLowerCase().includes("ray");
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const evidence = buildEvidenceText(input.retrieval.documents);

    // Previously a mis-bracketed ternary: with evidence present the prompt
    // was an array of instructions with no question and no evidence.
    const prompt = flattenConversationMessages(
      buildAdapterMessages(
        input,
        withAssistantSelfDescription(evidence ? EVIDENCE_SYSTEM_PROMPT : GENERAL_SYSTEM_PROMPT, input.assistantCapabilities, input.assistantLimitations),
        questionWithEvidence(input.question, evidence)
      )
    );

    try {
      const response = await this.fetcher(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: input.requestedModel,
          prompt,
          question: input.question,
          evidence: input.retrieval.citations
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        throw providerErrorFromResponse("Ray Serve", response);
      }

      const payload = (await response.json()) as unknown;
      const answer =
        parseTextOutput(payload, ["answer", "text", "output"]) ||
        buildGroundedAnswer(input.question, input.retrieval);

      return {
        provider: this.descriptor.id,
        model: input.requestedModel,
        answer,
        confidence: Number(input.retrieval.evidenceScore.toFixed(2)),
        citations: input.retrieval.citations,
        notes: ["Served by the Ray Serve runtime direct adapter."],
        latencyMs: 140,
        degraded: false,
        usage: usageFromRayServePayload(payload)
      };
    } catch (error) {
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unexpected Ray Serve failure";
      throw new Error(`Ray Serve request failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }
}

class InferenceGatewayAdapter implements InferenceAdapter {
  readonly descriptor = inferenceProviders.find(
    (provider) => provider.id === "inference-gateway"
  )!;

  constructor(
    private readonly gatewayUrl: string,
    private readonly timeoutMs: number,
    private readonly authToken: string | undefined,
    private readonly fetcher: typeof fetch,
    private readonly regions: GatewayRegionEntry[] = []
  ) {}

  supports(): boolean {
    return true;
  }

  private resolveUrl(targetRegion: string | undefined): string {
    if (!targetRegion || this.regions.length === 0) {
      return this.gatewayUrl;
    }

    const matched = this.regions
      .filter((entry) => entry.region === targetRegion)
      .sort((a, b) => a.priority - b.priority)[0];

    return matched ? matched.url : this.gatewayUrl;
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    const payload = InferenceFabricRequestSchema.parse(input);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const resolvedUrl = this.resolveUrl(input.targetRegion);

    try {
      const response = await this.fetcher(resolvedUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.authToken
            ? { authorization: `Bearer ${this.authToken}` }
            : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        throw providerErrorFromResponse("Inference gateway", response);
      }

      const json = (await response.json()) as unknown;
      return InferenceFabricResponseSchema.parse(json);
    } catch (error) {
      // Preserve InferenceProviderError as-is — wrapping it in a plain
      // Error here would erase the status/retryAfterMs/rateLimited
      // classification the retry loop needs, silently turning every
      // gateway-routed 429 back into an unclassifiable generic failure.
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unexpected gateway failure";
      throw new Error(`Inference gateway request failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }

  // Consumes the gateway's own SSE stream (see apps/inference-gateway's
  // /v1/generate with stream:true) — a second HTTP hop re-emitting the
  // same three-event vocabulary (InferenceFabricStreamChunkSchema), not a
  // client-side reimplementation of vLLM's SSE format. This is what makes
  // gateway-mode deployments (FEDERIS_INFERENCE_FABRIC_MODE=gateway, the
  // production default) capable of real token streaming at all — without
  // this, ResilientInferenceProvider would have no generateStream to call
  // and every gateway-routed request would silently fall back to single-
  // chunk behavior regardless of what the gateway itself can do.
  async *generateStream(input: InferenceInput): AsyncGenerator<InferenceStreamChunk> {
    const payload = { ...InferenceFabricRequestSchema.parse(input), stream: true };
    const controller = new AbortController();
    // Streaming holds the connection open for the whole generation, so it
    // gets a longer budget than the buffered call's per-request timeout —
    // same 2x rationale used by the other streaming adapters in this file.
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs * 2);
    const resolvedUrl = this.resolveUrl(input.targetRegion);
    const requestSentAt = Date.now();
    let ttftMs: number | undefined;

    try {
      const response = await this.fetcher(resolvedUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok || !response.body) {
        throw providerErrorFromResponse("Inference gateway", response);
      }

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
          if (!data) continue;
          let chunk: InferenceFabricStreamChunk;
          try {
            chunk = InferenceFabricStreamChunkSchema.parse(JSON.parse(data));
          } catch {
            continue; // skip a malformed SSE line rather than aborting the stream
          }
          if (chunk.type === "token") {
            if (ttftMs === undefined) ttftMs = Date.now() - requestSentAt;
            yield { done: false, token: chunk.token };
          } else if (chunk.type === "done") {
            // Prefer the gateway's own reported ttftMs when it sends one;
            // fall back to what we measured locally from first-token arrival
            // so this still reports a real number for gateways that don't.
            yield { done: true, result: { ...chunk.result, ttftMs: chunk.result.ttftMs ?? ttftMs } };
            return;
          } else {
            throw new Error(chunk.message);
          }
        }
      }
      throw new Error("Inference gateway stream ended without a done event.");
    } catch (error) {
      if (error instanceof InferenceProviderError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : "unexpected gateway failure";
      throw new Error(`Inference gateway stream failed: ${message}.`);
    } finally {
      clearTimeout(timeout);
    }
  }
}

const isSovereignProfile = (
  profile: "local-demo" | "air-gapped" | "on-prem" | "private-cloud" | undefined
): boolean => profile !== undefined && profile !== "local-demo";

export interface ResilienceOptions {
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  // Whether to retry at all when a provider returns 429. Off by default:
  // retrying against an already-throttled deployment (with or without
  // backoff) just adds more requests/tokens to the same exhausted window.
  // When enabled, a retry only happens if attempts remain AND the provider's
  // own Retry-After (or, absent that, backoff) delay is honored first.
  retryOnRateLimit?: boolean;
  maxConcurrentRequests?: number;
  // How long an open circuit short-circuits to the governed fallback before
  // one probe request is let through to the real provider again. Without
  // this an open circuit could never close: only a success resets it, and
  // no request reaches the provider while it is open.
  circuitResetMs?: number;
  now?: () => number;
}

export class ResilientInferenceProvider implements InferenceProvider {
  private readonly adapters: InferenceAdapter[];
  private readonly failures = new Map<string, number>();
  private readonly circuitOpenedAt = new Map<string, number>();
  private readonly circuitResetMs: number;
  private readonly now: () => number;
  private readonly fallbackRequiresApproval: boolean;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryOnRateLimit: boolean;
  private readonly concurrencyLimiter: ConcurrencyLimiter;

  constructor(
    private readonly metricsRegistry: MetricsRegistry,
    private readonly enableDemoFailures = true,
    gatewayOptions?: GatewayOptions,
    externalOpenAiOptions?: ExternalOpenAiOptions,
    tritonOptions?: TritonOptions,
    rayServeOptions?: RayServeOptions,
    private readonly deploymentProfile?: "local-demo" | "air-gapped" | "on-prem" | "private-cloud",
    bedrockOptions?: BedrockOptions,
    resilienceOptions?: ResilienceOptions
  ) {
    this.fallbackRequiresApproval =
      gatewayOptions?.fallbackRequiresApproval ?? false;
    this.retryBaseDelayMs = resilienceOptions?.retryBaseDelayMs ?? 500;
    this.retryMaxDelayMs = resilienceOptions?.retryMaxDelayMs ?? 8_000;
    this.retryOnRateLimit = resilienceOptions?.retryOnRateLimit ?? false;
    this.circuitResetMs = resilienceOptions?.circuitResetMs ?? 30_000;
    this.now = resilienceOptions?.now ?? Date.now;
    this.concurrencyLimiter = new ConcurrencyLimiter(
      resilienceOptions?.maxConcurrentRequests ?? 8
    );
    const externalAdapters =
      externalOpenAiOptions?.mode === "openai_compatible" &&
      externalOpenAiOptions.baseUrl &&
      externalOpenAiOptions.modelIds.length > 0
        ? [
            new ExternalOpenAiCompatibleInferenceAdapter(
              externalOpenAiOptions.baseUrl,
              externalOpenAiOptions.apiKey,
              externalOpenAiOptions.modelIds,
              externalOpenAiOptions.timeoutMs,
              externalOpenAiOptions.fetcher
            )
          ]
        : [];

    const bedrockAdapter =
      bedrockOptions?.mode === "bedrock" &&
      bedrockOptions.modelIds.length > 0
        ? [
            new BedrockConverseInferenceAdapter(
              bedrockOptions.modelIds,
              bedrockOptions.timeoutMs,
              bedrockOptions.fetcher,
              {
                region: bedrockOptions.region,
                accessKeyId: bedrockOptions.accessKeyId,
                secretAccessKey: bedrockOptions.secretAccessKey,
                sessionToken: bedrockOptions.sessionToken
              }
            )
          ]
        : [];

    const tritonAdapter =
      tritonOptions?.url
        ? [
            new TritonInferenceAdapter(
              tritonOptions.url,
              tritonOptions.timeoutMs,
              tritonOptions.fetcher
            )
          ]
        : [];

    const rayServeAdapter =
      rayServeOptions?.url
        ? [
            new RayServeInferenceAdapter(
              rayServeOptions.url,
              rayServeOptions.timeoutMs,
              rayServeOptions.fetcher
            )
          ]
        : [];

    this.adapters =
      gatewayOptions?.mode === "gateway" && gatewayOptions.url
        ? [
            new InferenceGatewayAdapter(
              gatewayOptions.url,
              gatewayOptions.timeoutMs,
              gatewayOptions.authToken,
              gatewayOptions.fetcher,
              gatewayOptions.regions ?? []
            ),
            ...bedrockAdapter,
            ...externalAdapters,
            ...tritonAdapter,
            ...rayServeAdapter,
            new MockSecureInferenceAdapter()
          ]
        : [
            ...bedrockAdapter,
            ...externalAdapters,
            ...tritonAdapter,
            ...rayServeAdapter,
            new MockSecureInferenceAdapter(),
            new SimulatedLocalInferenceAdapter(enableDemoFailures),
            new VllmCompatibleInferenceAdapter(enableDemoFailures)
          ];

    for (const adapter of this.adapters) {
      this.metricsRegistry.setCircuitState(adapter.descriptor.id, "CLOSED");
    }
  }

  supportsModel(model: string): boolean {
    return this.adapters.some((adapter) => adapter.supports(model));
  }

  async generate(input: InferenceInput): Promise<InferenceResult> {
    const adapter = this.adapters.find((candidate) =>
      candidate.supports(input.requestedModel)
    );

    if (!adapter) {
      throw new Error(
        `No inference provider supports model ${input.requestedModel}.`
      );
    }

    // Tool turns and pass-through images need a runtime caller that sends
    // them — the inference gateway's; the API's direct adapters send only
    // the text conversation. The mock adapter answers anything (demo, tests).
    if (input.task === "tools" && adapter.descriptor.id !== "inference-gateway" && adapter.descriptor.id !== "mock-secure") {
      throw new InferenceProviderError(`Tool calling needs the inference gateway; ${adapter.descriptor.id} sends text only.`, { status: 400 });
    }

    const threshold = adapter.descriptor.resilience.circuitBreakerThreshold;
    const currentFailures = this.failures.get(adapter.descriptor.id) ?? 0;
    if (!this.circuitAdmits(adapter.descriptor.id, currentFailures, threshold)) {
      this.metricsRegistry.setCircuitState(adapter.descriptor.id, "OPEN");
      if (this.fallbackRequiresApproval) {
        throw new FallbackRequiresApprovalError(
          `Circuit breaker open for provider ${adapter.descriptor.id} after ${currentFailures} failures.`
        );
      }
      return this.buildFallbackResult(input, adapter, [
        "Provider circuit is open; returned a degraded fallback response."
      ]);
    }

    let lastError: Error | null = null;
    const maxAttempts = adapter.descriptor.resilience.retries + 1;
    outer: for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const attemptStartedAt = Date.now();
      try {
        const result = await this.concurrencyLimiter.run(() => adapter.generate(input));
        this.failures.set(adapter.descriptor.id, 0);
        this.circuitOpenedAt.delete(adapter.descriptor.id);
        this.metricsRegistry.setCircuitState(adapter.descriptor.id, "CLOSED");
        logInferenceAttempt({
          provider: adapter.descriptor.id,
          model: input.requestedModel,
          attempt,
          outcome: "success",
          durationMs: Date.now() - attemptStartedAt,
          promptTokens: result.usage?.promptTokens,
          completionTokens: result.usage?.completionTokens
        });
        return result;
      } catch (error) {
        lastError =
          error instanceof Error
            ? error
            : new Error("Unknown inference error.");
        const nextFailureCount =
          (this.failures.get(adapter.descriptor.id) ?? 0) + 1;
        this.failures.set(adapter.descriptor.id, nextFailureCount);
        if (nextFailureCount >= threshold) this.circuitOpenedAt.set(adapter.descriptor.id, this.now());
        this.metricsRegistry.incrementCounter("inference_failures_total");
        this.metricsRegistry.setCircuitState(
          adapter.descriptor.id,
          nextFailureCount >= threshold ? "OPEN" : "HALF_OPEN"
        );

        const providerError =
          error instanceof InferenceProviderError ? error : undefined;
        const durationMs = Date.now() - attemptStartedAt;
        const attemptsRemaining = attempt < maxAttempts - 1;

        // Non-retryable client error (400/401/403/404/...): another attempt
        // against the same request can never succeed, so stop immediately
        // instead of burning the rest of the retry budget.
        if (
          providerError?.status !== undefined &&
          providerError.status >= 400 &&
          providerError.status < 500 &&
          providerError.status !== 429
        ) {
          logInferenceAttempt({
            provider: adapter.descriptor.id,
            model: input.requestedModel,
            attempt,
            outcome: "non_retryable",
            durationMs,
            httpStatus: providerError.status,
            retryReason: "non_retryable_client_error"
          });
          break outer;
        }

        if (providerError?.rateLimited) {
          logInferenceAttempt({
            provider: adapter.descriptor.id,
            model: input.requestedModel,
            attempt,
            outcome: attemptsRemaining && this.retryOnRateLimit ? "retrying" : "exhausted",
            durationMs,
            httpStatus: providerError.status,
            rateLimited: true,
            retryAfterMs: providerError.retryAfterMs,
            remainingRequests: providerError.remainingRequests,
            remainingTokens: providerError.remainingTokens,
            retryReason: "rate_limited"
          });
          // A 429 means "not now" — by default do not retry it at all.
          // Even with retryOnRateLimit enabled, honor the provider's own
          // Retry-After if it gave one rather than guessing with backoff.
          if (!this.retryOnRateLimit || !attemptsRemaining) {
            break outer;
          }
          const delay = Math.min(
            providerError.retryAfterMs ??
              computeBackoffMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs),
            this.retryMaxDelayMs
          );
          await sleep(delay);
          continue outer;
        }

        // Genuinely transient (5xx, network error, client-side abort/
        // timeout, or an untyped error from an adapter that doesn't wrap
        // its own failures): bounded exponential backoff with jitter
        // between attempts, never an immediate re-send.
        if (!attemptsRemaining) {
          logInferenceAttempt({
            provider: adapter.descriptor.id,
            model: input.requestedModel,
            attempt,
            outcome: "exhausted",
            durationMs,
            httpStatus: providerError?.status,
            retryReason: "transient_failure"
          });
          break outer;
        }
        logInferenceAttempt({
          provider: adapter.descriptor.id,
          model: input.requestedModel,
          attempt,
          outcome: "retrying",
          durationMs,
          httpStatus: providerError?.status,
          retryReason: "transient_failure"
        });
        await sleep(computeBackoffMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs));
      }
    }

    if (this.fallbackRequiresApproval) {
      throw new FallbackRequiresApprovalError(
        lastError?.message ?? "unknown error"
      );
    }

    return this.buildFallbackResult(input, adapter, [
      `Fallback activated after provider failure: ${lastError?.message ?? "unknown error"}.`
    ]);
  }

  private buildFallbackResult(
    input: InferenceInput,
    failedAdapter: InferenceAdapter,
    notes: string[]
  ): InferenceResult {
    if (isSovereignProfile(this.deploymentProfile)) {
      throw new Error(
        "GPU saturation failover: cloud fallback is prohibited in sovereign deployment. Request rejected."
      );
    }

    if (!input.user.allowedModels.includes(GOVERNED_FALLBACK_MODEL)) {
      throw new Error(
        `Fallback inference denied by governance: user ${input.user.id} is not entitled to fallback model ${GOVERNED_FALLBACK_MODEL}.`
      );
    }

    const fallback = this.adapters.find(
      (adapter) =>
        adapter.descriptor.id === "mock-secure" &&
        adapter.supports(GOVERNED_FALLBACK_MODEL)
    );
    if (!fallback) {
      throw new Error("Fallback inference provider is not available.");
    }

    const fallbackResult = buildBaseResult(
      `${fallback.descriptor.id}-degraded-fallback`,
      GOVERNED_FALLBACK_MODEL,
      input.question,
      input.retrieval,
      input.user,
      Math.min(
        failedAdapter.descriptor.resilience.timeoutMs,
        fallback.descriptor.resilience.timeoutMs
      ),
      true,
      [
        `Fallback replaced provider ${failedAdapter.descriptor.id}.`,
        `Original requested model was ${input.requestedModel}.`,
        `Fallback model ${GOVERNED_FALLBACK_MODEL} is explicitly entitled for user ${input.user.id}.`,
        ...notes
      ]
    );
    this.metricsRegistry.setCircuitState("fallback", "DEGRADED");
    return fallbackResult;
  }

  // Closed: admit. Open within circuitResetMs: refuse. Open past it:
  // half-open — admit this one probe and restart the window, so concurrent
  // requests keep short-circuiting until the probe resolves (success closes
  // the circuit, failure re-opens it for a fresh window).
  private circuitAdmits(adapterId: string, failures: number, threshold: number): boolean {
    if (failures < threshold) return true;
    const openedAt = this.circuitOpenedAt.get(adapterId) ?? this.now();
    if (this.now() - openedAt < this.circuitResetMs) return false;
    this.circuitOpenedAt.set(adapterId, this.now());
    this.metricsRegistry.setCircuitState(adapterId, "HALF_OPEN");
    return true;
  }

  // Streaming counterpart to generate(). Picks the adapter the same way
  // generate() does, and honors the same circuit-breaker gate — but does
  // NOT replicate generate()'s mid-attempt retry loop: by the time a
  // streaming attempt fails, the caller has likely already relayed some
  // tokens to the browser, so silently retrying on a second adapter would
  // produce a second, unrelated partial answer glued onto the first rather
  // than a clean one. A stream failure is surfaced to the caller instead
  // (query-service.ts turns it into a governed error/retract event); the
  // circuit-breaker bookkeeping below still runs so a genuinely failing
  // adapter opens its breaker the same as it would for non-streaming calls.
  async *generateStream(input: InferenceInput): AsyncGenerator<InferenceStreamChunk> {
    const adapter = this.adapters.find((candidate) =>
      candidate.supports(input.requestedModel)
    );
    if (!adapter) {
      throw new Error(`No inference provider supports model ${input.requestedModel}.`);
    }

    const threshold = adapter.descriptor.resilience.circuitBreakerThreshold;
    const currentFailures = this.failures.get(adapter.descriptor.id) ?? 0;
    if (!this.circuitAdmits(adapter.descriptor.id, currentFailures, threshold)) {
      this.metricsRegistry.setCircuitState(adapter.descriptor.id, "OPEN");
      if (this.fallbackRequiresApproval) {
        throw new FallbackRequiresApprovalError(
          `Circuit breaker open for provider ${adapter.descriptor.id} after ${currentFailures} failures.`
        );
      }
      const result = this.buildFallbackResult(input, adapter, [
        "Provider circuit is open; returned a degraded fallback response."
      ]);
      yield { done: true, result };
      return;
    }

    if (!adapter.generateStream) {
      // No real streaming adapter for this model — reuse generate()'s full
      // resilience path (retry, circuit-breaker, governed fallback) and
      // replay its answer as a single chunk, so callers on a non-streaming
      // adapter still get a correct (if not incremental) result rather
      // than an unsupported-operation error.
      const result = await this.generate(input);
      yield { done: true, result };
      return;
    }

    let tokensSent = 0;
    try {
      for await (const chunk of adapter.generateStream(input)) {
        if (!chunk.done) tokensSent += 1;
        yield chunk;
        if (chunk.done) {
          this.failures.set(adapter.descriptor.id, 0);
          this.circuitOpenedAt.delete(adapter.descriptor.id);
          this.metricsRegistry.setCircuitState(adapter.descriptor.id, "CLOSED");
        }
      }
    } catch (error) {
      const nextFailureCount = (this.failures.get(adapter.descriptor.id) ?? 0) + 1;
      this.failures.set(adapter.descriptor.id, nextFailureCount);
      if (nextFailureCount >= threshold) this.circuitOpenedAt.set(adapter.descriptor.id, this.now());
      this.metricsRegistry.incrementCounter("inference_failures_total");
      this.metricsRegistry.setCircuitState(
        adapter.descriptor.id,
        nextFailureCount >= threshold ? "OPEN" : "HALF_OPEN"
      );
      // Nothing was relayed to the caller yet — this attempt hasn't
      // diverged from the buffered path from its point of view, so fall
      // back to the same adapter's ordinary generate() (with its full
      // retry/circuit-breaker/governed-fallback resilience) instead of
      // surfacing a streaming-specific failure for a request the
      // buffered call could still serve correctly. This is the same
      // adapter, not a silent switch to a different provider. Once a
      // token has actually been sent, there's no way to retract it
      // transparently, so a genuine error is the honest outcome.
      //
      // Exception: a rate limit is not something the buffered path is any
      // more likely to dodge — falling back here would just resend the
      // identical prompt against the same throttled deployment, doubling
      // the token cost of one user question for no benefit.
      const isRateLimited = error instanceof InferenceProviderError && error.rateLimited;
      if (tokensSent === 0 && !isRateLimited) {
        const result = await this.generate(input);
        yield { done: true, result };
        return;
      }
      throw error instanceof Error ? error : new Error("Unknown inference error.");
    }
  }
}

export const buildInferenceProvider = (
  metricsRegistry: MetricsRegistry,
  options?: {
    enableDemoFailures?: boolean;
    fabricMode?: "in_process" | "gateway";
    gatewayUrl?: string;
    gatewayRegions?: GatewayRegionEntry[];
    gatewayTimeoutMs?: number;
    gatewayAuthToken?: string;
    fallbackRequiresApproval?: boolean;
    externalLlmMode?: "disabled" | "openai_compatible";
    externalLlmBaseUrl?: string;
    externalLlmApiKey?: string;
    externalLlmModelIds?: string[];
    externalLlmTimeoutMs?: number;
    bedrockMode?: "disabled" | "bedrock";
    bedrockRegion?: string;
    bedrockAccessKeyId?: string;
    bedrockSecretAccessKey?: string;
    bedrockSessionToken?: string;
    bedrockModelIds?: string[];
    bedrockTimeoutMs?: number;
    tritonUrl?: string;
    tritonTimeoutMs?: number;
    rayServeUrl?: string;
    rayServeTimeoutMs?: number;
    fetcher?: typeof fetch;
    deploymentProfile?: "local-demo" | "air-gapped" | "on-prem" | "private-cloud";
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
    retryOnRateLimit?: boolean;
    maxConcurrentRequests?: number;
    circuitResetMs?: number;
  }
): InferenceProvider => {
  const deploymentProfile = options?.deploymentProfile ?? "local-demo";
  const sovereignProfile = deploymentProfile !== "local-demo";

  if (sovereignProfile) {
    const fabricMode = options?.fabricMode ?? "in_process";
    const hasRealGpuRuntime =
      fabricMode === "gateway" ||
      Boolean(options?.tritonUrl) ||
      Boolean(options?.rayServeUrl) ||
      options?.bedrockMode === "bedrock";

    if (!hasRealGpuRuntime) {
      throw new Error(
        "Local DC GPU enforcement: mock inference adapters are not permitted in sovereign deployment profiles. Set FEDERIS_INFERENCE_FABRIC_MODE=vllm|triton|gateway."
      );
    }
  }
  const gatewayOptions =
    options?.fabricMode === "gateway"
      ? {
          mode: "gateway" as const,
          ...(options.gatewayUrl ? { url: options.gatewayUrl } : {}),
          regions: options.gatewayRegions ?? [],
          timeoutMs: options.gatewayTimeoutMs ?? 1_500,
          ...(options.gatewayAuthToken
            ? { authToken: options.gatewayAuthToken }
            : {}),
          fallbackRequiresApproval: options.fallbackRequiresApproval ?? false,
          fetcher: options.fetcher ?? fetch
        }
      : {
          mode: "in_process" as const,
          timeoutMs: options?.gatewayTimeoutMs ?? 1_500,
          fallbackRequiresApproval: options?.fallbackRequiresApproval ?? false,
          fetcher: options?.fetcher ?? fetch
        };
  const externalOpenAiOptions: ExternalOpenAiOptions = {
    mode: options?.externalLlmMode ?? "disabled",
    ...(options?.externalLlmBaseUrl ? { baseUrl: options.externalLlmBaseUrl } : {}),
    ...(options?.externalLlmApiKey ? { apiKey: options.externalLlmApiKey } : {}),
    modelIds: options?.externalLlmModelIds ?? [],
    timeoutMs: options?.externalLlmTimeoutMs ?? 3_000,
    fetcher: options?.fetcher ?? fetch
  };

  const bedrockOpts: BedrockOptions = {
    mode: options?.bedrockMode ?? "disabled",
    region: options?.bedrockRegion,
    accessKeyId: options?.bedrockAccessKeyId,
    secretAccessKey: options?.bedrockSecretAccessKey,
    sessionToken: options?.bedrockSessionToken,
    modelIds: options?.bedrockModelIds ?? [],
    timeoutMs: options?.bedrockTimeoutMs ?? 30_000,
    fetcher: options?.fetcher ?? fetch
  };

  const tritonOptions = {
    url: options?.tritonUrl,
    timeoutMs: options?.tritonTimeoutMs ?? 3_000,
    fetcher: options?.fetcher ?? fetch
  };

  const rayServeOptions = {
    url: options?.rayServeUrl,
    timeoutMs: options?.rayServeTimeoutMs ?? 3_000,
    fetcher: options?.fetcher ?? fetch
  };

  return new ResilientInferenceProvider(
    metricsRegistry,
    options?.enableDemoFailures ?? true,
    gatewayOptions,
    externalOpenAiOptions,
    tritonOptions,
    rayServeOptions,
    deploymentProfile,
    bedrockOpts,
    {
      retryBaseDelayMs: options?.retryBaseDelayMs,
      retryMaxDelayMs: options?.retryMaxDelayMs,
      retryOnRateLimit: options?.retryOnRateLimit,
      maxConcurrentRequests: options?.maxConcurrentRequests,
      circuitResetMs: options?.circuitResetMs
    }
  );
};
