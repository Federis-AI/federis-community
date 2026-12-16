import { readFileSync } from "node:fs";

import { z } from "zod/v3";

import {
  buildTritonDiffusionRequestBody,
  buildTritonInferRequestBody,
  generatesImagesInRuntime,
  readTritonTextOutput,
  resolveTritonInferUrl,
  runtimeSupportsModality,
  type Classification,
  type ModalityServingTarget
} from "@federis/contracts";

import { extractDocumentText, resolveDocumentMimeType } from "./document-text-extraction.js";

export type ProcessedArtifact = {
  verdict: "CLEAN" | "REJECTED";
  derivedText: string;
  summary: string;
};

export type WebSearchResult = {
  title: string;
  url: string;
  excerpt: string;
  score: number;
};

// searchPublicWeb() used to return WebSearchResult[] directly, which made
// "the search ran and found nothing" indistinguishable from "the search
// itself failed" (a downed SearXNG instance, a Brave/DuckDuckGo outage, a
// multimodal gateway timeout) — both collapsed into an empty array with no
// trace anywhere. Every implementation below reports its outcome through
// this shape instead, so a caller (chat.ts) can log, audit, and surface a
// real failure distinctly from a legitimate zero-result search.
export type WebSearchOutcome = {
  results: WebSearchResult[];
  error?: string;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type GeneratedMedia = {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "audio/wav" | "audio/mpeg";
  bytes: Buffer;
  summary: string;
};

export interface ChatMultimodalProvider {
  readonly id: string;
  readonly capabilities: {
    binaryDocuments: boolean;
    imageAnalysis: boolean;
    voiceInput: boolean;
    voiceOutput: boolean;
    publicWebSearch: boolean;
    imageGeneration: boolean;
  };
  processArtifact(input: {
    name: string;
    mediaType: string;
    bytes: Buffer;
    classification: Classification;
    /** The conversation's own pinned chat model (ChatConversation.model) —
     * used to route an image directly to that model's own endpoint when it
     * declares image-input support, exactly like any other chat request
     * against it (no separate vision "role" or assignment surface — see
     * PerConversationVisionMultimodalProvider below). Optional so existing
     * implementers/tests that never pass it keep working unchanged. */
    modelId?: string;
  }): Promise<ProcessedArtifact>;
  /**
   * Reads an image again for one question about it ("extract the text in
   * that image") with `modelId`, when that model can see images; undefined
   * otherwise. The description stored at upload answers what it was asked
   * then, not what's asked now.
   */
  readImage?(input: { modelId: string; name: string; mediaType: string; bytes: Buffer; question: string }): Promise<string | undefined>;
  /** `region`: ISO 3166 country the results should favour (the tenant's data residency, e.g. "IN"). */
  searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome>;
  generateImage(input: {
    prompt: string;
    aspectRatio: string;
    classification: Classification;
    /** The conversation's pinned model — lets a model that generates images
     * in its own runtime serve the request (PerConversationVisionMultimodalProvider). */
    modelId?: string;
    /** An image to render from (an edit). Only sent to a model that
     * generates images in its own runtime and takes image input. */
    referenceImage?: { mediaType: string; bytes: Buffer };
  }): Promise<GeneratedMedia>;
  /** Whether `modelId` generates images itself; absent means it never does. */
  generatesImagesFor?(modelId: string): Promise<boolean>;
  /** Whether `modelId`'s own deployment takes a reference image (declares a reference_image input). */
  takesReferenceImages?(modelId: string): Promise<boolean>;
  synthesizeSpeech(input: {
    text: string;
    voice: string;
    classification: Classification;
  }): Promise<GeneratedMedia>;
  /** Re-reads what an external service supports (app.ts calls it at startup and periodically). */
  refreshCapabilities?(): Promise<void>;
}

export interface ChatPublicWebSearchProvider {
  readonly id: string;
  readonly enabled: boolean;
  /** `region`: ISO 3166 country the results should favour (the tenant's data residency, e.g. "IN"). */
  searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome>;
}

const CapabilityConfigSchema = z
  .object({
    FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: z
      .enum(["disabled", "http", "demo"])
      .default("disabled"),
    FEDERIS_CHAT_MULTIMODAL_ENDPOINT: z.string().url().optional(),
    FEDERIS_CHAT_MULTIMODAL_API_KEY: z.string().min(1).optional(),
    FEDERIS_CHAT_MULTIMODAL_API_KEY_FILE: z.string().min(1).optional(),
    FEDERIS_CHAT_MULTIMODAL_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(60_000),
    FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: z
      .enum(["disabled", "provider", "native", "demo", "searxng"])
      .default("native"),
    // SearXNG self-hosted instance URL (used when mode=searxng)
    FEDERIS_CHAT_SEARXNG_URL: z.string().url().optional(),
    FEDERIS_CHAT_BRAVE_SEARCH_API_KEY: z.string().min(1).optional(),
    FEDERIS_CHAT_BRAVE_SEARCH_API_KEY_FILE: z.string().min(1).optional(),
    FEDERIS_CHAT_ARTIFACT_STORE_MODE: z.enum(["memory", "s3"]).default("memory"),
    FEDERIS_CHAT_ARTIFACT_S3_ENDPOINT: z.string().url().optional(),
    FEDERIS_CHAT_ARTIFACT_S3_BUCKET: z.string().min(3).optional(),
    FEDERIS_CHAT_ARTIFACT_S3_REGION: z.string().default("us-east-1"),
    FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID_FILE: z.string().min(1).optional(),
    FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY_FILE: z.string().min(1).optional(),
    FEDERIS_CHAT_ARTIFACT_S3_FORCE_PATH_STYLE: z
      .union([z.boolean(), z.string()])
      .default(true)
      .transform((value) => value === true || value === "true"),
    FEDERIS_CHAT_MAX_UPLOAD_BYTES: z.coerce
      .number()
      .int()
      .min(1_048_576)
      .max(26_214_400)
      .default(10_485_760)
  })
  .superRefine((config, context) => {
    if (config.FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE === "http" && !config.FEDERIS_CHAT_MULTIMODAL_ENDPOINT) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_CHAT_MULTIMODAL_ENDPOINT"],
        message: "HTTP multimodal mode requires FEDERIS_CHAT_MULTIMODAL_ENDPOINT."
      });
    }
    if (
      config.FEDERIS_CHAT_ARTIFACT_STORE_MODE === "s3" &&
      (!config.FEDERIS_CHAT_ARTIFACT_S3_ENDPOINT ||
        !config.FEDERIS_CHAT_ARTIFACT_S3_BUCKET ||
        !config.FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID ||
        !config.FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["FEDERIS_CHAT_ARTIFACT_STORE_MODE"],
        message: "S3 artifact mode requires endpoint, bucket, access key, and secret key."
      });
    }
  });

