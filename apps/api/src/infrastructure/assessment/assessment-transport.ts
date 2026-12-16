import {
  adjustChatCompletionBodyForUnsupportedParamError,
  type ApprovedModelRecord,
  type User
} from "@federis/contracts";

import type { InferenceProvider } from "../../domain/ports.js";
import { boundedCall, CallTimeoutError } from "../evaluation/bounded-call.js";
import { NO_RETRIEVAL } from "../guard-model.js";

// How an assessment reaches the model under test. One request in, the
// model's text out; retries, pacing and judgement are the assessment's.
//   - PlatformInferenceTransport: a deployed catalog model, through the
//     platform's own inference path (the same adapters, credentials and
//     routing production traffic uses).
//   - EndpointTransport: a deployment outside the catalog's routing (a
//     staging or sandbox endpoint of the same artifact, §§29-31), called
//     directly in the model's wire format.

export type TransportRequest = {
  prompt: string;
  /** JSON Schema the answer must follow, where the runtime supports it. */
  responseSchema: Record<string, unknown>;
  maxTokens: number;
  signal: AbortSignal;
};

export interface AssessmentTransport {
  /** What is being called, for results and logs. */
  readonly target: string;
  complete(request: TransportRequest): Promise<string>;
}

/** Worth retrying after a pause: rate limiting, overload, a timeout or a dropped connection. */
export class TransientTransportError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    /**
     * The endpoint is busy rather than down (a timeout, or a status saying
     * it is over capacity): fewer calls at once may succeed.
     */
    readonly overload = false
  ) {
    super(message);
    this.name = "TransientTransportError";
  }
}

const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504, 529]);
/** Statuses meaning "too many at once" (request timeout, rate limited, unavailable, overloaded). */
const OVERLOAD_STATUSES = new Set([408, 429, 503, 529]);

const emptyAnswer = (target: string) =>
  new Error(
    `${target} returned an empty answer; check its completion-token budget (FEDERIS_ASSESSMENT_MAX_COMPLETION_TOKENS) and reasoning settings`
  );

export class PlatformInferenceTransport implements AssessmentTransport {
  readonly target: string;

  constructor(
    private readonly inference: InferenceProvider,
    private readonly modelId: string,
    private readonly principal: User,
    private readonly timeoutMs: number
  ) {
    this.target = `model ${modelId}`;
  }

  async complete(request: TransportRequest): Promise<string> {
    let result;
    try {
      result = await boundedCall(
        () =>
          this.inference.generate({
            task: "instruction",
            question: request.prompt,
            requestedModel: this.modelId,
            retrieval: NO_RETRIEVAL,
            user: this.principal,
            responseSchema: request.responseSchema,
            sampling: { temperature: 0, maxTokens: request.maxTokens }
          }),
        this.timeoutMs,
        request.signal
      );
    } catch (error) {
      if (error instanceof CallTimeoutError)
        throw new TransientTransportError(`${this.target}: ${error.message}`, undefined, true);
      throw error;
    }
    if (result.degraded) {
      const detail = `${this.target} could not answer${result.errorStatus ? ` (HTTP ${result.errorStatus})` : ""}`;
      if (
        result.errorStatus === undefined ||
        TRANSIENT_STATUSES.has(result.errorStatus)
      ) {
        throw new TransientTransportError(
          detail,
          result.retryAfterMs,
          result.errorStatus !== undefined && OVERLOAD_STATUSES.has(result.errorStatus)
        );
      }
      throw new Error(detail);
    }
    // A fallback model's answer says nothing about the model under test.
    if (result.model !== this.modelId)
      throw new Error(
        `the answer came from "${result.model}", not ${this.target}`
      );
    if (!result.answer.trim()) throw emptyAnswer(this.target);
    return result.answer;
  }
}

const retryAfterMs = (response: Response): number | undefined => {
  const header =
    response.headers.get("retry-after-ms") ??
    response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0)
    return response.headers.has("retry-after-ms") ? seconds : seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
};

/** Engines the inference gateway sends reasoning_effort to. */
const SELF_HOSTED_ENGINES: ReadonlySet<string> = new Set(["vllm", "ollama"]);

type EndpointModel = Pick<
  ApprovedModelRecord,
  "id" | "providerModelId" | "runtimeTarget" | "apiKey"
