import { timingSafeEqual } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod/v3";

/**
 * Federis multimodal gateway: the external service behind the API's
 * FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE=http (HttpChatMultimodalProvider in
 * apps/api/src/infrastructure/chat-capabilities.ts). It reads what users
 * attach in chat — documents of any format the document-extraction service
 * reads (Apache Tika server, the ingestion-connectors integration), scanned
 * PDFs and images by OCR — and reports what it serves at GET /v1/capabilities
 * so chat offers only that. Voice, read-aloud, web search and image
 * generation answer 501 until an engine is configured for them; chat's web
 * search (SearXNG) and image generation (Model Factory diffusion models) are
 * served by the API itself.
 */
export type GatewayConfig = {
  tikaUrl: string;
  tikaTimeoutMs: number;
  /** Bearer token callers must send; unset = mesh identity only (AuthorizationPolicy). */
  token?: string;
  maxBytes: number;
};

export const loadGatewayConfig = (env: NodeJS.ProcessEnv): GatewayConfig => {
  const parsed = z
    .object({
      MULTIMODAL_GATEWAY_TIKA_URL: z.string().url(),
      MULTIMODAL_GATEWAY_TIKA_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
      MULTIMODAL_GATEWAY_TOKEN: z.string().min(16).optional(),
      MULTIMODAL_GATEWAY_MAX_BYTES: z.coerce.number().int().positive().default(35_000_000)
    })
    .parse(env);
  return {
    tikaUrl: parsed.MULTIMODAL_GATEWAY_TIKA_URL.replace(/\/+$/u, ""),
    tikaTimeoutMs: parsed.MULTIMODAL_GATEWAY_TIKA_TIMEOUT_MS,
    ...(parsed.MULTIMODAL_GATEWAY_TOKEN ? { token: parsed.MULTIMODAL_GATEWAY_TOKEN } : {}),
    maxBytes: parsed.MULTIMODAL_GATEWAY_MAX_BYTES
  };
};

export const CAPABILITIES = {
  binaryDocuments: true,
  imageAnalysis: true,
  voiceInput: false,
  voiceOutput: false,
  publicWebSearch: false,
  imageGeneration: false
} as const;

const ArtifactRequestSchema = z.object({
  name: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(200),
  dataBase64: z.string().min(1),
  classification: z.string().min(1)
});

const MAX_DERIVED_CHARS = 100_000;

class GatewayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const tokenMatches = (header: string | undefined, token: string): boolean => {
  const presented = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
};

const OPEN_ROUTES = new Set(["/healthz", "/readyz"]);

export const buildGateway = (config: GatewayConfig, fetcher: typeof fetch = fetch): FastifyInstance => {
  const app = Fastify({ logger: true, bodyLimit: Math.ceil(config.maxBytes * 1.4) + 4096 });

  // Only the probes are open. The check reads the matched route, not the raw
  // URL: the router decodes percent-encoding ("/%761/capabilities" reaches
  // "/v1/capabilities"), so a prefix test on request.url could be skipped.
  app.addHook("onRequest", async (request, reply) => {
    if (!config.token || OPEN_ROUTES.has(request.routeOptions.url ?? "")) return;
    if (!tokenMatches(request.headers.authorization, config.token)) {
      return reply.status(401).send({ error: "Unauthorized." });
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof GatewayError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof z.ZodError) return reply.status(400).send({ error: "Invalid request.", issues: error.issues });
    request.log.error({ err: error }, "request failed");
    return reply.status(error.statusCode ?? 500).send({ error: error.statusCode ? error.message : "The gateway failed to process the request." });
  });

  const tika = async (name: string, mediaType: string, bytes: Buffer): Promise<string> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.tikaTimeoutMs);
    let response: Response;
    try {
      response = await fetcher(`${config.tikaUrl}/tika`, {
        method: "PUT",
        headers: { accept: "text/plain; charset=utf-8", "content-type": mediaType },
        body: new Uint8Array(bytes),
        signal: controller.signal
      });
      if (response.status === 415 || response.status === 422) {
        throw new GatewayError(415, `${name}: this file format can't be read.`);
      }
      if (!response.ok) throw new GatewayError(502, `${name}: the document extraction service answered HTTP ${response.status}.`);
      return (await response.text()).replace(/\n{3,}/gu, "\n\n").trim();
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(502, `${name}: the document extraction service is unreachable.`);
    } finally {
      clearTimeout(timeout);
    }
  };

  app.get("/healthz", async () => ({ status: "ok" }));

  // Ready when the extraction service answers.
  app.get("/readyz", async (_request, reply) => {
    try {
      const response = await fetcher(`${config.tikaUrl}/version`, { signal: AbortSignal.timeout(3_000) });
      return response.ok ? { status: "ready" } : reply.status(503).send({ status: "extraction service not ready" });
    } catch {
      return reply.status(503).send({ status: "extraction service unreachable" });
    }
  });

  app.get("/v1/capabilities", async () => CAPABILITIES);

  app.post("/v1/artifacts/process", async (request) => {
    const input = ArtifactRequestSchema.parse(request.body);
    const bytes = Buffer.from(input.dataBase64, "base64");
    if (bytes.byteLength === 0) throw new GatewayError(400, `${input.name} is empty.`);
    if (bytes.byteLength > config.maxBytes) throw new GatewayError(413, `${input.name} exceeds the gateway's upload limit.`);
    const mediaType = input.mediaType.toLowerCase().split(";")[0]!.trim();

    if (mediaType.startsWith("audio/")) {
      throw new GatewayError(501, "Voice messages aren't enabled on this deployment.");
    }
    const text =
      (mediaType.startsWith("text/") && mediaType !== "text/html") || mediaType === "application/json"
        ? bytes.toString("utf8").trim()
        : await tika(input.name, mediaType, bytes);
    if (!text) {
      throw new GatewayError(
        422,
        mediaType.startsWith("image/")
          ? `No text could be read from ${input.name}.`
          : `No text could be read from ${input.name} — it may be an empty or unreadable scan.`
      );
    }
    return {
      verdict: "CLEAN",
      derivedText: text.slice(0, MAX_DERIVED_CHARS),
      summary: mediaType.startsWith("image/") ? `Text read from ${input.name} by OCR` : `${input.name} text extracted`
    };
  });

  const notServed = (what: string) => async () => {
    throw new GatewayError(501, `${what} isn't enabled on this deployment.`);
  };
  app.post("/v1/search", notServed("Web search through the multimodal gateway"));
  app.post("/v1/images/generate", notServed("Image generation through the multimodal gateway"));
  app.post("/v1/audio/speech", notServed("Read aloud"));

  return app;
};