const fromFile = (direct: unknown, file: unknown): string | undefined => {
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (typeof file !== "string" || !file.trim()) return undefined;
  const value = readFileSync(file.trim(), "utf8").trim();
  if (!value) throw new Error(`Mounted secret ${file} is empty.`);
  return value;
};

export type ChatCapabilityConfig = z.infer<typeof CapabilityConfigSchema>;

export const loadChatCapabilityConfig = (
  source: Record<string, unknown> = process.env
): ChatCapabilityConfig =>
  CapabilityConfigSchema.parse({
    ...source,
    FEDERIS_CHAT_MULTIMODAL_API_KEY: fromFile(
      source.FEDERIS_CHAT_MULTIMODAL_API_KEY,
      source.FEDERIS_CHAT_MULTIMODAL_API_KEY_FILE
    ),
    FEDERIS_CHAT_BRAVE_SEARCH_API_KEY: fromFile(
      source.FEDERIS_CHAT_BRAVE_SEARCH_API_KEY,
      source.FEDERIS_CHAT_BRAVE_SEARCH_API_KEY_FILE
    ),
    FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID: fromFile(
      source.FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID,
      source.FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID_FILE
    ),
    FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY: fromFile(
      source.FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY,
      source.FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY_FILE
    )
  });

const ArtifactResponseSchema = z.object({
  verdict: z.enum(["CLEAN", "REJECTED"]),
  derivedText: z.string().max(100_000).default(""),
  summary: z.string().max(2000)
});
const SearchResponseSchema = z.object({
  results: z
    .array(
      z.object({
        title: z.string().min(1).max(500),
        url: z.string().url(),
        excerpt: z.string().max(4000),
        score: z.number().min(0).max(1)
      })
    )
    .max(10)
});
const OptionalUrlStringSchema = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().url().optional()
);
type DuckDuckGoTopic = {
  FirstURL?: string;
  Text?: string;
  Result?: string;
  Topics?: DuckDuckGoTopic[];
};
const DuckDuckGoTopicSchema: z.ZodType<DuckDuckGoTopic, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({
    FirstURL: OptionalUrlStringSchema,
    Text: z.string().optional(),
    Result: z.string().optional(),
    Topics: z.array(DuckDuckGoTopicSchema).optional()
  })
);
const DuckDuckGoResponseSchema = z.object({
  AbstractText: z.string().optional(),
  AbstractURL: OptionalUrlStringSchema,
  Heading: z.string().optional(),
  RelatedTopics: z.array(DuckDuckGoTopicSchema).optional()
});
const MediaResponseSchema = z.object({
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "audio/wav", "audio/mpeg"]),
  dataBase64: z.string().min(1).max(35_000_000),
  summary: z.string().max(2000)
});

export class DisabledPublicWebSearchProvider implements ChatPublicWebSearchProvider {
  readonly id = "disabled-public-web-search";
  readonly enabled = false;
  // Callers (chat.ts) always check `.enabled` and reject with a 403 before
  // ever invoking this — reaching here at all means an upstream check was
  // skipped, which is a programming error worth throwing loudly for, not a
  // transient search failure to report through WebSearchOutcome.
  async searchPublicWeb(_input: { query: string; limit: number }): Promise<WebSearchOutcome> {
    void _input;
    throw new Error("Public-web search has not been enabled by an administrator.");
  }
}

export class MultimodalPublicWebSearchProvider implements ChatPublicWebSearchProvider {
  readonly id: string;