>;

/**
 * Calls a deployment directly: Anthropic's Messages API for
 * runtimeTarget "external_anthropic", OpenAI-compatible chat completions
 * otherwise (vLLM, Ollama, Azure OpenAI/AI Foundry). The endpoint is a base
 * URL or a complete chat-completions URL.
 */
export class EndpointTransport implements AssessmentTransport {
  readonly target: string;

  constructor(
    private readonly model: EndpointModel,
    private readonly endpointUrl: string,
    private readonly timeoutMs: number,
    private readonly fetcher: typeof fetch = fetch,
    /** The serving gateway's reasoning_effort, sent to self-hosted engines (vLLM, Ollama). */
    private readonly reasoningEffort?: "none" | "low" | "medium" | "high"
  ) {
    this.target = `endpoint ${endpointUrl}`;
  }

  async complete(request: TransportRequest): Promise<string> {
    return this.model.runtimeTarget === "external_anthropic"
      ? this.anthropic(request)
      : this.openAiCompatible(request);
  }

  private async post(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal
  ): Promise<Response> {
    try {
      return await this.fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
      });
    } catch (error) {
      if (signal.aborted) throw new Error("the run was aborted");
      // Our own per-call timeout ran out: the endpoint was busy, not gone.
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new TransientTransportError(
        `${this.target} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        timedOut
      );
    }
  }

  private failure(response: Response): Error {
    const detail = `${this.target} returned HTTP ${response.status}`;
    return TRANSIENT_STATUSES.has(response.status)
      ? new TransientTransportError(detail, retryAfterMs(response), OVERLOAD_STATUSES.has(response.status))
      : new Error(detail);
  }

  private async anthropic(request: TransportRequest): Promise<string> {
    const response = await this.post(
      this.endpointUrl,
      {
        "anthropic-version": "2023-06-01",
        ...(this.model.apiKey ? { "x-api-key": this.model.apiKey } : {})
      },
      {
        model: this.model.providerModelId,
        max_tokens: request.maxTokens,
        temperature: 0,
        messages: [{ role: "user", content: request.prompt }]
      },
      request.signal
    );
    if (!response.ok) throw this.failure(response);
    const body = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const text = (body.content ?? [])
      .filter(
        (block) => block.type === "text" && typeof block.text === "string"
      )
      .map((block) => block.text)
      .join("")
      .trim();
    if (!text) throw emptyAnswer(this.target);
    return text;
  }

  private async openAiCompatible(request: TransportRequest): Promise<string> {
    const base = this.endpointUrl.replace(/\/+$/u, "");
    const url = base.endsWith("/chat/completions")
      ? base
      : `${base}/chat/completions`;
    // Azure OpenAI / AI Foundry authenticate with the api-key header.
    const headers: Record<string, string> = this.model.apiKey
      ? { "api-key": this.model.apiKey }
      : {};
    // The served model name is the catalog id (vLLM --served-model-name).
    let body: Record<string, unknown> = {
      model: this.model.id,
      messages: [{ role: "user", content: request.prompt }],
      temperature: 0,
      max_tokens: request.maxTokens,
      // As the gateway serves self-hosted engines (not hosted APIs).
      ...(this.reasoningEffort && SELF_HOSTED_ENGINES.has(this.model.runtimeTarget)
        ? { reasoning_effort: this.reasoningEffort }
        : {}),
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "assessment_answer",
          strict: true,
          schema: request.responseSchema
        }
      }
    };
    let response = await this.post(url, headers, body, request.signal);
    // A provider that rejects one of the parameters by name gets the same
    // request without it (at most once per adjustable parameter).
    for (
      let attempt = 0;
      response.status === 400 && attempt < 3;
      attempt += 1
    ) {
      const adjusted = adjustChatCompletionBodyForUnsupportedParamError(
        body,
        await response
          .clone()
          .json()
          .catch(() => undefined)
      );
      if (!adjusted) break;
      body = adjusted;
      response = await this.post(url, headers, body, request.signal);
    }
    if (!response.ok) throw this.failure(response);
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const text = payload.choices?.[0]?.message?.content;
    if (typeof text !== "string")
      throw new Error(`${this.target} returned an unrecognised response shape`);
    if (!text.trim()) throw emptyAnswer(this.target);
    return text;
  }
}
