import type { ApprovedModelRecord } from "@federis/contracts";
import type { EmbeddingAdapter } from "../domain/ports.js";

type ExternalHttpEmbeddingAdapterOptions = {
  endpoint: string;
  model?: string;
  apiKey?: string;
  timeoutMs: number;
  fetcher: typeof fetch;
  /** Texts per request (default 64) — providers cap inputs and tokens per call. */
  batchSize?: number;
  /** Retries of a rate-limited (429), failed (5xx) or timed-out request (default 2). */
  maxRetries?: number;
  /** Base backoff between retries in ms (default 500, doubled each retry). */
  retryBaseDelayMs?: number;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = async <T>(
  timeoutMs: number,
  callback: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await callback(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
};

const parseEmbeddingPayload = (payload: unknown): number[][] => {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "embeddings" in payload &&
    Array.isArray((payload as { embeddings?: unknown }).embeddings)
  ) {
    return (payload as { embeddings: unknown[] }).embeddings.map((item) =>
      Array.isArray(item) ? item.map(Number) : []
    );
  }

  if (
    typeof payload === "object" &&
    payload !== null &&
    "data" in payload &&
    Array.isArray((payload as { data?: unknown }).data)
  ) {
    // OpenAI-style responses tag each vector with the input position it
    // belongs to; order by it so a vector can never land on the wrong chunk.
    const data = [...(payload as { data: Array<{ embedding?: unknown; index?: unknown }> }).data];
    if (data.every((item) => typeof item.index === "number")) {
      data.sort((a, b) => (a.index as number) - (b.index as number));
    }
    return data.map(
      (item) => (Array.isArray(item.embedding) ? item.embedding.map(Number) : [])
    );
  }

  return [];
};

const TFIDF_DIMENSIONS = 384;

/**
 * Extracts character 3-grams from a normalized text string.
 * Padding markers ensure boundary n-grams are captured.
 */
const extractCharNgrams = (text: string, n = 3): string[] => {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return [];
  const padded = `\x02${normalized}\x03`;
  const ngrams: string[] = [];
  for (let i = 0; i <= padded.length - n; i++) {
    ngrams.push(padded.slice(i, i + n));
  }
  return ngrams;
};

/**
 * Maps an n-gram string to a bucket index in [0, dimensions) using a
 * polynomial rolling hash so that similar n-grams land in nearby buckets
 * with far less collision than a plain modulo hash.
 */
const ngramToBucket = (ngram: string, dimensions: number): number => {
  let hash = 2166136261; // FNV-1a offset basis (32-bit)
  for (let i = 0; i < ngram.length; i++) {
    hash ^= ngram.charCodeAt(i);
    hash = (Math.imul(hash, 16777619) >>> 0); // FNV prime, keep 32-bit unsigned
  }
  return hash % dimensions;
};

/**
 * Converts a raw term-frequency map to a normalized unit vector of the given
 * number of dimensions using the FNV bucket mapping above.
 */
const tfToUnitVector = (
  tfMap: Map<string, number>,
  dimensions: number
): number[] => {
  const vector = new Float64Array(dimensions);
  for (const [ngram, tf] of tfMap) {
    const bucket = ngramToBucket(ngram, dimensions);
    vector[bucket] = (vector[bucket] ?? 0) + tf;
  }
  let sumOfSquares = 0;
  for (let i = 0; i < dimensions; i++) {
    sumOfSquares += (vector[i] ?? 0) ** 2;
  }
  const magnitude = Math.sqrt(sumOfSquares) || 1;
  return Array.from(vector, (v) => Number((v / magnitude).toFixed(6)));
};

/**
 * Fallback hash embedding for empty or whitespace-only input.
 * Kept from the original implementation so the interface contract holds.
 */
const hashFallbackEmbedding = (text: string, dimensions: number): number[] => {
  const vector = Array.from({ length: dimensions }, () => 0);
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  tokens.forEach((token, index) => {
    let hash = 0;
    for (const character of token) {
      hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    }
    const vectorIndex = (hash + index) % dimensions;
    vector[vectorIndex] = (vector[vectorIndex] ?? 0) + 1;
  });
  const magnitude = Math.hypot(...vector) || 1;
  return vector.map((value) => Number((value / magnitude).toFixed(6)));
};

/**
 * Local embedding adapter that produces 384-dimensional unit vectors using
 * character 3-gram TF-IDF vectorization.  Vectors are cosine-similarity
 * friendly: two texts that share many character n-grams score high, while
 * unrelated texts score low.  No external model or binary is required.
 */
export class DeterministicLocalEmbeddingAdapter implements EmbeddingAdapter {
  constructor(private readonly dimensions: number = TFIDF_DIMENSIONS) {}

  generateEmbeddings(texts: string[]): number[][] {
    return texts.map((text) => {
      if (!text || text.trim().length === 0) {
        return hashFallbackEmbedding(text, this.dimensions);
      }

      const ngrams = extractCharNgrams(text);
      if (ngrams.length === 0) {
        return hashFallbackEmbedding(text, this.dimensions);
      }

      // Build term-frequency map (raw counts, normalization via L2 later).
      const tfMap = new Map<string, number>();
      for (const ngram of ngrams) {
        tfMap.set(ngram, (tfMap.get(ngram) ?? 0) + 1);
      }

      return tfToUnitVector(tfMap, this.dimensions);
    });
  }
}

export class ExternalHttpEmbeddingAdapter implements EmbeddingAdapter {
  constructor(private readonly options: ExternalHttpEmbeddingAdapterOptions) {}

  // Sent in batches, each with its own timeout and retries: a large upload
  // (hundreds of chunks) in one request would exceed the provider's
  // per-request input/token limits or the timeout and fail the whole
  // ingestion, and a single 429 would fail it with no retry.
  async generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    const batchSize = Math.max(1, this.options.batchSize ?? 64);
    const embeddings: number[][] = [];
    for (let start = 0; start < texts.length; start += batchSize) {
      embeddings.push(...(await this.embedBatch(texts.slice(start, start + batchSize))));
    }
    return embeddings;
  }

  private async embedBatch(texts: string[]): Promise<number[][]> {
    const maxRetries = Math.max(0, this.options.maxRetries ?? 2);
    const baseDelayMs = this.options.retryBaseDelayMs ?? 500;
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await withTimeout(this.options.timeoutMs, (signal) =>
          this.options.fetcher(this.options.endpoint, {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              // Sent both ways deliberately: self-hosted OpenAI-compatible
              // servers (vLLM, etc.) read the Authorization header and ignore
              // api-key; Azure OpenAI-compatible endpoints require api-key
              // and ignore a bare Authorization: Bearer (no AAD token flow
              // here). Harmless no-op header on whichever side doesn't use it.
              ...(this.options.apiKey
                ? {
                    authorization: `Bearer ${this.options.apiKey}`,
                    "api-key": this.options.apiKey
                  }
                : {})
            },
            body: JSON.stringify({
              input: texts,
              ...(this.options.model ? { model: this.options.model } : {})
            })
          })
        );
      } catch (error) {
        if (attempt < maxRetries) {
          await sleep(baseDelayMs * 2 ** attempt);
          continue;
        }
        throw error;
      }

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < maxRetries) {
          const retryAfterSeconds = Number(response.headers.get("retry-after"));
          await sleep(
            Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
              ? Math.min(retryAfterSeconds * 1000, 30_000)
              : baseDelayMs * 2 ** attempt
          );
          continue;
        }
        throw new Error(
          `Embedding provider responded with HTTP ${response.status}.`
        );
      }

      const embeddings = parseEmbeddingPayload(await response.json());
      if (
        embeddings.length !== texts.length ||
        embeddings.some(
          (embedding) =>
            embedding.length === 0 ||
            embedding.some((value) => !Number.isFinite(value))
        )
      ) {
        throw new Error("Embedding provider returned an invalid embedding set.");
      }

      return embeddings;
    }
  }
}