  constructor(private readonly provider: ChatMultimodalProvider) {
    this.id = `${provider.id}:public-web-search`;
  }

  // Read live: an HTTP gateway reports its capabilities after startup.
  get enabled(): boolean {
    return this.provider.capabilities.publicWebSearch;
  }

  async searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome> {
    if (!this.enabled) {
      throw new Error("The configured multimodal provider does not expose public-web search.");
    }
    // Defense in depth: the wrapped provider is expected to report its own
    // failures via WebSearchOutcome.error rather than throwing, but this
    // guards against a misbehaving/future implementation that throws anyway
    // — a search failure must never surface as an unhandled exception here.
    try {
      return await this.provider.searchPublicWeb(input);
    } catch (error) {
      return { results: [], error: errorMessage(error) };
    }
  }
}

const stripHtml = (value: string): string =>
  value
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const flattenDuckDuckGoTopics = (
  topics: z.infer<typeof DuckDuckGoTopicSchema>[] = []
): z.infer<typeof DuckDuckGoTopicSchema>[] =>
  topics.flatMap((topic) => [
    topic,
    ...flattenDuckDuckGoTopics(topic.Topics as z.infer<typeof DuckDuckGoTopicSchema>[] | undefined)
  ]);

export class NativePublicWebSearchProvider implements ChatPublicWebSearchProvider {
  readonly id = "native-public-web-search";
  readonly enabled = true;

  constructor(
    private readonly fetcher: typeof fetch,
    private readonly braveApiKey?: string
  ) {}

  async searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome> {
    const failures: string[] = [];

    // Prefer Brave Search when an API key is configured — richer, real-time results
    if (this.braveApiKey) {
      try {
        return { results: await this.braveSearch(input.query, input.limit, input.region) };
      } catch (error) {
        // Fall through to DuckDuckGo on Brave failure, but remember why in
        // case DuckDuckGo fails too — otherwise a Brave outage was silently
        // invisible as long as the DuckDuckGo fallback happened to work.
        failures.push(`Brave Search failed: ${errorMessage(error)}`);
      }
    }
    try {
      return { results: await this.duckDuckGoSearch(input.query, input.limit, input.region) };
    } catch (error) {
      failures.push(`DuckDuckGo failed: ${errorMessage(error)}`);
      return { results: [], error: failures.join("; ") };
    }
  }

  private async braveSearch(query: string, limit: number, region?: string): Promise<WebSearchResult[]> {
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    if (region) url.searchParams.set("country", region);
    url.searchParams.set("count", String(Math.min(limit, 10)));
    url.searchParams.set("safesearch", "moderate");
    url.searchParams.set("text_decorations", "false");

    const response = await this.fetcher(url, {
      headers: {
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": this.braveApiKey!
      }
    });
    if (!response.ok) throw new Error(`Brave Search responded with ${response.status}`);

    const BraveResultSchema = z.object({
      web: z.object({
        results: z.array(z.object({
          title: z.string(),
          url: z.string(),
          description: z.string().optional(),
          age: z.string().optional()
        })).optional()
      }).optional()
    });

    const json = BraveResultSchema.parse(await response.json());
    return (json.web?.results ?? []).slice(0, limit).map((item, idx) => ({
      title: item.title,
      url: item.url,
      excerpt: item.description ?? item.title,
      score: Math.max(0.5, 0.95 - idx * 0.07)
    }));
  }

  private async duckDuckGoSearch(query: string, limit: number, region?: string): Promise<WebSearchResult[]> {
    const url = new URL("https://api.duckduckgo.com/");
    url.searchParams.set("q", query);
    // DuckDuckGo regions are "<country>-<language>" ("in-en").
    if (region) url.searchParams.set("kl", `${region.toLowerCase()}-en`);
    url.searchParams.set("format", "json");
    url.searchParams.set("no_html", "1");
    url.searchParams.set("no_redirect", "1");
    url.searchParams.set("skip_disambig", "1");
    url.searchParams.set("kp", "1"); // safe search: moderate

    const response = await this.fetcher(url);
    if (!response.ok) {
      throw new Error(`Public web search returned ${response.status}.`);
    }
    const parsed = DuckDuckGoResponseSchema.parse(await response.json());
    const results: WebSearchResult[] = [];

    if (parsed.AbstractText && parsed.AbstractURL) {
      results.push({
        title: parsed.Heading || new URL(parsed.AbstractURL).hostname,
        url: parsed.AbstractURL,
        excerpt: parsed.AbstractText,
        score: 0.92
      });
    }

    for (const topic of flattenDuckDuckGoTopics(parsed.RelatedTopics).slice(0, limit)) {
      const topicUrl = topic.FirstURL;
      const excerpt = topic.Text || stripHtml(topic.Result ?? "");
      if (!topicUrl || !excerpt || results.some((r) => r.url === topicUrl)) continue;
      results.push({
        title: excerpt.split(" - ")[0]?.slice(0, 140) || new URL(topicUrl).hostname,
        url: topicUrl,
        excerpt,
        score: Math.max(0.45, 0.85 - results.length * 0.08)
      });
      if (results.length >= limit) break;
    }

    return results.slice(0, limit);
  }
}

