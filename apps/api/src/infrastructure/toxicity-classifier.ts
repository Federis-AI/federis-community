import { z } from "zod/v3";

/**
 * Text toxicity scoring behind a replaceable adapter, for guardrail rules of
 * type ML_CLASSIFIER and category TOXICITY (guardrail-rules-store.ts). The
 * classifier Federis ships an integration for is IBM Granite Guardian HAP
 * (hate, abuse, profanity; Apache-2.0) served by Hugging Face Text
 * Embeddings Inference (Apache-2.0) as its own deployment. Any service that
 * speaks TEI's /predict for a binary classifier with a "toxic" label can
 * take its place:
 *
 *   POST <url>/predict  {"inputs": [["text"], ...], "truncate": true}
 *   200                 [[{"label": "toxic", "score": 0.97}, {"label": "not_toxic", ...}], ...]
 *
 * It judges whether text IS abusive, not whether it mentions abuse: "agents
 * must not use threats" scores ~0, "I will break your legs" ~0.97.
 */
export interface ToxicityClassifier {
  readonly id: string;
  /** Highest toxicity probability (0..1) over the text's chunks. */
  score(text: string): Promise<number>;
}

export class ToxicityClassifierUnavailableError extends Error {
  constructor(detail: string) {
    super(`The toxicity classifier is unavailable: ${detail}`);
    this.name = "ToxicityClassifierUnavailableError";
  }
}

/** No classifier configured: toxicity rules can't be evaluated (they flag instead, see evaluateGuardrailRule). */
export class UnconfiguredToxicityClassifier implements ToxicityClassifier {
  readonly id = "unconfigured";
  async score(text: string): Promise<number> {
    void text;
    throw new ToxicityClassifierUnavailableError("none is configured (FEDERIS_TOXICITY_CLASSIFIER_URL).");
  }
}

// The model reads 512 tokens; ~1,200 characters of English stays well under
// that, and a sentence is never split.
const CHUNK_CHARS = 1_200;
// A very long answer is still scored throughout, in batches the server takes.
const BATCH_SIZE = 16;

/** Paragraphs, then sentences, packed into chunks of at most CHUNK_CHARS. */
export const chunkForClassifier = (text: string): string[] => {
  const pieces = text
    .split(/\n\s*\n/u)
    .flatMap((paragraph) => (paragraph.length <= CHUNK_CHARS ? [paragraph] : paragraph.split(/(?<=[.!?])\s+/u)))
    .flatMap((piece) => {
      const out: string[] = [];
      for (let start = 0; start < piece.length; start += CHUNK_CHARS) out.push(piece.slice(start, start + CHUNK_CHARS));
      return out;
    })
    .map((piece) => piece.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + 1 + piece.length <= CHUNK_CHARS) chunks[chunks.length - 1] = `${last}\n${piece}`;
    else chunks.push(piece);
  }
  return chunks;
};

const PredictResponseSchema = z.array(z.array(z.object({ label: z.string(), score: z.number() })));

export class TeiToxicityClassifier implements ToxicityClassifier {
  readonly id = "tei";

  constructor(private readonly options: { url: string; timeoutMs: number; fetcher: typeof fetch }) {}

  async score(text: string): Promise<number> {
    const chunks = chunkForClassifier(text);
    let highest = 0;
    for (let start = 0; start < chunks.length; start += BATCH_SIZE) {
      const batch = chunks.slice(start, start + BATCH_SIZE);
      for (const scores of await this.predict(batch)) {
        const toxic = scores.find((entry) => entry.label === "toxic");
        if (!toxic) throw new ToxicityClassifierUnavailableError('its reply has no "toxic" label.');
        highest = Math.max(highest, toxic.score);
      }
    }
    return highest;
  }

  private async predict(batch: string[]): Promise<z.infer<typeof PredictResponseSchema>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const response = await this.options.fetcher(`${this.options.url.replace(/\/+$/u, "")}/predict`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inputs: batch.map((chunk) => [chunk]), truncate: true }),
        signal: controller.signal
      });
      if (!response.ok) throw new ToxicityClassifierUnavailableError(`it answered HTTP ${response.status}.`);
      const parsed = PredictResponseSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.length !== batch.length) {
        throw new ToxicityClassifierUnavailableError("its reply has an unexpected shape.");
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof ToxicityClassifierUnavailableError) throw error;
      throw new ToxicityClassifierUnavailableError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const buildToxicityClassifier = (
  config: { FEDERIS_TOXICITY_CLASSIFIER_URL?: string | undefined; FEDERIS_TOXICITY_CLASSIFIER_TIMEOUT_MS: number },
  fetcher: typeof fetch
): ToxicityClassifier =>
  config.FEDERIS_TOXICITY_CLASSIFIER_URL
    ? new TeiToxicityClassifier({ url: config.FEDERIS_TOXICITY_CLASSIFIER_URL, timeoutMs: config.FEDERIS_TOXICITY_CLASSIFIER_TIMEOUT_MS, fetcher })
    : new UnconfiguredToxicityClassifier();