export const buildEmbeddingAdapter = (
  options: {
    mode?: "local" | "http";
    endpoint?: string;
    model?: string;
    apiKey?: string;
    timeoutMs?: number;
    fetcher?: typeof fetch;
  } = {}
): EmbeddingAdapter =>
  options.mode === "http" && options.endpoint
    ? new ExternalHttpEmbeddingAdapter({
        endpoint: options.endpoint,
        ...(options.model ? { model: options.model } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        timeoutMs: options.timeoutMs ?? 1_500,
        fetcher: options.fetcher ?? fetch
      })
    : new DeterministicLocalEmbeddingAdapter();

/** Use the deployed model's endpoint and served name for all embedding callers. */
export const buildCatalogEmbeddingAdapter = (
  model: ApprovedModelRecord,
  options: { timeoutMs: number; fetcher: typeof fetch }
): EmbeddingAdapter => {
  if (!model.endpointUrl) throw new Error(`Embedding model ${model.id} has no endpoint.`);
  const endpoint = model.endpointUrl.replace(/\/+$/u, "");
  return buildEmbeddingAdapter({
    mode: "http",
    endpoint: endpoint.endsWith("/embeddings") ? endpoint : `${endpoint}/embeddings`,
    model: model.runtimeTarget === "vllm" ? model.id : model.providerModelId,
    ...(model.apiKey ? { apiKey: model.apiKey } : {}),
    timeoutMs: Math.max(options.timeoutMs, 30_000),
    fetcher: options.fetcher
  });
};