export class DemoPublicWebSearchProvider implements ChatPublicWebSearchProvider {
  readonly id = "local-demo-public-web-search";
  readonly enabled = true;

  async searchPublicWeb(input: { query: string }): Promise<WebSearchOutcome> {
    return {
      results: [
        {
          title: "Federis local demonstration search result",
          url: "https://example.com/federis-search",
          excerpt: `Demonstration-only public result for: ${input.query}`,
          score: 0.72
        }
      ]
    };
  }
}

// No external multimodal service configured. Attached documents are still
// read in-process by the active document extractor (document-text-extraction.ts):
// text, PDF and Word built in; with the ingestion-connectors service also
// PowerPoint and Excel.
export class DisabledChatMultimodalProvider implements ChatMultimodalProvider {
  readonly id = "disabled";
  readonly capabilities = {
    binaryDocuments: true,
    imageAnalysis: false,
    voiceInput: false,
    voiceOutput: false,
    publicWebSearch: false,
    imageGeneration: false
  };
  private unavailable(): never {
    throw new Error("This governed capability has not been configured by an administrator.");
  }
  async processArtifact(input: {
    mediaType: string;
    bytes: Buffer;
    name: string;
    classification: Classification;
  }): Promise<ProcessedArtifact> {
    if (input.mediaType.startsWith("text/") || input.mediaType === "application/json") {
      return {
        verdict: "CLEAN",
        derivedText: input.bytes.toString("utf8").slice(0, 100_000),
        summary: `${input.name} validated as plain text`
      };
    }
    if (!input.mediaType.startsWith("image/") && !input.mediaType.startsWith("audio/") && resolveDocumentMimeType(input.name, input.mediaType)) {
      const { text } = await extractDocumentText(input.name, input.bytes, input.mediaType);
      if (!text.trim()) {
        throw new Error(`No text could be read from ${input.name} — it may be a scanned image without a text layer.`);
      }
      return {
        verdict: "CLEAN",
        derivedText: text.slice(0, 100_000),
        summary: `${input.name} text extracted`
      };
    }
    if (input.mediaType.includes("officedocument")) {
      throw new Error(`${input.name}: PowerPoint and Excel files can't be read on this deployment. Attach a PDF or Word (.docx) version instead.`);
    }
    return this.unavailable();
  }
  async searchPublicWeb(_input: { query: string; limit: number }): Promise<WebSearchOutcome> {
    void _input;
    return this.unavailable();
  }
  async generateImage(_input: {
    prompt: string;
    aspectRatio: string;
    classification: Classification;
  }): Promise<GeneratedMedia> {
    void _input;
    return this.unavailable();
  }
  async synthesizeSpeech(_input: {
    text: string;
    voice: string;
    classification: Classification;
  }): Promise<GeneratedMedia> {
    void _input;
    return this.unavailable();
  }
}

const GatewayCapabilitiesSchema = z.object({
  binaryDocuments: z.boolean(),
  imageAnalysis: z.boolean(),
  voiceInput: z.boolean(),
  voiceOutput: z.boolean(),
  publicWebSearch: z.boolean(),
  imageGeneration: z.boolean()
});

export class HttpChatMultimodalProvider implements ChatMultimodalProvider {
  readonly id = "http-multimodal-gateway";
  // What the gateway reports at GET /v1/capabilities (refreshCapabilities),
  // so chat offers only what it actually serves. A gateway without that
  // endpoint keeps the full contract it has always been assumed to serve.
  capabilities: ChatMultimodalProvider["capabilities"] = {
    binaryDocuments: true,
    imageAnalysis: true,
    voiceInput: true,
    voiceOutput: true,
    publicWebSearch: true,
    imageGeneration: true
  };

  constructor(
    private readonly options: {
      endpoint: string;
      apiKey?: string;
      timeoutMs: number;
      fetcher: typeof fetch;
    }
  ) {}

  async processArtifact(input: {
    name: string;
    mediaType: string;
    bytes: Buffer;
    classification: Classification;
  }): Promise<ProcessedArtifact> {
    return ArtifactResponseSchema.parse(
      await this.post("/v1/artifacts/process", {
        ...input,
        bytes: undefined,
        dataBase64: input.bytes.toString("base64")
      })
    );
  }

  async searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome> {
    try {
      return { results: SearchResponseSchema.parse(await this.post("/v1/search", input)).results };
    } catch (error) {
      return { results: [], error: errorMessage(error) };
    }
  }

  async generateImage(input: {
    prompt: string;
    aspectRatio: string;
    classification: Classification;
  }): Promise<GeneratedMedia> {
    const parsed = MediaResponseSchema.parse(await this.post("/v1/images/generate", input));
    return { mediaType: parsed.mediaType, bytes: Buffer.from(parsed.dataBase64, "base64"), summary: parsed.summary };
  }

  async synthesizeSpeech(input: {
    text: string;
    voice: string;
    classification: Classification;
  }): Promise<GeneratedMedia> {
    const parsed = MediaResponseSchema.parse(await this.post("/v1/audio/speech", input));
    return { mediaType: parsed.mediaType, bytes: Buffer.from(parsed.dataBase64, "base64"), summary: parsed.summary };
  }

  async refreshCapabilities(): Promise<void> {
    let response: Response;
    try {
      response = await this.request("GET", "/v1/capabilities");
    } catch {
      return; // unreachable now — keep what was last known
    }
    if (response.status === 404) return;
    const parsed = response.ok ? GatewayCapabilitiesSchema.safeParse(await response.json().catch(() => undefined)) : undefined;
    if (parsed?.success) this.capabilities = parsed.data;
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const response = await this.request("POST", path, body);
    if (!response.ok) {
      // The gateway's own reason ("No text could be read from scan.pdf …") when it gives one.
      const reason = await response.json().then((b: { error?: unknown }) => (typeof b?.error === "string" ? b.error : undefined)).catch(() => undefined);
      throw new Error(reason ?? `Multimodal gateway returned ${response.status}.`);
    }
    return await response.json();
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const response = await this.options.fetcher(`${this.options.endpoint.replace(/\/$/, "")}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });
      // Read the body inside the timeout window.
      const bytes = await response.arrayBuffer();
      return new Response(bytes, { status: response.status, headers: response.headers });
    } finally {
      clearTimeout(timeout);
    }
  }
}

const demoPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

export class DemoChatMultimodalProvider implements ChatMultimodalProvider {
  readonly id = "local-demo-adapter";
  readonly capabilities = {
    binaryDocuments: true,
    imageAnalysis: true,
    voiceInput: true,
    voiceOutput: true,
    publicWebSearch: true,
    imageGeneration: true
  };
  async processArtifact(input: {
    name: string;
    mediaType: string;
    bytes: Buffer;
  }): Promise<ProcessedArtifact> {
    const isText = input.mediaType.startsWith("text/") || input.mediaType === "application/json";
    const isAudio = input.mediaType.startsWith("audio/");
    return {
      verdict: "CLEAN",
      derivedText: isText
        ? input.bytes.toString("utf8").slice(0, 100_000)
        : isAudio
          ? "Voice note transcribed by the local demonstration adapter."
          : `Governed ${input.mediaType.startsWith("image/") ? "image" : "document"} ${input.name} was validated by the local demonstration adapter.`,
      summary: isAudio ? "Voice note transcribed" : `${input.name} validated for governed chat`
    };
  }
  async searchPublicWeb(input: { query: string }): Promise<WebSearchOutcome> {
    return {
      results: [
        {
          title: "Federis local demonstration search result",
          url: "https://example.com/federis-search",
          excerpt: `Demonstration-only public result for: ${input.query}`,
          score: 0.72
        }
      ]
    };
  }
  async generateImage(): Promise<GeneratedMedia> {
    return { mediaType: "image/png", bytes: demoPng, summary: "Image generated by the local demonstration adapter" };
  }
  async synthesizeSpeech(): Promise<GeneratedMedia> {
    const wavHeader = Buffer.alloc(44);
    wavHeader.write("RIFF", 0);
    wavHeader.writeUInt32LE(36, 4);
    wavHeader.write("WAVEfmt ", 8);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(8000, 24);
    wavHeader.writeUInt32LE(16000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write("data", 36);
    wavHeader.writeUInt32LE(0, 40);
    return { mediaType: "audio/wav", bytes: wavHeader, summary: "Speech synthesized by the local demonstration adapter" };
  }
}

export const buildChatMultimodalProvider = (
  config: ChatCapabilityConfig,
  fetcher: typeof fetch
): ChatMultimodalProvider =>
  config.FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE === "http"
    ? new HttpChatMultimodalProvider({
        endpoint: config.FEDERIS_CHAT_MULTIMODAL_ENDPOINT!,
        ...(config.FEDERIS_CHAT_MULTIMODAL_API_KEY
          ? { apiKey: config.FEDERIS_CHAT_MULTIMODAL_API_KEY }
          : {}),
        timeoutMs: config.FEDERIS_CHAT_MULTIMODAL_TIMEOUT_MS,
        fetcher
      })
    : config.FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE === "demo"
      ? new DemoChatMultimodalProvider()
      : new DisabledChatMultimodalProvider();

// ── SearXNG self-hosted web search provider ────────────────────────────────
// Queries a self-hosted SearXNG instance — fully sovereign, no external calls.
// SearXNG is actively maintained (https://github.com/searxng/searxng), Apache-2.0.
// Run it as its own service and point the web-search setting at it.

export class SearXngPublicWebSearchProvider implements ChatPublicWebSearchProvider {
  readonly id = "searxng-self-hosted";
  readonly enabled = true;

  constructor(
    private readonly baseUrl: string,
    private readonly fetcher: typeof fetch
  ) {}

  async searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome> {
    const url = new URL("/search", this.baseUrl.replace(/\/$/, ""));
    url.searchParams.set("q", input.query);
    url.searchParams.set("format", "json");
    url.searchParams.set("engines", "general");
    // A locale ("en-IN") makes SearXNG's engines search that country's
    // results; plain "en" is their global default.
    url.searchParams.set("language", input.region ? `en-${input.region}` : "en");
    url.searchParams.set("safesearch", "1");

    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "user-agent": "Federis AI/1.0" }
      });
      if (!response.ok) throw new Error(`SearXNG returned ${response.status}`);

      const SearxResultSchema = z.object({
        results: z.array(z.object({
          title: z.string().optional(),
          url: z.string().url(),
          content: z.string().optional()
        })).optional()
      });

      const parsed = SearxResultSchema.parse(await response.json());
      return {
        results: (parsed.results ?? [])
          .slice(0, input.limit)
          .map((r, idx) => ({
            title: r.title ?? new URL(r.url).hostname,
            url: r.url,
            excerpt: r.content ?? r.title ?? r.url,
            score: Math.max(0.5, 0.95 - idx * 0.08)
          }))
      };
    } catch (error) {
      // This used to be a bare `catch { return []; }` — indistinguishable
      // from SearXNG genuinely finding nothing. Report the real reason
      // (unreachable, non-2xx, malformed JSON) so the caller can log/audit
      // it instead of that silently looking like an empty result set.
      return { results: [], error: errorMessage(error) };
    }
  }
}


// Vision works exactly like an ordinary chat model — deployed the same
// way, selected the same way (as the conversation's own `model`, no
// separate role/assignment surface). The only place capability shows up is
// the end-user chat UI: image upload/generation options are shown or
// hidden per the conversation's own selected model's declared capability
// profile (ApprovedModelRecordSchema.inputModalities/outputModalities, set
// at deploy time and informed by real HF/provider capability discovery —
// see capability-discovery.ts), capped by what its serving runtime can
// carry (runtimeSupportsModality). This decorator wraps whatever provider
// buildChatMultimodalProvider already constructed (http/demo/disabled,
// unchanged):
//   - an image upload in a conversation pinned to a model that can see
//     images is analyzed by that model. When that call fails the upload
//     fails with the real error — a configured vision model silently
//     replaced by a generic analyzer would hand the chat a description no
//     model produced.
//   - image generation in a conversation pinned to a model that generates
//     images in its own runtime (a Triton diffusion deployment) is served
//     by that model.
// Anything else goes to the wrapped provider exactly as before.
//
// Called directly rather than through InferenceProvider.generate() — that
// interface's `question: string` shape has no image concept, and adding one
// would ripple into every other InferenceProvider call site (RAG answering,
// intent classification, reranking) for a capability only chat needs. Same
// "own dedicated call path" precedent as LlmReranker for the search role.
// Per runtime: Triton models through their KServe v2 /infer endpoint (image
// parts inside the `messages` tensor — the Triton serving image's vllm
// backend), everything else through the OpenAI-compatible /chat/completions
// convention ExternalOpenAiCompatibleInferenceAdapter uses.
/**
 * The model name an OpenAI-compatible endpoint serves: Model Factory's vLLM
 * deploys run `--served-model-name <catalog id>` (providerModelId holds the
 * Hugging Face repo id there — vLLM 404s on it); every other endpoint serves
 * its providerModelId. The gateway applies the same rule.
 */
const servedModelName = (model: ConversationModelTarget): string =>
  model.runtimeTarget === "vllm" && model.endpointUrl ? model.id : model.providerModelId;

export type ConversationModelTarget = {
  id: string;
  endpointUrl: string;
  providerModelId: string;
  runtimeTarget?: string;
  tritonBackend?: ModalityServingTarget["tritonBackend"];
  inputModalities?: string[];
  outputModalities?: string[];
  /** The model's own credential (external endpoints), sent the way its API expects. */
  apiKey?: string;
};

export type ConversationModelResolver = (modelId: string) => Promise<ConversationModelTarget | undefined>;

const VisionAnalysisResponseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1)
});

const AnthropicMessageResponseSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }))
});

// Where a model's chat endpoint is and how it authenticates, by the same
// conventions the inference gateway uses: a self-hosted engine's endpointUrl
// is an SDK-style base URL (.../v1); an external_openai or
// external_anthropic endpointUrl is the complete URL to POST to, with the
// model's own key as `api-key` (Azure OpenAI / Foundry) or `x-api-key`
// (Anthropic's Messages API).
const chatEndpointFor = (model: ConversationModelTarget): { url: string; headers: Record<string, string> } => {
  if (model.runtimeTarget === "external_anthropic") {
    return {
      url: model.endpointUrl,
      headers: { "anthropic-version": "2023-06-01", ...(model.apiKey ? { "x-api-key": model.apiKey } : {}) }
    };
  }
  if (model.runtimeTarget === "external_openai") {
    return { url: model.endpointUrl, headers: model.apiKey ? { "api-key": model.apiKey } : {} };
  }
  return { url: `${model.endpointUrl.replace(/\/+$/, "")}/chat/completions`, headers: {} };
};

const GENERATED_IMAGE_DATA_URI = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/u;

const visionPrompt = (name: string): string =>
  `Describe the contents of this image (${name}) factually, for use as context in a governed banking chat assistant, and transcribe any text visible in it verbatim. Do not speculate beyond what is visible.`;

// A question about an image, answered from the image itself; its text is
// read out in full when the question needs it.
const questionVisionPrompt = (name: string, question: string): string =>
  [
    `A user of a governed banking chat assistant asks about this image (${name}):`,
    `"${question.slice(0, 2000)}"`,
    "",
    "Answer from what is visible in the image only, reading it closely. When the question needs the image's text, transcribe that text verbatim and completely, keeping its structure. Do not speculate beyond what is visible."
  ].join("\n");

// Room for a description with the image's text, and for a full transcription.
const DESCRIPTION_MAX_TOKENS = 1200;
const READING_MAX_TOKENS = 2000;

const canSeeImages = (model: ConversationModelTarget): boolean =>
  runtimeSupportsModality(model, "image", "input") !== false && (model.inputModalities?.includes("image") ?? false);

const canGenerateImagesInRuntime = (model: ConversationModelTarget): boolean =>
  generatesImagesInRuntime(model) && (model.outputModalities?.includes("image") ?? false);

export class VisionModelUnavailableError extends Error {
  constructor(modelId: string, detail: string) {
    super(`The conversation's vision model "${modelId}" could not analyze the image: ${detail}`);
    this.name = "VisionModelUnavailableError";
  }
}

export class PerConversationVisionMultimodalProvider implements ChatMultimodalProvider {
  readonly id: string;

  constructor(
    private readonly fallback: ChatMultimodalProvider,
    private readonly resolveConversationModel: ConversationModelResolver,
    private readonly fetcher: typeof fetch,
    private readonly timeoutMs = 60_000,
    // Diffusion runs tens of seconds per image on a shared GPU.
    private readonly generationTimeoutMs = 180_000
  ) {
    this.id = `per-conversation-vision:${fallback.id}`;
  }

  // Advertises image analysis as potentially available — whether the
  // conversation's own selected model actually supports it is a
  // per-request decision the un-model-scoped capabilities getter can't
  // know (see chat.ts's per-conversation gate, which is the real check).
  // Read live: the wrapped provider may learn its capabilities after startup.
  get capabilities(): ChatMultimodalProvider["capabilities"] {
    return { ...this.fallback.capabilities, imageAnalysis: true };
  }

  refreshCapabilities(): Promise<void> {
    return this.fallback.refreshCapabilities?.() ?? Promise.resolve();
  }

  /** True when `modelId` generates images itself (see generateImage). */
  async generatesImagesFor(modelId: string): Promise<boolean> {
    const model = await this.resolveConversationModel(modelId).catch(() => undefined);
    return model ? canGenerateImagesInRuntime(model) : false;
  }

  async takesReferenceImages(modelId: string): Promise<boolean> {
    const model = await this.resolveConversationModel(modelId).catch(() => undefined);
    return model && canGenerateImagesInRuntime(model) ? (await this.declaredInputs(model)).has("reference_image") : false;
  }

  // A diffusion deployment's declared input tensors (Triton's /config). A
  // deployment from before the optional reference_image/aspect_ratio
  // inputs existed takes only the prompt, and Triton rejects any input it
  // doesn't declare — so only what it declares is sent. Cached briefly;
  // unreadable counts as the prompt alone.
  private readonly inputsCache = new Map<string, { inputs: Set<string>; expiresAt: number }>();

  private async declaredInputs(model: ConversationModelTarget & { endpointUrl: string }): Promise<Set<string>> {
    const cached = this.inputsCache.get(model.endpointUrl);
    if (cached && cached.expiresAt > Date.now()) return cached.inputs;
    let inputs = new Set(["text_input"]);
    try {
      const response = await this.fetcher(resolveTritonInferUrl(model.endpointUrl, model.id).replace(/\/infer$/u, "/config"), {
        signal: AbortSignal.timeout(5_000)
      });
      if (response.ok) {
        const body = (await response.json()) as { input?: Array<{ name?: unknown }> };
        inputs = new Set((body.input ?? []).flatMap((tensor) => (typeof tensor.name === "string" ? [tensor.name] : [])));
      }
    } catch {
      // keep the prompt-only default
    }
    this.inputsCache.set(model.endpointUrl, { inputs, expiresAt: Date.now() + 60_000 });
    return inputs;
  }

  async processArtifact(input: {
    name: string;
    mediaType: string;
    bytes: Buffer;
    classification: Classification;
    modelId?: string;
  }): Promise<ProcessedArtifact> {
    if (input.mediaType.startsWith("image/") && input.modelId) {
      const model = await this.resolveConversationModel(input.modelId);
      if (model && canSeeImages(model)) {
        const description = await this.describeImage(model, input.mediaType, input.bytes, visionPrompt(input.name), DESCRIPTION_MAX_TOKENS).catch((error: unknown) => {
          throw new VisionModelUnavailableError(model.id, errorMessage(error));
        });
        return { verdict: "CLEAN", derivedText: description, summary: `${input.name} analyzed by ${model.id}.` };
      }
    }
    return this.fallback.processArtifact(input);
  }

  async readImage(input: { modelId: string; name: string; mediaType: string; bytes: Buffer; question: string }): Promise<string | undefined> {
    const model = await this.resolveConversationModel(input.modelId).catch(() => undefined);
    if (!model || !canSeeImages(model)) return undefined;
    return this.describeImage(model, input.mediaType, input.bytes, questionVisionPrompt(input.name, input.question), READING_MAX_TOKENS);
  }

  private async describeImage(model: ConversationModelTarget, mediaType: string, bytes: Buffer, prompt: string, maxTokens: number): Promise<string> {
    const imageUrl = `data:${mediaType};base64,${bytes.toString("base64")}`;
    const content = [
      { type: "text" as const, text: prompt },
      { type: "image_url" as const, image_url: { url: imageUrl } }
    ];
    const text = await this.readImageOnModel(model, prompt, content, mediaType, bytes, maxTokens);
    const description = text?.trim();
    if (!description) throw new Error("the model returned no description.");
    return description;
  }

  private async readImageOnModel(
    model: ConversationModelTarget,
    prompt: string,
    content: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>,
    mediaType: string,
    bytes: Buffer,
    maxTokens: number
  ): Promise<string | undefined> {
    if (model.runtimeTarget === "triton") {
      return readTritonTextOutput(
        await this.postJson(
          resolveTritonInferUrl(model.endpointUrl, model.id),
          buildTritonInferRequestBody({ prompt, messages: [{ role: "user", content }], temperature: 0.2, maxTokens }),
          this.timeoutMs
        )
      );
    }
    const endpoint = chatEndpointFor(model);
    if (model.runtimeTarget === "external_anthropic") {
      const response = AnthropicMessageResponseSchema.parse(
        await this.postJson(
          endpoint.url,
          {
            model: model.providerModelId,
            max_tokens: maxTokens,
            temperature: 0.2,
            messages: [
              {
                role: "user",
                content: [
                  { type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } },
                  { type: "text", text: prompt }
                ]
              }
            ]
          },
          this.timeoutMs,
          endpoint.headers
        )
      );
      return response.content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");
    }
    return VisionAnalysisResponseSchema.parse(
      await this.postJson(
        endpoint.url,
        { model: servedModelName(model), messages: [{ role: "user", content }], temperature: 0.2, max_tokens: maxTokens },
        this.timeoutMs,
        endpoint.headers
      )
    ).choices[0]!.message.content;
  }

  private async postJson(url: string, body: unknown, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`model endpoint returned ${response.status}${detail ? `: ${detail}` : ""}.`);
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async searchPublicWeb(input: { query: string; limit: number; region?: string }): Promise<WebSearchOutcome> {
    return this.fallback.searchPublicWeb(input);
  }

  /**
   * With `modelId` naming a model that generates images in its own runtime,
   * that model renders `prompt` (the caller has already governed it);
   * otherwise the wrapped provider does, as before.
   */
  async generateImage(input: {
    prompt: string;
    aspectRatio: string;
    classification: Classification;
    modelId?: string;
    referenceImage?: { mediaType: string; bytes: Buffer };
  }): Promise<GeneratedMedia> {
    const model = input.modelId ? await this.resolveConversationModel(input.modelId) : undefined;
    if (!model || !canGenerateImagesInRuntime(model)) {
      const { modelId: _modelId, referenceImage: _referenceImage, ...rest } = input;
      void _modelId;
      void _referenceImage;
      return this.fallback.generateImage(rest);
    }
    const declared = await this.declaredInputs(model);
    const output = readTritonTextOutput(
      await this.postJson(
        resolveTritonInferUrl(model.endpointUrl, model.id),
        buildTritonDiffusionRequestBody(input.prompt, {
          ...(declared.has("aspect_ratio") ? { aspectRatio: input.aspectRatio } : {}),
          ...(input.referenceImage && declared.has("reference_image")
            ? { referenceImage: `data:${input.referenceImage.mediaType};base64,${input.referenceImage.bytes.toString("base64")}` }
            : {})
        }),
        this.generationTimeoutMs
      )
    );
    const match = output ? GENERATED_IMAGE_DATA_URI.exec(output) : null;
    if (!match) {
      throw new Error(
        output?.startsWith("data:video/")
          ? `"${model.id}" generates video, not images.`
          : `"${model.id}" returned no image.`
      );
    }
    return {
      mediaType: match[1] as GeneratedMedia["mediaType"],
      bytes: Buffer.from(match[2]!, "base64"),
      summary: `Image generated by ${model.id}.`
    };
  }

  async synthesizeSpeech(input: { text: string; voice: string; classification: Classification }): Promise<GeneratedMedia> {
    return this.fallback.synthesizeSpeech(input);
  }
}

export const buildChatPublicWebSearchProvider = (
  config: ChatCapabilityConfig,
  multimodalProvider: ChatMultimodalProvider,
  fetcher: typeof fetch
): ChatPublicWebSearchProvider => {
  switch (config.FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE) {
    case "provider":
      return new MultimodalPublicWebSearchProvider(multimodalProvider);
    case "native":
      return new NativePublicWebSearchProvider(fetcher, config.FEDERIS_CHAT_BRAVE_SEARCH_API_KEY);
    case "demo":
      return new DemoPublicWebSearchProvider();
    case "searxng":
      return new SearXngPublicWebSearchProvider(
        config.FEDERIS_CHAT_SEARXNG_URL ?? "http://searxng.search.svc.cluster.local:8080",
        fetcher
      );
    case "disabled":
      return new DisabledPublicWebSearchProvider();
  }
};
