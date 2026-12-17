import {
  AUTO_MODEL_ID,
  ClassificationSchema,
  isAutoModel,
  QueryResponseSchema,
  RegionSchema,
  runtimeSupportsToolCalling,
  ToolConversationSchema,
  type ToolCall,
  type ToolConversation,
  type Classification,
  type ConversationTurn,
  type Region
} from "@federis/contracts";
import type { FastifyError, FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { OutgoingHttpHeaders } from "node:http";
import { randomUUID } from "node:crypto";
import multipart from "@fastify/multipart";
import { z } from "zod/v3";

import { gatherPublicWebEvidence, webSearchRegionFor } from "../application/public-web-evidence.js";
import { TOOL_INPUT_CHUNK_CHARS, ToolTurnUnavailableError } from "../application/query-service.js";
import { resolveChatModalitySupport } from "../infrastructure/capability-discovery.js";
import { detectObjects, PerceptionModelError, transcribeAudio } from "../infrastructure/perception-client.js";
import type { ContentModerationProvider } from "../infrastructure/content-moderation.js";
import { validateArtifactBytes } from "../infrastructure/chat-artifacts.js";
import { documentTextExtractor, extractDocumentText, resolveDocumentMimeType } from "../infrastructure/document-text-extraction.js";
import { fitImage } from "../infrastructure/image-resize.js";
import type { ChatOwner } from "../infrastructure/chat-repository.js";
import { buildEmbeddingAdapter } from "../infrastructure/embedding-adapter.js";
import { fetchRemoteImage, RemoteImageFetchError } from "../infrastructure/remote-image-fetch.js";
import { buildIntegrationFetcher } from "../infrastructure/integration-fetch.js";
import { evaluateModelDeploymentEligibility } from "../infrastructure/model-governance.js";
import { pairModelsForUser } from "./model-pairing.js";
import { chatCompletionFormat, responsesFormat, type CompletionFormat, type CompletionResult } from "./openai-formats.js";
import { ResponsesRequestSchema, responsesToChatRequest } from "./openai-responses-request.js";
import {
  apiOwner,
  deleteApiFile,
  deleteStoredResponse,
  loadApiFile,
  loadStoredResponse,
  saveStoredResponse,
  storeApiFile
} from "./openai-stored-content.js";
import { findDirectoryUser } from "./directory-user.js";
import { checkModelReady } from "./model-readiness.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { isPostgresPoolTimeout } from "../infrastructure/postgres-pool.js";
import { LOCAL_DEMO_BANK_TENANT_ID, organizationTenantOr } from "../domain/defaults.js";

const OpenAiMessageContentPartSchema = z
  .object({
    text: z.string().optional()
  })
  .passthrough();

const OpenAiMessageSchema = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    // Optional: an assistant message carrying tool_calls may omit it.
    content: z
      .union([
        z.string(),
        z.array(OpenAiMessageContentPartSchema),
        z.null()
      ])
      .optional()
  })
  .passthrough();

const OpenAiChatCompletionRequestSchema = z
  .object({
    model: z.string().min(1),
    messages: z.array(OpenAiMessageSchema).min(1),
    stream: z.boolean().optional(),
    stream_options: z.object({ include_usage: z.boolean().optional() }).passthrough().nullish(),
    user: z.string().min(1).optional(),
    max_tokens: z.number().int().min(1).max(32768).optional(),
    // OpenAI's newer name for max_tokens.
    max_completion_tokens: z.number().int().min(1).max(32768).optional(),
    temperature: z.number().min(0).max(2).nullish(),
    top_p: z.number().gt(0).max(1).nullish(),
    stop: z.union([z.string().min(1), z.array(z.string().min(1)).max(4)]).nullish(),
    n: z.number().int().min(1).nullish(),
    tools: z.array(z.record(z.unknown())).nullish(),
    tool_choice: z.unknown().optional()
  })
  .passthrough();

type OpenAiChatCompletionRequest = z.infer<
  typeof OpenAiChatCompletionRequestSchema
>;
const OpenAiEmbeddingRequestSchema = z
  .object({
    model: z.string().min(1),
    input: z.union([z.string(), z.array(z.string().min(1)).min(1)]),
    user: z.string().min(1).optional()
  })
  .passthrough();
type OpenAiEmbeddingRequest = z.infer<typeof OpenAiEmbeddingRequestSchema>;

const DetectionRequestSchema = z.object({
  model: z.string().min(1),
  // A base64 data:image/... URI, or an http(s) URL fetched under FEDERIS_REMOTE_IMAGE_FETCH.
  image: z.string().min(1),
  labels: z.array(z.string().trim().min(1).max(100)).min(1).max(32),
  threshold: z.number().min(0).max(1).optional(),
  user: z.string().min(1).optional()
});

const AudioRequestSchema = z.object({
  model: z.string().min(1),
  language: z.string().regex(/^[a-z]{2,3}$/u, "language must be an ISO-639-1 code such as en or hi").optional(),
  response_format: z.enum(["json", "text", "verbose_json"]).default("json"),
  user: z.string().min(1).optional()
});

// The formats whisper_backend decodes (miniaudio): by declared type, else by file extension.
const AUDIO_TYPES: Record<string, string> = {
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/flac": "audio/flac",
  "audio/x-flac": "audio/flac",
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/ogg": "audio/ogg"
};
const AUDIO_EXTENSIONS: Record<string, string> = { wav: "audio/wav", flac: "audio/flac", mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg" };
const audioMediaType = (name: string, declared: string): string | undefined =>
  AUDIO_TYPES[declared.toLowerCase().split(";")[0]!.trim()] ?? AUDIO_EXTENSIONS[name.toLowerCase().split(".").at(-1) ?? ""];

const ModerationRequestSchema = z.object({
  model: z.string().min(1).optional(),
  input: z.union([
    z.string().min(1),
    z.array(z.string().min(1)).min(1).max(32),
    z
      .array(
        z.union([
          z.object({ type: z.literal("text"), text: z.string().min(1) }),
          z.object({ type: z.literal("image_url"), image_url: z.union([z.string(), z.object({ url: z.string() })]) })
        ])
      )
      .min(1)
      .max(16)
  ]),
  user: z.string().min(1).optional()
});

const fileObject = (file: { id: string; name: string; bytes: number; createdAt: number }, purpose?: string) => ({
  id: file.id,
  object: "file",
  bytes: file.bytes,
  created_at: file.createdAt,
  filename: file.name,
  purpose: purpose ?? "user_data",
  status: "processed"
});

const ImageGenerationRequestSchema = z.object({
  model: z.string().min(1),
  prompt: z.string().trim().min(1).max(4000),
  n: z.number().int().min(1).default(1),
  size: z.string().regex(/^(auto|\d{2,5}x\d{2,5})$/u, "size must be WIDTHxHEIGHT or auto").default("auto"),
  response_format: z.enum(["b64_json", "url"]).default("b64_json"),
  user: z.string().min(1).optional()
});

// The supported aspect ratio closest to a requested WIDTHxHEIGHT.
const ASPECT_RATIOS = [
  ["1:1", 1],
  ["16:9", 16 / 9],
  ["9:16", 9 / 16],
  ["4:3", 4 / 3],
  ["3:4", 3 / 4]
] as const;
const aspectRatioForSize = (size: string): (typeof ASPECT_RATIOS)[number][0] => {
  const match = /^(\d+)x(\d+)$/u.exec(size);
  if (!match) return "1:1";
  const ratio = Number(match[1]) / Number(match[2]);
  return ASPECT_RATIOS.reduce((best, candidate) => (Math.abs(Math.log(candidate[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? candidate : best))[0];
};

type OpenAiErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_implemented_error"
  | "server_error"
  | "insufficient_quota";

const sendOpenAiError = (
  reply: FastifyReply,
  statusCode: number,
  message: string,
  type: OpenAiErrorType,
  code: string,
  param?: string
) =>
  reply.status(statusCode).send({
    error: {
      message,
      type,
      param: param ?? null,
      code
    }
  });

// QueryRequestSchema.question's limit.
const QUESTION_MAX_CHARS = 4000;

const formatMegabytes = (bytes: number): string => `${Math.floor(bytes / 1_048_576)} MB`;

const extractText = (
  content: OpenAiChatCompletionRequest["messages"][number]["content"]
): string => {
  if (typeof content === "string") {
    return content.trim();
  }

  if (!content || !Array.isArray(content)) {
    return "";
  }

  return content
    .map((part) => part.text?.trim())
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .trim();
};

// OpenAI `messages` -> the governed pipeline's shape, identical to what the
// Federis chat UI sends: the LAST user message is the current turn, earlier
// user/assistant messages are structured conversation history (so API
// clients get the same memory, LLM routing, language handling and
// translation as chat), and client system/developer messages are carried
// as labelled context on the current turn — never as the system prompt, so
// a client can't replace Federis's own instructions, and the input
// guardrail inspects them like any user text. Tool messages carry no
// conversational content for this pipeline and are skipped.
// OpenAI image parts on the current user message ({type: "image_url",
// image_url: {url}}) — base64 data URIs only: the platform never fetches a
// URL a caller names (air-gapped deployments, no server-side request
// forgery). Returns the decoded images, or an error for the caller.
const IMAGE_DATA_URI = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/u;

const extractCurrentTurnImages = (
  messages: OpenAiChatCompletionRequest["messages"],
  maxBytes: number
): { images: Array<{ name: string; mediaType: string; bytes: Buffer }>; error?: string } => {
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const parts = Array.isArray(lastUser?.content) ? lastUser.content : [];
  const images: Array<{ name: string; mediaType: string; bytes: Buffer }> = [];
  for (const part of parts as Array<Record<string, unknown>>) {
    if (part.type !== "image_url") continue;
    const url = (part.image_url as { url?: unknown } | undefined)?.url;
    const match = typeof url === "string" ? IMAGE_DATA_URI.exec(url) : null;
    if (!match) {
      return { images: [], error: "image_url must be a PNG, JPEG or WebP image as a base64 data URI or an http(s) URL." };
    }
    const bytes = Buffer.from(match[2]!, "base64");
    if (bytes.byteLength > maxBytes) {
      return { images: [], error: `An image exceeds the ${formatMegabytes(maxBytes)} limit.` };
    }
    images.push({ name: `image-${images.length + 1}.${match[1]!.split("/")[1]}`, mediaType: match[1]!, bytes });
    if (images.length > 5) return { images: [], error: "At most 5 images per message." };
  }
  return { images };
};

// Image and file parts as the pipeline reads them. An image_url (a string
// or {url}) becomes {url: <base64 data URI>} — a URL is fetched only under
// FEDERIS_REMOTE_IMAGE_FETCH (remote-image-fetch.ts). A file part
// ({type: "file", file: {filename, file_data}}) is read to text locally
// (PDF, DOCX, text, Markdown, CSV, JSON): in a tool turn it becomes a text
// part the turn's governance reads; otherwise it is returned as a document
// for the answer, like an image reading. Tool turns send every message to
// the model, so all of them are prepared; other turns read only the
// current user message's attachments.
const DATA_URI = /^data:([\w.+-]+\/[\w.+-]+)(?:;[\w=.-]+)*;base64,([A-Za-z0-9+/]+={0,2})$/u;
const MAX_ATTACHMENTS = 5;

const normalizeMessageContent = async (
  app: FastifyInstance,
  input: OpenAiChatCompletionRequest,
  toolTurn: boolean,
  owner: ChatOwner
): Promise<{ documents: Array<{ name: string; text: string }> } | { error: { message: string; code: string } }> => {
  const maxBytes = app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES;
  const lastUser = input.messages.map((message) => message.role).lastIndexOf("user");
  const documents: Array<{ name: string; text: string }> = [];
  let fetched = 0;
  for (const [index, message] of input.messages.entries()) {
    if (!Array.isArray(message.content) || (!toolTurn && index !== lastUser)) continue;
    const parts: Array<Record<string, unknown>> = [];
    for (const part of message.content as Array<Record<string, unknown>>) {
      if (part.type === "image_url") {
        const raw = part.image_url;
        const url = typeof raw === "string" ? raw : (raw as { url?: unknown } | undefined)?.url;
        if (typeof url !== "string") return { error: { message: "An image_url part needs a URL.", code: "invalid_image" } };
        if (/^https?:\/\//iu.test(url)) {
          if (++fetched > MAX_ATTACHMENTS) return { error: { message: `At most ${MAX_ATTACHMENTS} image URLs are fetched per request.`, code: "invalid_image" } };
          try {
            const image = await fetchRemoteImage(url, {
              mode: app.config.FEDERIS_REMOTE_IMAGE_FETCH,
              allowlist: app.config.FEDERIS_REMOTE_IMAGE_ALLOWLIST.split(","),
              maxBytes,
              timeoutMs: app.config.FEDERIS_REMOTE_IMAGE_FETCH_TIMEOUT_MS,
              egress: app.egressPolicyEngine
            });
            parts.push({ ...part, image_url: { url: `data:${image.mediaType};base64,${image.bytes.toString("base64")}` } });
          } catch (error) {
            return { error: { message: error instanceof RemoteImageFetchError ? error.message : "The image URL could not be fetched.", code: "invalid_image" } };
          }
        } else {
          parts.push({ ...part, image_url: { url } });
        }
      } else if (part.type === "file") {
        const file = (part.file ?? {}) as { filename?: unknown; file_data?: unknown; file_id?: unknown };
        let name: string;
        let text: string;
        if (typeof file.file_id === "string" && typeof file.file_data !== "string") {
          // An uploaded file (/v1/files), only the caller's own.
          const loaded = await loadApiFile(app, owner, file.file_id);
          if (!loaded) return { error: { message: `File ${file.file_id} was not found.`, code: "invalid_file" } };
          if (loaded.file.mediaType.startsWith("image/")) {
            parts.push({ type: "image_url", image_url: { url: `data:${loaded.file.mediaType};base64,${loaded.content.toString("base64")}` } });
            continue;
          }
          name = loaded.file.name;
          text = loaded.file.text.trim();
        } else {
          const match = typeof file.file_data === "string" ? DATA_URI.exec(file.file_data) : null;
          if (!match) return { error: { message: "A file part needs file_data as a base64 data URI (data:application/pdf;base64,…) or the file_id of an uploaded file.", code: "invalid_file" } };
          const bytes = Buffer.from(match[2]!, "base64");
          if (bytes.byteLength > maxBytes) return { error: { message: `A file exceeds the ${formatMegabytes(maxBytes)} limit.`, code: "invalid_file" } };
          name = (typeof file.filename === "string" && file.filename.trim() ? file.filename.trim() : `document-${documents.length + 1}`).slice(0, 200);
          try {
            text = (await extractDocumentText(name, bytes, match[1])).text.trim();
          } catch (error) {
            return { error: { message: error instanceof Error ? error.message : "The file could not be read.", code: "invalid_file" } };
          }
        }
        if (documents.length >= MAX_ATTACHMENTS) return { error: { message: `At most ${MAX_ATTACHMENTS} files per request.`, code: "invalid_file" } };
        documents.push({ name, text });
        if (toolTurn) parts.push({ type: "text", text: `[file: ${name}]\n${text}` });
      } else {
        parts.push(part);
      }
    }
    message.content = parts as typeof message.content;
  }
  return { documents: toolTurn ? [] : documents };
};

const buildConversation = (
  messages: OpenAiChatCompletionRequest["messages"]
): { question: string; history: ConversationTurn[]; currentTurn: string } => {
  const normalized = messages
    .map((message) => ({ role: message.role, text: extractText(message.content) }))
    .filter((entry) => entry.text.length > 0);
  const lastUserIndex = normalized.map((entry) => entry.role).lastIndexOf("user");
  const clientInstructions = normalized
    .filter((entry) => entry.role === "system" || entry.role === "developer")
    .map((entry) => entry.text)
    .join("\n\n");
  const history: ConversationTurn[] = normalized
    .slice(0, Math.max(lastUserIndex, 0))
    .filter((entry) => entry.role === "user" || entry.role === "assistant")
    .map((entry) => ({ role: entry.role as "user" | "assistant", content: entry.text.slice(0, 8000) }))
    .slice(-40);
  const current = lastUserIndex >= 0 ? normalized[lastUserIndex]!.text : "";
  const question = [
    clientInstructions ? `[client instructions]\n${clientInstructions}` : "",
    current ? `[user] ${current}` : ""
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(-QUESTION_MAX_CHARS);
  return { question, history, currentTurn: current };
};

const parseRegionHeader = (
  request: FastifyRequest
): { value?: Region; error?: string } => {
  const raw = request.headers["x-federis-target-region"];
  const value = Array.isArray(raw) ? raw[0] : raw;

  if (!value) {
    return {};
  }

  const parsed = RegionSchema.safeParse(value.toUpperCase());

  return parsed.success
    ? { value: parsed.data }
    : { error: "Invalid x-federis-target-region header." };
};

const parseClassificationHeader = (
  request: FastifyRequest
): { value?: Classification; error?: string } => {
  const raw = request.headers["x-federis-classification"];
  const value = Array.isArray(raw) ? raw[0] : raw;

  if (!value) {
    return {};
  }

  const parsed = ClassificationSchema.safeParse(value.toUpperCase());

  return parsed.success
    ? { value: parsed.data }
    : { error: "Invalid x-federis-classification header." };
};

const parseGovernanceHeaders = (request: FastifyRequest) => {
  const header = (name: string): string | undefined => {
    const raw = request.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const releaseMode = header("x-federis-release-mode")?.toUpperCase() ?? "INTERNAL";
  const routingMode = header("x-federis-routing-mode")?.toUpperCase() ?? "PINNED";
  const approvalId = header("x-federis-approval-id");
  const parsed = z.object({
    releaseMode: z.enum(["INTERNAL", "CUSTOMER_FACING", "REGULATED_ACTION"]),
    routingMode: z.enum(["PINNED", "AUTO"]),
    approvalId: z.string().min(8).optional()
  }).safeParse({ releaseMode, routingMode, approvalId });
  return parsed.success
    ? { value: parsed.data }
    : { error: "Invalid Federis routing, release-mode, or approval header." };
};

// Who the caller is. An API key is the identity: it acts as the user it is
// bound to (PlatformApiKey.actingUserId — set when the key is created), else
// the deployment's configured default. A request's `user` field never
// changes that — in OpenAI's API it tags the end user of the calling app, and
// it is recorded as such (endUser). A Keycloak session acts as its own user.
// Only a request with neither (local auth-disabled runs) names a user via
// `user` or x-federis-user-id.
export const resolveCaller = (
  request: FastifyRequest,
  input: { user?: string | undefined },
  apiKeyDefaultUserId?: string
): { userId?: string; endUser?: string; unboundApiKey?: boolean } => {
  const headerUser = request.headers["x-federis-user-id"];
  const headerValue = (Array.isArray(headerUser) ? headerUser[0] : headerUser)?.trim();
  const named = input.user ?? (headerValue || undefined);

  if (request.apiKeyPrincipal) {
    const userId = request.apiKeyPrincipal.actingUserId ?? apiKeyDefaultUserId;
    return {
      ...(userId ? { userId } : { unboundApiKey: true }),
      ...(named ? { endUser: named.slice(0, 256) } : {})
    };
  }
  if (request.authPrincipal?.userId) {
    return { userId: request.authPrincipal.userId, ...(named ? { endUser: named.slice(0, 256) } : {}) };
  }
  return named ? { userId: named } : {};
};

const finishReasonForStatus = (
  finalStatus: ReturnType<typeof QueryResponseSchema.parse>["finalStatus"]
): "stop" | "content_filter" =>
  finalStatus === "ANSWERED" ? "stop" : "content_filter";

const estimateTokens = (value: string): number =>
  Math.max(1, Math.ceil(value.trim().split(/\s+/).filter(Boolean).length * 1.35));

const usageOf = (response: ReturnType<typeof QueryResponseSchema.parse>, question: string): CompletionResult["usage"] => {
  // Prefer the real provider-reported token count carried on the trace's
  // inference result over the character-count estimate.
  const providerUsage = response.trace.inference.usage;
  return providerUsage
    ? { promptTokens: providerUsage.promptTokens, completionTokens: providerUsage.completionTokens, totalTokens: providerUsage.totalTokens }
    : {
        promptTokens: estimateTokens(question),
        completionTokens: estimateTokens(response.finalAnswer),
        totalTokens: estimateTokens(question) + estimateTokens(response.finalAnswer)
      };
};

const resultFromResponse = (
  response: ReturnType<typeof QueryResponseSchema.parse>,
  id: string,
  model: string,
  question: string
): CompletionResult => ({
  id,
  model,
  content: response.finalAnswer,
  finishReason: finishReasonForStatus(response.finalStatus),
  usage: usageOf(response, question),
  federis: { requestId: response.requestId, traceId: response.traceId }
});

const startEventStream = (reply: FastifyReply): ((frames: string[]) => void) => {
  reply.hijack();
  reply.raw.writeHead(200, {
    ...(reply.getHeaders() as OutgoingHttpHeaders),
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  return (frames) => {
    for (const frame of frames) if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(frame);
  };
};

// Token-by-token streaming through the governed pipeline. The pipeline
// decides the final answer only after generation (output guardrail,
// hallucination shield), and an OpenAI stream can't take back text it has
// sent: when the governed answer differs from what was streamed, the stream
// ends with the governed answer, marked as a replacement, and
// finish_reason "content_filter". Deployments that must never let
// unreviewed text reach a client set FEDERIS_OPENAI_COMPAT_STREAM_MODE=buffered.
const streamCompletion = async (
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  input: OpenAiChatCompletionRequest,
  executeRequest: Record<string, unknown> & { question: string },
  executeMetadata: Parameters<FastifyInstance["platform"]["queryService"]["executeStream"]>[1],
  format: CompletionFormat,
  onComplete?: OnComplete
): Promise<void> => {
  const write = startEventStream(reply);
  const stream = format.stream({ id: request.id, model: input.model });
  const errorFrame = (message: string, code: string) =>
    `data: ${JSON.stringify({ error: { message, type: "server_error", param: null, code } })}\n\n`;

  let streamed = "";
  try {
    write(stream.open());
    for await (const event of app.platform.queryService.executeStream(executeRequest, executeMetadata)) {
      if (event.type === "token") {
        streamed += event.token;
        write(stream.text(event.token));
        continue;
      }
      if (event.type === "error") {
        write([errorFrame(event.message, event.errorCode)]);
        break;
      }
      const response = QueryResponseSchema.parse(event.response);
      const result = resultFromResponse(response, request.id, input.model, executeRequest.question);
      const governed = response.finalAnswer;
      if (governed !== streamed) {
        if (governed.startsWith(streamed)) {
          write(stream.text(governed.slice(streamed.length)));
        } else {
          result.finishReason = "content_filter";
          write(stream.text(`\n\n[Federis AI replaced the text above after governance review. The governed answer:]\n\n${governed}`));
        }
      }
      await onComplete?.(result);
      write(stream.close(result, { includeUsage: Boolean(input.stream_options?.include_usage) }));
    }
  } catch (error) {
    request.log.error({ err: error }, "OpenAI-compatible stream failed");
    write([errorFrame("The request could not be completed.", "internal_error")]);
  } finally {
    if (!reply.raw.writableEnded) reply.raw.end();
  }
};

/** A whole result, as JSON or (stream:true with buffering) as one streamed message. */
/** Called with every finished result (/v1/responses stores it). */
type OnComplete = (result: CompletionResult) => Promise<void>;

const sendResult = async (
  reply: FastifyReply,
  input: OpenAiChatCompletionRequest,
  format: CompletionFormat,
  result: CompletionResult,
  onComplete?: OnComplete
) => {
  await onComplete?.(result);
  if (!input.stream) return reply.status(200).send(format.body(result));
  const stream = format.stream({ id: result.id, model: result.model });
  const frames = [...stream.open(), ...stream.text(result.content ?? ""), ...stream.close(result, { includeUsage: Boolean(input.stream_options?.include_usage) })];
  reply.header("content-type", "text/event-stream; charset=utf-8");
  reply.header("cache-control", "no-cache");
  return reply.status(200).send(frames.join(""));
};

// ── Tool turns (OpenAI function calling) ────────────────────────────────
// A request that offers tools, or continues a conversation with tool calls
// and results, is a tool turn: the caller's own conversation goes to the
// model as given once its newest input is governed
// (QueryService.executeToolTurn) — not through the answer pipeline, whose
// retrieval and verification are for answering a question, not for an
// agent's loop.

export const isToolTurnRequest = (input: OpenAiChatCompletionRequest): boolean =>
  Boolean(input.tools?.length) ||
  input.messages.some((message) => message.role === "tool" || Array.isArray((message as { tool_calls?: unknown }).tool_calls));

// Cut text into pieces of at most `size` characters, preferring a
// whitespace boundary; joining the pieces gives back the text exactly.
const splitForGovernance = (text: string, size: number): string[] => {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const cut = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"));
    const at = cut > size / 2 ? cut + 1 : size;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...pieces, rest];
};

const messageText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Array<{ text?: unknown }>).map((part) => (typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n")
      : "";

type ToolTurnContext = {
  input: OpenAiChatCompletionRequest;
  user: { id: string; tenantId?: string; workspaceIds?: string[]; assignedRegions?: Region[]; region: Region };
  servingModel: string;
  targetRegion?: Region;
  classification?: Classification;
  governance: { releaseMode: "INTERNAL" | "CUSTOMER_FACING" | "REGULATED_ACTION"; routingMode: "PINNED" | "AUTO"; approvalId?: string };
  sampling: Record<string, unknown>;
  maxTokens?: number;
  endUser?: string;
  format: CompletionFormat;
  onComplete?: OnComplete;
};

const handleToolTurn = async (app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, context: ToolTurnContext) => {
  const { input } = context;
  const parsed = ToolConversationSchema.safeParse({
    messages: input.messages.map((message) => {
      const extra = message as { tool_calls?: unknown; tool_call_id?: unknown; name?: unknown };
      return {
        role: message.role === "developer" ? "system" : message.role,
        content: message.content ?? null,
        ...(extra.tool_calls !== undefined ? { tool_calls: extra.tool_calls } : {}),
        ...(typeof extra.tool_call_id === "string" ? { tool_call_id: extra.tool_call_id } : {}),
        ...(typeof extra.name === "string" ? { name: extra.name } : {})
      };
    }),
    tools: input.tools ?? [],
    ...(input.tool_choice !== undefined && input.tool_choice !== null ? { toolChoice: input.tool_choice } : {})
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return sendOpenAiError(reply, 400, `Invalid tool request: ${issue?.message ?? "malformed tools or messages"}.`, "invalid_request_error", "invalid_tools", issue?.path.join(".") || "tools");
  }
  const conversation: ToolConversation = parsed.data;

  // Images inside a tool conversation go to the model as sent: base64 only,
  // within the upload limit, and only to a model that reads images.
  const maxImageBytes = app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES;
  let carriesImages = false;
  for (const message of conversation.messages) {
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type !== "image_url") continue;
      const url = (part.image_url as { url?: unknown } | undefined)?.url;
      const match = typeof url === "string" ? IMAGE_DATA_URI.exec(url) : null;
      if (!match) return sendOpenAiError(reply, 400, "image_url must be a PNG, JPEG or WebP image as a base64 data URI or an http(s) URL.", "invalid_request_error", "invalid_image", "messages");
      if (Buffer.byteLength(match[2]!, "base64") > maxImageBytes) return sendOpenAiError(reply, 400, `An image exceeds the ${formatMegabytes(maxImageBytes)} limit.`, "invalid_request_error", "invalid_image", "messages");
      carriesImages = true;
    }
  }

  const catalogModel = (await app.platform.adminRegistry.getModelCatalog()).models.find((model) => model.id === context.servingModel);
  if (!catalogModel || !(runtimeSupportsToolCalling(catalogModel.runtimeTarget) || catalogModel.runtimeTarget === "mock")) {
    return sendOpenAiError(reply, 400, `Model ${context.servingModel} does not support tool calling (its runtime takes no tools).`, "invalid_request_error", "tools_not_supported", "model");
  }
  if (carriesImages && !(await resolveChatModalitySupport(app.pg?.pool, catalogModel, "image", "input")).supported) {
    return sendOpenAiError(reply, 400, `Model ${context.servingModel} does not support image input.`, "invalid_request_error", "image_input_not_supported", "model");
  }

  // What the caller added since the model last spoke: governed before any
  // of it reaches the model.
  const lastAssistant = conversation.messages.map((message) => message.role).lastIndexOf("assistant");
  const fresh = conversation.messages
    .map((message, index) => ({ message, index }))
    .filter(({ message, index }) => index > lastAssistant && (message.role === "user" || message.role === "tool"));
  if (fresh.length === 0) {
    return sendOpenAiError(reply, 400, "A tool turn needs a user message or tool results after the assistant's last message.", "invalid_request_error", "empty_messages", "messages");
  }
  const chunks: string[] = [];
  const owners: Array<{ index: number; label: string }> = [];
  for (const { message, index } of fresh) {
    const label = message.role === "tool" ? `[tool result: ${message.name ?? message.tool_call_id ?? "tool"}] ` : "[user] ";
    const text = messageText(message.content) || (Array.isArray(message.content) ? "(image)" : "(empty)");
    for (const [piece, part] of splitForGovernance(text, TOOL_INPUT_CHUNK_CHARS).entries()) {
      chunks.push(piece === 0 ? `${label}${part}` : part);
      owners.push({ index, label: piece === 0 ? label : "" });
    }
  }
  const applyGovernedInput = (sanitized: string[]): ToolConversation["messages"] | undefined => {
    const governedText = new Map<number, string>();
    for (const [i, owner] of owners.entries()) {
      const chunk = sanitized[i]!;
      if (owner.label && !chunk.startsWith(owner.label)) return undefined;
      governedText.set(owner.index, (governedText.get(owner.index) ?? "") + chunk.slice(owner.label.length));
    }
    return conversation.messages.map((message, index) => {
      const text = governedText.get(index);
      if (text === undefined) return message;
      if (!Array.isArray(message.content)) return { ...message, content: text };
      return { ...message, content: [{ type: "text", text }, ...message.content.filter((part) => part.type === "image_url")] };
    });
  };

  const baseRequest = {
    userId: context.user.id,
    conversationHistory: [],
    targetRegion: context.targetRegion ?? context.user.assignedRegions?.[0] ?? context.user.region,
    requestedClassification: context.classification ?? "SECRET",
    requestedModel: context.servingModel,
    routingMode: context.governance.routingMode,
    releaseMode: context.governance.releaseMode,
    tenantId: request.authPrincipal?.tenantId ?? context.user.tenantId,
    workspaceId: context.user.workspaceIds?.[0],
    ...(context.governance.approvalId ? { approvalId: context.governance.approvalId } : {}),
    ...(context.maxTokens ? { maxOutputTokens: context.maxTokens } : {}),
    ...(Object.keys(context.sampling).length > 0 ? { sampling: context.sampling } : {})
  };

  let outcome: Awaited<ReturnType<FastifyInstance["platform"]["queryService"]["executeToolTurn"]>>;
  try {
    outcome = await app.platform.queryService.executeToolTurn(
      baseRequest,
      chunks,
      conversation,
      applyGovernedInput,
      {
        ...(request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(context.endUser ? { endUser: context.endUser } : {}) } : {})
      }
    );
  } catch (error) {
    if (error instanceof ToolTurnUnavailableError) return sendOpenAiError(reply, 502, error.message, "server_error", "model_unavailable", "model");
    throw error;
  }
  const { governance, result, refusal } = outcome;
  reply.header("x-federis-trace-id", governance.traceId);
  reply.header("x-federis-request-id", governance.requestId);

  const withheld = governance.finalStatus !== "ANSWERED" ? governance.finalAnswer : refusal;
  const toolCalls: ToolCall[] | undefined = withheld ? undefined : result?.toolCalls;
  const content = withheld ?? (result?.answer.trim() ? result.answer : null);
  const usage = result?.usage
    ? { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens, totalTokens: result.usage.totalTokens }
    : { promptTokens: estimateTokens(chunks.join(" ")), completionTokens: estimateTokens(content ?? ""), totalTokens: estimateTokens(chunks.join(" ")) + estimateTokens(content ?? "") };
  return sendResult(reply, input, context.format, {
    id: governance.requestId,
    model: context.servingModel,
    content,
    ...(toolCalls?.length ? { toolCalls } : {}),
    finishReason: withheld ? "content_filter" : toolCalls?.length ? "tool_calls" : "stop",
    usage,
    federis: { requestId: governance.requestId, traceId: governance.traceId }
  }, context.onComplete);
};

const normalizeEmbeddingInputs = (
  input: OpenAiEmbeddingRequest["input"]
): string[] => (typeof input === "string" ? [input] : input);

const appendOpenAiEmbeddingAudit = (
  request: FastifyRequest,
  input: {
    actorUserId: string;
    model: string;
    inputCount: number;
    promptTokens: number;
    status: "SUCCESS" | "FAILED";
    providerMode: string;
    vectorCount?: number;
    vectorDimensions?: number;
    error?: string;
  }
) => {
  const requestId = request.id || `emb_${randomUUID()}`;
  request.server.platform.auditVault.append({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId: requestId,
    sequence: request.server.platform.auditVault.listAll().length + 1,
    type: input.status === "SUCCESS" ? "inference_executed" : "request_denied",
    actorUserId: input.actorUserId,
    tenantId: request.authPrincipal?.tenantId ?? installationTenant(request.server.config),
    occurredAt: new Date().toISOString(),
    summary:
      input.status === "SUCCESS"
        ? `Embedding inference completed using ${input.model}.`
        : `Embedding inference failed using ${input.model}.`,
    detail: {
      route: "/v1/embeddings",
      model: input.model,
      providerMode: input.providerMode,
      status: input.status,
      inputCount: input.inputCount,
      promptTokens: input.promptTokens,
      vectorCount: input.vectorCount,
      vectorDimensions: input.vectorDimensions,
      error: input.error,
      apiKeyId: request.apiKeyPrincipal?.keyId,
      apiKeyKind: request.apiKeyPrincipal?.kind,
      roles: request.authPrincipal?.roles ?? [],
      tenantId:
        request.authPrincipal?.tenantId ??
        (typeof request.authPrincipal?.claims?.tenant_id === "string"
          ? request.authPrincipal.claims.tenant_id
          : undefined)
    }
  });
};

export const openAiCompatibleRoutes: FastifyPluginAsync = async (app) => {
  const maxRequestBytes = app.config.FEDERIS_OPENAI_COMPAT_MAX_REQUEST_BYTES;
  // Multipart form data for /v1/audio/* (OpenAI clients upload audio as a
  // form file); scoped to this plugin's routes.
  await app.register(multipart, { limits: { fileSize: app.config.FEDERIS_AUDIO_MAX_UPLOAD_BYTES, files: 1, fields: 10, fieldSize: 65_536 } });

  // Errors raised before a handler runs (body too large, malformed JSON)
  // answer in OpenAI's error shape, as OpenAI clients parse it, instead of
  // the platform's own. Scoped to this plugin's routes.
  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status === 413) {
      return sendOpenAiError(
        reply,
        413,
        `Request body exceeds ${formatMegabytes(maxRequestBytes)}. Resize or compress images before sending; each image is limited to ${formatMegabytes(app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES)}.`,
        "invalid_request_error",
        "request_too_large"
      );
    }
    if (status === 415) {
      return sendOpenAiError(reply, 415, "Send the request body as application/json.", "invalid_request_error", "unsupported_media_type");
    }
    if (status >= 400 && status < 500) {
      return error.code?.startsWith("FST_ERR_CTP")
        ? sendOpenAiError(reply, 400, "The request body is not valid JSON.", "invalid_request_error", "invalid_json")
        : sendOpenAiError(reply, status, "The request was rejected.", "invalid_request_error", "request_rejected");
    }
    request.log.error({ err: error }, "OpenAI-compatible route failed");
    if (isPostgresPoolTimeout(error)) {
      return sendOpenAiError(reply, 503, "The service is temporarily unavailable. Retry shortly.", "server_error", "service_unavailable");
    }
    return sendOpenAiError(reply, 500, "The request could not be completed.", "server_error", "internal_error");
  });

  // The models the caller can use — for an API key, its bound user's
  // allowed models — with what each takes and produces, in the shape
  // OpenRouter publishes (architecture.input_modalities / output_modalities)
  // so bot platforms can offer image upload only where it works.
  app.get("/v1/models", async (request, reply) => {
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const { userId } = resolveCaller(request, {}, app.config.FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID);
    const user = userId ? await findDirectoryUser(app, userId) : undefined;
    if (request.apiKeyPrincipal && !user) {
      return sendOpenAiError(reply, 403, "This API key is not bound to an existing Federis user. An administrator sets the user it acts as in Admin → API Keys.", "permission_error", "api_key_not_bound");
    }
    const models = catalog.models.filter(
      (model) =>
        evaluateModelDeploymentEligibility(model).eligible &&
        (app.platform.inferenceProvider.supportsModel?.(model.id) ?? true) &&
        (!user || user.allowedModels.includes(model.id))
    );
    const modalities = async (model: (typeof models)[number], direction: "input" | "output") => {
      const extra = await Promise.all(
        (["image", "video", "audio"] as const).map(async (modality) =>
          (await resolveChatModalitySupport(app.pg?.pool, model, modality, direction)).supported ? [modality] : []
        )
      );
      // Image and video generators answer with media, not text.
      const producesMediaOnly = direction === "output" && extra.flat().length > 0 && !(model.outputModalities ?? ["text"]).includes("text");
      return [...(producesMediaOnly ? [] : ["text"]), ...extra.flat()];
    };
    const data = await Promise.all(
      models.map(async (model) => ({
        id: model.id,
        object: "model" as const,
        created: Math.floor(new Date(model.approvedAt).getTime() / 1000),
        owned_by: "federis-ai",
        architecture: { input_modalities: await modalities(model, "input"), output_modalities: await modalities(model, "output") },
        // What the entry is: a deployed model, or a router that picks models
        // per request ("auto"). Clients choosing a model for someone (e.g.
        // Agent Studio's automatic pick) can tell them apart.
        federis: { kind: "model" as const }
      }))
    );

    // "auto" pairs real models per request (vision for images, a text model
    // for the answer) — see routes/model-pairing.ts.
    const auto = user ? await pairModelsForUser(app, user) : undefined;
    const autoEntry = {
      id: AUTO_MODEL_ID,
      object: "model" as const,
      created: 0,
      owned_by: "federis-ai",
      architecture: { input_modalities: auto && !auto.visionModel ? ["text"] : ["text", "image"], output_modalities: ["text"] },
      federis: { kind: "router" as const }
    };
    return reply.status(200).send({
      object: "list",
      data: data.length > 0 && (!auto || auto.answerModel) ? [autoEntry, ...data] : data
    });
  });

  // The caller's Federis user — an API key's bound user, a session's own
  // user, or (auth disabled) the user a request names — or undefined once
  // the error has been sent.
  const identifyCaller = async (request: FastifyRequest, reply: FastifyReply, input: { user?: string | null | undefined }) => {
    const caller = resolveCaller(request, { ...(input.user ? { user: input.user } : {}) }, app.config.FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID);
    const userId = caller.userId;

    if (!userId) {
      void (caller.unboundApiKey
        ? sendOpenAiError(
            reply,
            403,
            "This API key is not bound to a Federis user. An administrator sets the user it acts as in Admin → API Keys.",
            "permission_error",
            "api_key_not_bound"
          )
        : sendOpenAiError(
            reply,
            401,
            "Authenticate with a Federis API key (Authorization: Bearer <key>) or a Federis session.",
            "authentication_error",
            "authentication_required"
          ));
      return undefined;
    }

    const user = await findDirectoryUser(app, userId);

    if (!user) {
      void sendOpenAiError(
        reply,
        request.apiKeyPrincipal ? 403 : 400,
        request.apiKeyPrincipal
          ? `The Federis user this API key acts as (${userId}) no longer exists. An administrator rebinds the key in Admin → API Keys.`
          : `Unknown Federis AI user: ${userId}`,
        request.apiKeyPrincipal ? "permission_error" : "invalid_request_error",
        request.apiKeyPrincipal ? "api_key_user_missing" : "unknown_user",
        request.apiKeyPrincipal ? undefined : "user"
      );
      return undefined;
    }
    return { user, caller };
  };

  // x-federis-target-region / -classification / routing, release-mode and
  // approval headers, or undefined once the error has been sent.
  const readGovernanceHeaders = (request: FastifyRequest, reply: FastifyReply) => {
    const targetRegion = parseRegionHeader(request);
    if (targetRegion.error) {
      void sendOpenAiError(reply, 400, targetRegion.error, "invalid_request_error", "invalid_header", "x-federis-target-region");
      return undefined;
    }
    const requestedClassification = parseClassificationHeader(request);
    if (requestedClassification.error) {
      void sendOpenAiError(reply, 400, requestedClassification.error, "invalid_request_error", "invalid_header", "x-federis-classification");
      return undefined;
    }
    const governance = parseGovernanceHeaders(request);
    if (governance.error || !governance.value) {
      void sendOpenAiError(reply, 400, governance.error ?? "Invalid governance headers.", "invalid_request_error", "invalid_governance_header");
      return undefined;
    }
    return { targetRegion, requestedClassification, governance: governance.value };
  };

  // One governed completion, whichever OpenAI API asked for it: the request
  // is a Chat Completions request (a Responses request is translated into
  // one), and `format` decides the wire shape of the reply.
  const handleCompletion = async (
    request: FastifyRequest,
    reply: FastifyReply,
    input: OpenAiChatCompletionRequest,
    format: CompletionFormat,
    onComplete?: OnComplete
  ) => {

    if (input.n && input.n > 1) {
      return sendOpenAiError(reply, 400, "Only one choice per request is supported (n must be 1).", "invalid_request_error", "unsupported_parameter", "n");
    }
    const maxTokens = input.max_completion_tokens ?? input.max_tokens;
    const sampling = {
      ...(input.temperature !== undefined && input.temperature !== null ? { temperature: input.temperature } : {}),
      ...(input.top_p !== undefined && input.top_p !== null ? { topP: input.top_p } : {}),
      ...(input.stop ? { stop: typeof input.stop === "string" ? [input.stop] : input.stop } : {})
    };

    const identity = await identifyCaller(request, reply, input);
    if (!identity) return reply;
    const { user, caller } = identity;
    const headers = readGovernanceHeaders(request, reply);
    if (!headers) return reply;
    const { targetRegion, requestedClassification } = headers;
    const governance = { value: headers.governance };

    const requestedCatalogModel = (await app.platform.adminRegistry.getModelCatalog()).models.find((model) => model.id === input.model);
    if (requestedCatalogModel?.task === "detect" || requestedCatalogModel?.task === "transcribe") {
      const endpoint = requestedCatalogModel.task === "detect" ? "POST /v1/detections" : "POST /v1/audio/transcriptions";
      return sendOpenAiError(reply, 400, `Model ${input.model} is not a chat model; call ${endpoint} with it.`, "invalid_request_error", "model_not_chat", "model");
    }

    const toolTurn = isToolTurnRequest(input);
    const prepared = await normalizeMessageContent(app, input, toolTurn, apiOwner(request, user));
    if ("error" in prepared) {
      return sendOpenAiError(reply, 400, prepared.error.message, "invalid_request_error", prepared.error.code, "messages");
    }
    const { documents } = prepared;

    if (toolTurn) {
      let toolModel = input.model;
      if (isAutoModel(input.model)) {
        const pairing = await pairModelsForUser(app, user);
        if (!pairing.answerModel) {
          return sendOpenAiError(reply, 400, "auto has no deployable chat model assigned to this user.", "invalid_request_error", "model_not_available", "model");
        }
        toolModel = pairing.answerModel;
        reply.header("x-federis-auto-answer-model", toolModel);
      }
      const notReady = await checkModelReady(app, toolModel);
      if (notReady) {
        if (notReady.retryAfterSeconds !== undefined) reply.header("retry-after", String(notReady.retryAfterSeconds));
        return sendOpenAiError(reply, 503, notReady.body.message, "server_error", notReady.body.errorCode === "FEDERIS-MODEL-LOADING" ? "model_loading" : "model_not_running", "model");
      }
      return handleToolTurn(app, request, reply, {
        input,
        user,
        servingModel: toolModel,
        ...(targetRegion.value ? { targetRegion: targetRegion.value } : {}),
        ...(requestedClassification.value ? { classification: requestedClassification.value } : {}),
        governance: governance.value,
        sampling,
        ...(maxTokens ? { maxTokens } : {}),
        ...(caller.endUser ? { endUser: caller.endUser } : {}),
        format,
        ...(onComplete ? { onComplete } : {})
      });
    }

    const { question, history, currentTurn } = buildConversation(input.messages);

    if (!question.includes("[user]") || question.length < 5) {
      return sendOpenAiError(
        reply,
        400,
        "Federis AI OpenAI-compatible route needs at least one non-empty user message.",
        "invalid_request_error",
        "empty_messages",
        "messages"
      );
    }

    const { images: receivedImages, error: imageError } = extractCurrentTurnImages(
      input.messages,
      app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES
    );
    if (imageError) {
      return sendOpenAiError(reply, 400, imageError, "invalid_request_error", "invalid_image", "messages");
    }
    // Scaled to what models read before any model sees them.
    const images = await Promise.all(
      receivedImages.map(async (image) => ({ ...image, ...(await fitImage(image, app.config.FEDERIS_IMAGE_MAX_EDGE_PX)) }))
    );

    // "auto": the paired text model answers and the paired vision model
    // reads images; a specific model does both itself or refuses images.
    let servingModel = input.model;
    let visionModel: string | undefined = input.model;
    if (isAutoModel(input.model)) {
      const pairing = await pairModelsForUser(app, user);
      if (!pairing.answerModel) {
        return sendOpenAiError(reply, 400, "auto has no deployable chat model assigned to this user.", "invalid_request_error", "model_not_available", "model");
      }
      servingModel = pairing.answerModel;
      visionModel = pairing.visionModel;
      reply.header("x-federis-auto-answer-model", pairing.answerModel);
    }
    // GPU scheduling: an exclusive GPU loads a model on demand — the client
    // is told to retry (503 + Retry-After), as OpenAI clients already do.
    for (const model of new Set([servingModel, ...(images.length > 0 && visionModel ? [visionModel] : [])])) {
      const notReady = await checkModelReady(app, model);
      if (notReady) {
        if (notReady.retryAfterSeconds !== undefined) reply.header("retry-after", String(notReady.retryAfterSeconds));
        return sendOpenAiError(reply, 503, notReady.body.message, "server_error", notReady.body.errorCode === "FEDERIS-MODEL-LOADING" ? "model_loading" : "model_not_running", "model");
      }
    }
    const imageReadings: Array<{ name: string; text: string }> = [];
    if (images.length > 0) {
      if (!visionModel) {
        return sendOpenAiError(reply, 400, "auto has no vision-capable model assigned to this user to read images.", "invalid_request_error", "model_not_available", "model");
      }
      if (!isAutoModel(input.model)) {
        const catalogModel = (await app.platform.adminRegistry.getModelCatalog()).models.find((model) => model.id === input.model);
        if (!(await resolveChatModalitySupport(app.pg?.pool, catalogModel, "image", "input")).supported) {
          return sendOpenAiError(reply, 400, `Model ${input.model} does not support image input. Use a vision-capable model or "auto".`, "invalid_request_error", "image_input_not_supported", "model");
        }
      } else {
        reply.header("x-federis-auto-vision-model", visionModel);
      }
      // Each image is read with this turn's question (as chat re-reads an
      // image for a follow-up); a vision path without question-aware
      // reading describes it instead.
      const classification = parseClassificationHeader(request).value ?? "SECRET";
      for (const image of images) {
        try {
          const reading = currentTurn
            ? await app.chatMultimodalProvider.readImage?.({ modelId: visionModel, ...image, question: currentTurn })
            : undefined;
          const text =
            reading ??
            (await app.chatMultimodalProvider.processArtifact({ ...image, classification, modelId: visionModel })).derivedText;
          if (text.trim()) imageReadings.push({ name: image.name, text: text.trim() });
        } catch (error) {
          return sendOpenAiError(reply, 502, error instanceof Error ? error.message : String(error), "server_error", "vision_model_unavailable");
        }
      }
    }
    // Files read to text join the image readings as the turn's attachments.
    const attachmentReadings = [...documents.filter((document) => document.text), ...imageReadings];
    // The question keeps its full text; the readings share what's left of
    // the pipeline's question budget.
    const readingBudget = Math.floor(Math.max(0, QUESTION_MAX_CHARS - question.length - 2) / Math.max(1, attachmentReadings.length));
    const imageContext = attachmentReadings
      .map((reading) => {
        const header = `[attachment: ${reading.name}]\n`;
        return `${header}${reading.text.slice(0, Math.max(0, readingBudget - header.length - 2))}`;
      })
      .join("\n\n");
    const governedQuestion = imageContext ? `${imageContext}\n\n${question}`.slice(-QUESTION_MAX_CHARS) : question;

    const executionMetadata = request.apiKeyPrincipal
      ? { apiKeyPrincipal: request.apiKeyPrincipal }
      : undefined;
    const baseRequest = {
      userId: user.id,
      question: governedQuestion,
      conversationHistory: history,
      targetRegion: targetRegion.value ?? user.assignedRegions?.[0] ?? user.region,
      requestedModel: servingModel,
      routingMode: governance.value.routingMode,
      releaseMode: governance.value.releaseMode,
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
      workspaceId: user.workspaceIds?.[0],
      // Without the turn's images, "what's in this picture?" can route as
      // a web search, whose forced grounding then refuses the answer.
      ...(images.length + documents.length > 0
        ? {
            conversationAttachments: [
              ...documents.map((document) => `${document.name} (document) — attached to the latest message`),
              ...images.map((image) => `${image.name} (image) — attached to the latest message`)
            ]
          }
        : {})
    };
    // Same LLM routing a chat turn gets, run before execution so web search
    // can be decided here (as chat.ts does), then handed to execute().
    const declaredClassification = requestedClassification.value;
    const intent = await app.platform.queryService
      .classifyChatIntent(
        { ...baseRequest, requestedClassification: declaredClassification ?? "SECRET" },
        executionMetadata
      )
      .catch(() => undefined);
    // Parity with chat: with no declared classification, a stand-alone
    // small-talk / general / live-data turn runs as PUBLIC (chat normalizes
    // these the same way); anything internal, or any turn carrying prior
    // conversation of unknown classification, keeps the SECRET default.
    const effectiveClassification =
      declaredClassification ??
      // An image or file is user content of unknown classification — never PUBLIC.
      (intent?.source === "llm" && intent.route !== "INTERNAL_KNOWLEDGE" && history.length === 0 && images.length === 0 && documents.length === 0
        ? "PUBLIC"
        : "SECRET");
    const webRegion = await webSearchRegionFor(app.platform.adminRegistry, request.authPrincipal?.tenantId);
    const web = await gatherPublicWebEvidence({
      provider: app.chatPublicWebSearchProvider,
      ...(webRegion ? { region: webRegion } : {}),
      intent,
      explicitlyRequested: false,
      classification: effectiveClassification,
      currentTurn,
      // A client that declares PUBLIC vouches for its whole conversation.
      hasPriorConversation: history.length > 0 && declaredClassification !== "PUBLIC"
    });
    if (web.error) {
      app.log.warn({ error: web.error, provider: app.chatPublicWebSearchProvider.id }, "Public-web search failed for /v1/chat/completions");
    }
    if (intent) {
      reply.header("x-federis-intent-route", intent.route);
      reply.header("x-federis-intent-source", intent.source);
    }
    if (web.attempted) {
      reply.header("x-federis-web-search", web.error ? "failed" : String(web.webEvidence.length));
    }

    const executeRequest = {
      userId: user.id,
      question: governedQuestion,
      // Always sent (even empty) so the request gets the same
      // conversation handling a chat turn does.
      conversationHistory: history,
      ...(intent ? { intent } : {}),
      ...(web.webEvidence.length > 0 ? { webEvidence: web.webEvidence } : {}),
      // An answer about the caller's own image is grounded in what the
      // vision model read from it.
      ...(attachmentReadings.length > 0
        ? { attachmentEvidence: attachmentReadings.slice(0, 10).map((reading) => ({ name: reading.name.slice(0, 300), text: reading.text.slice(0, 12000) })) }
        : {}),
      targetRegion: targetRegion.value ?? user.assignedRegions?.[0] ?? user.region,
      requestedClassification: effectiveClassification,
      requestedModel: servingModel,
      routingMode: governance.value.routingMode,
      releaseMode: governance.value.releaseMode,
      // Prefer the live session's tenant claim over the mock directory's
      // tenantId so downstream audit writes (query-service.ts appendAudit)
      // stay consistent with the tenant the audit listing filters by.
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
      workspaceId: user.workspaceIds?.[0],
      ...(governance.value.approvalId
        ? { approvalId: governance.value.approvalId }
        : {}),
      ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
      ...(Object.keys(sampling).length > 0 ? { sampling } : {})
    };
    // Pass-through vision: an answering model that reads images itself gets
    // the images too, not only what was read from them (which stays in the
    // question as the evidence the answer is verified against).
    const answeringCatalogModel = images.length > 0
      ? (await app.platform.adminRegistry.getModelCatalog()).models.find((model) => model.id === servingModel)
      : undefined;
    const passThroughImages =
      answeringCatalogModel && (await resolveChatModalitySupport(app.pg?.pool, answeringCatalogModel, "image", "input")).supported
        ? images.map((image) => ({ mediaType: image.mediaType as "image/png" | "image/jpeg" | "image/webp", dataBase64: image.bytes.toString("base64") }))
        : [];
    const executeMetadata = {
      ...(request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(caller.endUser ? { endUser: caller.endUser } : {}) } : {}),
      ...(passThroughImages.length > 0 ? { images: passThroughImages } : {})
    };
    const answeredInput = { ...input, model: servingModel };

    if (input.stream && app.config.FEDERIS_OPENAI_COMPAT_STREAM_MODE === "tokens") {
      return streamCompletion(app, request, reply, answeredInput, executeRequest, executeMetadata, format, onComplete);
    }

    const response = QueryResponseSchema.parse(await app.platform.queryService.execute(executeRequest, executeMetadata));

    reply.header("x-federis-trace-id", response.traceId);
    reply.header("x-federis-request-id", response.requestId);

    // `model` in the reply is the model that answered (for "auto", the paired one).
    return sendResult(reply, answeredInput, format, resultFromResponse(response, response.requestId, servingModel, governedQuestion), onComplete);
  };

  app.post("/v1/chat/completions", { bodyLimit: maxRequestBytes }, async (request, reply) => {
    const parsed = OpenAiChatCompletionRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const detail = firstIssue?.message
        ? ` ${firstIssue.message}.`
        : "";

      return sendOpenAiError(
        reply,
        400,
        `Invalid OpenAI-compatible chat completion request.${detail}`,
        "invalid_request_error",
        "invalid_request",
        firstIssue?.path.join(".") || "body"
      );
    }

    return handleCompletion(request, reply, parsed.data, chatCompletionFormat);
  });

  // OpenAI's Responses API over the same governed pipeline: the request is
  // translated to a Chat Completions request and answered in Responses shape.
  app.post("/v1/responses", { bodyLimit: maxRequestBytes }, async (request, reply) => {
    const parsed = ResponsesRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid Responses request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", issue?.path.join(".") || "body");
    }
    const identity = await identifyCaller(request, reply, { user: parsed.data.user ?? undefined });
    if (!identity) return reply;
    const owner = apiOwner(request, identity.user);

    // previous_response_id continues a stored conversation — the caller's
    // own; instructions don't carry over, as in OpenAI's API.
    let prior: Array<Record<string, unknown>> = [];
    if (parsed.data.previous_response_id) {
      const stored = await loadStoredResponse(app, owner, parsed.data.previous_response_id);
      if (!stored) {
        return sendOpenAiError(reply, 404, `Response ${parsed.data.previous_response_id} was not found.`, "invalid_request_error", "response_not_found", "previous_response_id");
      }
      prior = stored.messages;
    }
    const translated = responsesToChatRequest(parsed.data, prior as never);
    if ("error" in translated) {
      return sendOpenAiError(reply, 400, translated.error.message, "invalid_request_error", "invalid_request", translated.error.param);
    }
    const chat = OpenAiChatCompletionRequestSchema.safeParse(translated.request);
    if (!chat.success) {
      const issue = chat.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid Responses request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", "input");
    }

    // store (OpenAI's default: true) keeps the response for GET and for a
    // follow-up's previous_response_id, at the request's classification.
    const conversation = chat.data.messages.slice(parsed.data.instructions ? 1 : 0);
    const classification = parseClassificationHeader(request).value ?? "SECRET";
    const onComplete =
      parsed.data.store === false
        ? undefined
        : async (result: CompletionResult) => {
            await saveStoredResponse(
              app,
              owner,
              `resp_${result.id}`,
              {
                response: responsesFormat.body(result) as Record<string, unknown>,
                messages: [
                  ...(conversation as Array<Record<string, unknown>>),
                  { role: "assistant", content: result.content, ...(result.toolCalls?.length ? { tool_calls: result.toolCalls } : {}) }
                ]
              },
              classification
            ).catch((error: unknown) => request.log.error({ err: error }, "Could not store the response"));
          };
    return handleCompletion(request, reply, chat.data, responsesFormat, onComplete);
  });

  app.get("/v1/responses/:id", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    const { id } = request.params as { id: string };
    const stored = await loadStoredResponse(app, apiOwner(request, identity.user), id);
    if (!stored) return sendOpenAiError(reply, 404, `Response ${id} was not found.`, "invalid_request_error", "response_not_found");
    return reply.status(200).send(stored.response);
  });

  app.delete("/v1/responses/:id", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    const { id } = request.params as { id: string };
    if (!(await deleteStoredResponse(app, apiOwner(request, identity.user), id))) {
      return sendOpenAiError(reply, 404, `Response ${id} was not found.`, "invalid_request_error", "response_not_found");
    }
    return reply.status(200).send({ id, object: "response", deleted: true });
  });

  // Files (OpenAI's /v1/files): upload once, reference by file_id in chat
  // and Responses content instead of resending the bytes every turn. Kept
  // in the chat artifact store — owner-scoped, classified (the
  // x-federis-classification header, else SECRET) and purged on the chat
  // retention schedule. Images (PNG, JPEG, WebP) and documents (PDF, DOCX,
  // text, Markdown, CSV, JSON; read to text at upload).
  app.post("/v1/files", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    if (!request.isMultipart()) {
      return sendOpenAiError(reply, 400, "Upload the file as multipart form data (file, purpose).", "invalid_request_error", "invalid_request", "file");
    }
    const maxBytes = app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES;
    const fields: Record<string, string> = {};
    let upload: { name: string; mediaType: string; bytes: Buffer } | undefined;
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          const bytes = await part.toBuffer();
          if (part.fieldname === "file") upload = { name: (part.filename || "file").slice(0, 200), mediaType: part.mimetype, bytes };
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 413) {
        return sendOpenAiError(reply, 413, `The file exceeds the ${formatMegabytes(maxBytes)} limit.`, "invalid_request_error", "request_too_large", "file");
      }
      return sendOpenAiError(reply, 400, "The multipart form could not be read.", "invalid_request_error", "invalid_request");
    }
    if (!upload || upload.bytes.length === 0) return sendOpenAiError(reply, 400, "Send the file as the multipart `file` field.", "invalid_request_error", "invalid_request", "file");
    if (upload.bytes.length > maxBytes) {
      return sendOpenAiError(reply, 413, `The file exceeds the ${formatMegabytes(maxBytes)} limit.`, "invalid_request_error", "request_too_large", "file");
    }
    const declared = upload.mediaType.toLowerCase().split(";")[0]!.trim();
    const mediaType = ["image/png", "image/jpeg", "image/webp"].includes(declared) ? declared : resolveDocumentMimeType(upload.name, declared);
    if (!mediaType) {
      return sendOpenAiError(reply, 400, `Unsupported file type; upload PNG, JPEG or WebP images, or documents (${[...documentTextExtractor().extensions].join(", ")}).`, "invalid_request_error", "invalid_file", "file");
    }
    try {
      validateArtifactBytes(mediaType, upload.bytes);
    } catch (error) {
      return sendOpenAiError(reply, 400, error instanceof Error ? error.message : "The file's contents don't match its type.", "invalid_request_error", "invalid_file", "file");
    }
    let text = "";
    if (!mediaType.startsWith("image/")) {
      try {
        text = (await extractDocumentText(upload.name, upload.bytes, mediaType)).text.trim();
      } catch (error) {
        return sendOpenAiError(reply, 400, error instanceof Error ? error.message : "The file could not be read.", "invalid_request_error", "invalid_file", "file");
      }
    }
    const file = await storeApiFile(app, apiOwner(request, identity.user), {
      name: upload.name,
      mediaType,
      bytes: upload.bytes,
      classification: parseClassificationHeader(request).value ?? "SECRET",
      text
    });
    return reply.status(200).send(fileObject(file, fields.purpose));
  });

  app.get("/v1/files/:id", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    const { id } = request.params as { id: string };
    const loaded = await loadApiFile(app, apiOwner(request, identity.user), id);
    if (!loaded) return sendOpenAiError(reply, 404, `File ${id} was not found.`, "invalid_request_error", "file_not_found");
    return reply.status(200).send(fileObject(loaded.file));
  });

  app.get("/v1/files/:id/content", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    const { id } = request.params as { id: string };
    const loaded = await loadApiFile(app, apiOwner(request, identity.user), id);
    if (!loaded) return sendOpenAiError(reply, 404, `File ${id} was not found.`, "invalid_request_error", "file_not_found");
    return reply.status(200).type(loaded.file.mediaType).send(loaded.content);
  });

  app.delete("/v1/files/:id", async (request, reply) => {
    const identity = await identifyCaller(request, reply, {});
    if (!identity) return reply;
    const { id } = request.params as { id: string };
    if (!(await deleteApiFile(app, apiOwner(request, identity.user), id))) {
      return sendOpenAiError(reply, 404, `File ${id} was not found.`, "invalid_request_error", "file_not_found");
    }
    return reply.status(200).send({ id, object: "file", deleted: true });
  });

  // Image generation (OpenAI's /v1/images/generations) on a model that
  // renders images in its own runtime (a Triton diffusion deployment), the
  // way chat generates images: the prompt is governed without running the
  // model (policy, sovereignty, approval, budget, input guardrail, audit) and
  // the guardrail-sanitized prompt is what gets drawn. `size` picks the
  // nearest supported aspect ratio; the image comes back as base64.
  app.post("/v1/images/generations", { bodyLimit: maxRequestBytes }, async (request, reply) => {
    const parsed = ImageGenerationRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid image generation request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", issue?.path.join(".") || "body");
    }
    const input = parsed.data;
    if (input.n > 1) return sendOpenAiError(reply, 400, "Only one image per request is supported (n must be 1).", "invalid_request_error", "unsupported_parameter", "n");
    const identity = await identifyCaller(request, reply, input);
    if (!identity) return reply;
    const { user, caller } = identity;
    const headers = readGovernanceHeaders(request, reply);
    if (!headers) return reply;
    if (!(await app.chatMultimodalProvider.generatesImagesFor?.(input.model))) {
      return sendOpenAiError(reply, 400, `Model ${input.model} does not generate images; use a deployed image-generation model.`, "invalid_request_error", "model_not_image_generation", "model");
    }
    const notReady = await checkModelReady(app, input.model);
    if (notReady) {
      if (notReady.retryAfterSeconds !== undefined) reply.header("retry-after", String(notReady.retryAfterSeconds));
      return sendOpenAiError(reply, 503, notReady.body.message, "server_error", notReady.body.errorCode === "FEDERIS-MODEL-LOADING" ? "model_loading" : "model_not_running", "model");
    }

    const classification = headers.requestedClassification.value ?? "SECRET";
    const governance = QueryResponseSchema.parse(
      await app.platform.queryService.execute(
        {
          userId: user.id,
          question: input.prompt,
          conversationHistory: [],
          targetRegion: headers.targetRegion.value ?? user.assignedRegions?.[0] ?? user.region,
          requestedClassification: classification,
          requestedModel: input.model,
          routingMode: "PINNED",
          releaseMode: headers.governance.releaseMode,
          tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
          workspaceId: user.workspaceIds?.[0],
          ...(headers.governance.approvalId ? { approvalId: headers.governance.approvalId } : {})
        },
        {
          governanceOnly: true,
          ...(request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(caller.endUser ? { endUser: caller.endUser } : {}) } : {})
        }
      )
    );
    reply.header("x-federis-trace-id", governance.traceId);
    reply.header("x-federis-request-id", governance.requestId);
    if (governance.finalStatus !== "ANSWERED") {
      return sendOpenAiError(reply, 403, governance.finalAnswer, "permission_error", "request_refused");
    }

    let generated: Awaited<ReturnType<typeof app.chatMultimodalProvider.generateImage>>;
    try {
      generated = await app.chatMultimodalProvider.generateImage({
        prompt: governance.finalAnswer,
        aspectRatio: aspectRatioForSize(input.size),
        classification,
        modelId: input.model
      });
    } catch (error) {
      return sendOpenAiError(reply, 502, `Image generation by ${input.model} failed: ${error instanceof Error ? error.message : String(error)}`, "server_error", "model_unavailable", "model");
    }
    app.platform.auditVault.append({
      id: `audit_${randomUUID()}`,
      requestId: governance.requestId,
      traceId: governance.traceId,
      sequence: governance.auditEvents.length + 1,
      type: "inference_executed",
      actorUserId: user.id,
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId ?? installationTenant(request.server.config),
      occurredAt: new Date().toISOString(),
      summary: `Image generated on ${input.model}`,
      detail: {
        route: "/v1/images/generations",
        model: input.model,
        aspectRatio: aspectRatioForSize(input.size),
        bytes: generated.bytes.byteLength,
        ...(caller.endUser ? { endUser: caller.endUser } : {}),
        ...(request.apiKeyPrincipal ? { apiKeyId: request.apiKeyPrincipal.keyId } : {})
      }
    });
    const b64 = generated.bytes.toString("base64");
    return reply.status(200).send({
      created: Math.floor(Date.now() / 1000),
      // Federis hosts no image URLs: `url` (when asked for) is a data URI.
      data: [input.response_format === "url" ? { url: `data:${generated.mediaType};base64,${b64}` } : { b64_json: b64 }],
      ...(governance.finalAnswer !== input.prompt ? { federis: { revisedPrompt: true } } : {})
    });
  });

  // Object detection — a Federis extension (OpenAI has no detection API): a
  // detection model (catalog task "detect", e.g. OWLv2 on the perception
  // image) finds the requested labels in an image. Governed like any request
  // — entitlement, policy, sovereignty, approval, budget, input guardrail on
  // the labels, audit — before the image reaches the model.
  app.post("/v1/detections", { bodyLimit: maxRequestBytes }, async (request, reply) => {
    const parsed = DetectionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid detection request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", issue?.path.join(".") || "body");
    }
    const input = parsed.data;
    const identity = await identifyCaller(request, reply, input);
    if (!identity) return reply;
    const { user, caller } = identity;
    const headers = readGovernanceHeaders(request, reply);
    if (!headers) return reply;

    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((candidate) => candidate.id === input.model);
    if (!model || model.task !== "detect" || !model.endpointUrl) {
      return sendOpenAiError(reply, 400, `Model ${input.model} is not a deployed detection model.`, "invalid_request_error", "model_not_detection", "model");
    }
    const notReady = await checkModelReady(app, model.id);
    if (notReady) {
      if (notReady.retryAfterSeconds !== undefined) reply.header("retry-after", String(notReady.retryAfterSeconds));
      return sendOpenAiError(reply, 503, notReady.body.message, "server_error", notReady.body.errorCode === "FEDERIS-MODEL-LOADING" ? "model_loading" : "model_not_running", "model");
    }

    const maxImageBytes = app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES;
    let imageDataUri = input.image;
    if (/^https?:\/\//iu.test(input.image)) {
      try {
        const image = await fetchRemoteImage(input.image, {
          mode: app.config.FEDERIS_REMOTE_IMAGE_FETCH,
          allowlist: app.config.FEDERIS_REMOTE_IMAGE_ALLOWLIST.split(","),
          maxBytes: maxImageBytes,
          timeoutMs: app.config.FEDERIS_REMOTE_IMAGE_FETCH_TIMEOUT_MS,
          egress: app.egressPolicyEngine
        });
        imageDataUri = `data:${image.mediaType};base64,${image.bytes.toString("base64")}`;
      } catch (error) {
        return sendOpenAiError(reply, 400, error instanceof RemoteImageFetchError ? error.message : "The image URL could not be fetched.", "invalid_request_error", "invalid_image", "image");
      }
    }
    const match = IMAGE_DATA_URI.exec(imageDataUri);
    if (!match) return sendOpenAiError(reply, 400, "image must be a PNG, JPEG or WebP image as a base64 data URI or an http(s) URL.", "invalid_request_error", "invalid_image", "image");
    if (Buffer.byteLength(match[2]!, "base64") > maxImageBytes) {
      return sendOpenAiError(reply, 400, `The image exceeds the ${formatMegabytes(maxImageBytes)} limit.`, "invalid_request_error", "invalid_image", "image");
    }

    const question = `[detection] Find in the attached image: ${input.labels.join(", ")}`;
    const governance = QueryResponseSchema.parse(
      await app.platform.queryService.execute(
        {
          userId: user.id,
          question,
          conversationHistory: [],
          targetRegion: headers.targetRegion.value ?? user.assignedRegions?.[0] ?? user.region,
          requestedClassification: headers.requestedClassification.value ?? "SECRET",
          requestedModel: model.id,
          routingMode: "PINNED",
          releaseMode: headers.governance.releaseMode,
          tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
          workspaceId: user.workspaceIds?.[0],
          ...(headers.governance.approvalId ? { approvalId: headers.governance.approvalId } : {})
        },
        {
          governanceOnly: true,
          ...(request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(caller.endUser ? { endUser: caller.endUser } : {}) } : {})
        }
      )
    );
    reply.header("x-federis-trace-id", governance.traceId);
    reply.header("x-federis-request-id", governance.requestId);
    if (governance.finalStatus !== "ANSWERED" || governance.finalAnswer !== question) {
      return sendOpenAiError(
        reply,
        403,
        governance.finalStatus !== "ANSWERED" ? governance.finalAnswer : "Federis AI withheld this request: the input guardrail changed the labels.",
        "permission_error",
        "request_refused"
      );
    }

    let result: Awaited<ReturnType<typeof detectObjects>>;
    try {
      result = await detectObjects({
        endpointUrl: model.endpointUrl,
        modelId: model.id,
        imageDataUri,
        labels: input.labels,
        ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
        fetcher: app.platform.integrationFetcher,
        timeoutMs: app.config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS
      });
    } catch (error) {
      return sendOpenAiError(reply, 502, error instanceof PerceptionModelError ? error.message : "The detection model failed.", "server_error", "model_unavailable", "model");
    }

    app.platform.auditVault.append({
      id: `audit_${randomUUID()}`,
      requestId: governance.requestId,
      traceId: governance.traceId,
      sequence: governance.auditEvents.length + 1,
      type: "inference_executed",
      actorUserId: user.id,
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId ?? installationTenant(request.server.config),
      occurredAt: new Date().toISOString(),
      summary: `Detection on ${model.id}: ${result.detections.length} object(s) for ${input.labels.length} label(s)`,
      detail: {
        route: "/v1/detections",
        model: model.id,
        labels: input.labels,
        detections: result.detections.length,
        ...(caller.endUser ? { endUser: caller.endUser } : {}),
        ...(request.apiKeyPrincipal ? { apiKeyId: request.apiKeyPrincipal.keyId } : {})
      }
    });

    return reply.status(200).send({
      id: `det_${governance.requestId}`,
      object: "detection.result",
      created: Math.floor(Date.now() / 1000),
      model: model.id,
      detections: result.detections,
      image_size: result.imageSize,
      federis: { requestId: governance.requestId, traceId: governance.traceId }
    });
  });

  // Speech to text (OpenAI's /v1/audio/transcriptions; /translations renders
  // English): a transcription model (catalog task "transcribe", Whisper on the
  // perception image). OpenAI clients send multipart form data (file, model,
  // language, response_format); a JSON body with the audio as a base64 data
  // URI works too. Governed like any request; the transcript passes the
  // output guardrail before it is returned.
  const handleAudio = async (request: FastifyRequest, reply: FastifyReply, task: "transcribe" | "translate") => {
    const maxAudioBytes = app.config.FEDERIS_AUDIO_MAX_UPLOAD_BYTES;
    const fields: Record<string, string> = {};
    let file: { name: string; mediaType: string; bytes: Buffer } | undefined;
    if (request.isMultipart()) {
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            const bytes = await part.toBuffer();
            if (part.fieldname === "file") file = { name: part.filename || "audio", mediaType: part.mimetype, bytes };
          } else {
            fields[part.fieldname] = String(part.value);
          }
        }
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 413) {
          return sendOpenAiError(reply, 413, `The audio file exceeds the ${formatMegabytes(maxAudioBytes)} limit.`, "invalid_request_error", "request_too_large", "file");
        }
        return sendOpenAiError(reply, 400, "The multipart form could not be read.", "invalid_request_error", "invalid_request");
      }
    } else {
      const body = (request.body ?? {}) as Record<string, unknown>;
      for (const key of ["model", "language", "response_format", "user", "filename"]) if (typeof body[key] === "string") fields[key] = body[key] as string;
      const uri = typeof body.file === "string" ? body.file : typeof body.audio === "string" ? body.audio : undefined;
      const match = uri ? DATA_URI.exec(uri) : null;
      if (match) file = { name: fields.filename ?? "audio", mediaType: match[1]!, bytes: Buffer.from(match[2]!, "base64") };
    }
    const parsed = AudioRequestSchema.safeParse(fields);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid audio request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", issue?.path.join(".") || "body");
    }
    const input = parsed.data;
    if (!file || file.bytes.length === 0) {
      return sendOpenAiError(reply, 400, "Send the audio as the multipart `file` field (or `file` as a base64 data:audio/... URI in a JSON body).", "invalid_request_error", "invalid_request", "file");
    }
    if (file.bytes.length > maxAudioBytes) {
      return sendOpenAiError(reply, 413, `The audio file exceeds the ${formatMegabytes(maxAudioBytes)} limit.`, "invalid_request_error", "request_too_large", "file");
    }
    const mediaType = audioMediaType(file.name, file.mediaType);
    if (!mediaType) {
      return sendOpenAiError(reply, 400, "Unsupported audio format; send WAV, FLAC, MP3 or Ogg Vorbis.", "invalid_request_error", "invalid_audio", "file");
    }

    const identity = await identifyCaller(request, reply, input);
    if (!identity) return reply;
    const { user, caller } = identity;
    const headers = readGovernanceHeaders(request, reply);
    if (!headers) return reply;

    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((candidate) => candidate.id === input.model);
    if (!model || model.task !== "transcribe" || !model.endpointUrl) {
      return sendOpenAiError(reply, 400, `Model ${input.model} is not a deployed speech-to-text model.`, "invalid_request_error", "model_not_transcription", "model");
    }
    const notReady = await checkModelReady(app, model.id);
    if (notReady) {
      if (notReady.retryAfterSeconds !== undefined) reply.header("retry-after", String(notReady.retryAfterSeconds));
      return sendOpenAiError(reply, 503, notReady.body.message, "server_error", notReady.body.errorCode === "FEDERIS-MODEL-LOADING" ? "model_loading" : "model_not_running", "model");
    }

    const name = file.name.slice(0, 200);
    const question = `[${task === "translate" ? "translation" : "transcription"}] ${task === "translate" ? "Translate into English" : "Transcribe"} the audio file "${name}"${input.language ? ` (language: ${input.language})` : ""}`;
    const governance = QueryResponseSchema.parse(
      await app.platform.queryService.execute(
        {
          userId: user.id,
          question,
          conversationHistory: [],
          targetRegion: headers.targetRegion.value ?? user.assignedRegions?.[0] ?? user.region,
          requestedClassification: headers.requestedClassification.value ?? "SECRET",
          requestedModel: model.id,
          routingMode: "PINNED",
          releaseMode: headers.governance.releaseMode,
          tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
          workspaceId: user.workspaceIds?.[0],
          ...(headers.governance.approvalId ? { approvalId: headers.governance.approvalId } : {})
        },
        {
          governanceOnly: true,
          ...(request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(caller.endUser ? { endUser: caller.endUser } : {}) } : {})
        }
      )
    );
    reply.header("x-federis-trace-id", governance.traceId);
    reply.header("x-federis-request-id", governance.requestId);
    if (governance.finalStatus !== "ANSWERED") {
      return sendOpenAiError(reply, 403, governance.finalAnswer, "permission_error", "request_refused");
    }

    let transcript: Awaited<ReturnType<typeof transcribeAudio>>;
    const startedAt = Date.now();
    try {
      transcript = await transcribeAudio({
        endpointUrl: model.endpointUrl,
        modelId: model.id,
        audioDataUri: `data:${mediaType};base64,${file.bytes.toString("base64")}`,
        ...(input.language ? { language: input.language } : {}),
        task,
        fetcher: app.platform.integrationFetcher,
        timeoutMs: Math.max(app.config.FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS, 300_000)
      });
    } catch (error) {
      return sendOpenAiError(reply, 502, error instanceof PerceptionModelError ? error.message : "The speech-to-text model failed.", "server_error", "model_unavailable", "model");
    }
    const reviewed = await app.platform.queryService.reviewModelOutput(governance, question, {
      provider: "triton-whisper",
      model: model.id,
      answer: transcript.text,
      confidence: 1,
      citations: [],
      notes: [],
      latencyMs: Date.now() - startedAt,
      degraded: false
    });

    app.platform.auditVault.append({
      id: `audit_${randomUUID()}`,
      requestId: governance.requestId,
      traceId: governance.traceId,
      sequence: governance.auditEvents.length + 1,
      type: "inference_executed",
      actorUserId: user.id,
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId ?? installationTenant(request.server.config),
      occurredAt: new Date().toISOString(),
      summary: `${task === "translate" ? "Translation" : "Transcription"} on ${model.id}: ${transcript.duration}s of audio${reviewed.refusal ? ", withheld" : ""}`,
      detail: {
        route: task === "translate" ? "/v1/audio/translations" : "/v1/audio/transcriptions",
        model: model.id,
        durationSeconds: transcript.duration,
        language: transcript.language,
        ...(reviewed.refusal ? { withheld: true } : reviewed.text !== transcript.text ? { modifiedByGuardrail: true } : {}),
        ...(caller.endUser ? { endUser: caller.endUser } : {}),
        ...(request.apiKeyPrincipal ? { apiKeyId: request.apiKeyPrincipal.keyId } : {})
      }
    });
    if (reviewed.refusal) return sendOpenAiError(reply, 403, reviewed.refusal, "permission_error", "output_withheld");

    const text = reviewed.text;
    // A guardrail that changed the transcript changed its segments too: they
    // collapse into one, so nothing it removed survives in a segment.
    const segments = text === transcript.text ? transcript.segments : [{ start: 0, end: transcript.duration, text }];
    if (input.response_format === "text") return reply.status(200).type("text/plain; charset=utf-8").send(text);
    if (input.response_format === "verbose_json") {
      return reply.status(200).send({
        task: task === "translate" ? "translate" : "transcribe",
        language: transcript.language,
        duration: transcript.duration,
        text,
        segments: segments.map((segment, id) => ({ id, ...segment }))
      });
    }
    return reply.status(200).send({ text });
  };

  app.post("/v1/audio/transcriptions", { bodyLimit: maxRequestBytes }, (request, reply) => handleAudio(request, reply, "transcribe"));
  app.post("/v1/audio/translations", { bodyLimit: maxRequestBytes }, (request, reply) => handleAudio(request, reply, "translate"));

  // Moderation (OpenAI's /v1/moderations). Text goes through the platform's
  // input guardrail (PII, prompt injection, the tenant's guardrail rules,
  // any external guardrail); images through the configured image-moderation
  // provider (content-moderation.ts). Categories are reported only for what
  // was actually evaluated — Federis's own ("federis/…") for text, the
  // provider's for images. An array of strings gets one result each; a
  // multimodal array (text and image_url parts) one result for the whole.
  app.post("/v1/moderations", { bodyLimit: maxRequestBytes }, async (request, reply) => {
    const parsed = ModerationRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOpenAiError(reply, 400, `Invalid moderation request.${issue?.message ? ` ${issue.message}.` : ""}`, "invalid_request_error", "invalid_request", issue?.path.join(".") || "input");
    }
    const input = parsed.data;
    const identity = await identifyCaller(request, reply, input);
    if (!identity) return reply;
    const { user, caller } = identity;

    // One group per result: strings each alone, a multimodal array together.
    const groups: Array<{ texts: string[]; images: string[] }> =
      typeof input.input === "string"
        ? [{ texts: [input.input], images: [] }]
        : input.input.every((item) => typeof item === "string")
          ? (input.input as string[]).map((text) => ({ texts: [text], images: [] }))
          : [
              {
                texts: (input.input as Array<{ type: string; text?: string }>).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])),
                images: (input.input as Array<{ type: string; image_url?: { url?: string } | string }>).flatMap((part) => {
                  if (part.type !== "image_url") return [];
                  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
                  return url ? [url] : [];
                })
              }
            ];
    const moderation = app.contentModerationProvider;
    if (groups.some((group) => group.images.length > 0) && !moderation.available) {
      return sendOpenAiError(reply, 400, "Image moderation is not configured on this deployment (FEDERIS_MODERATION_PROVIDER_MODE).", "invalid_request_error", "image_moderation_unavailable", "input");
    }
    const maxImageBytes = app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES;
    const images: Array<Array<{ mediaType: string; bytes: Buffer }>> = [];
    for (const group of groups) {
      const decoded: Array<{ mediaType: string; bytes: Buffer }> = [];
      for (const url of group.images) {
        if (/^https?:\/\//iu.test(url)) {
          try {
            decoded.push(
              await fetchRemoteImage(url, {
                mode: app.config.FEDERIS_REMOTE_IMAGE_FETCH,
                allowlist: app.config.FEDERIS_REMOTE_IMAGE_ALLOWLIST.split(","),
                maxBytes: maxImageBytes,
                timeoutMs: app.config.FEDERIS_REMOTE_IMAGE_FETCH_TIMEOUT_MS,
                egress: app.egressPolicyEngine
              })
            );
          } catch (error) {
            return sendOpenAiError(reply, 400, error instanceof RemoteImageFetchError ? error.message : "The image URL could not be fetched.", "invalid_request_error", "invalid_image", "input");
          }
          continue;
        }
        const match = IMAGE_DATA_URI.exec(url);
        if (!match) return sendOpenAiError(reply, 400, "image_url must be a PNG, JPEG or WebP image as a base64 data URI or an http(s) URL.", "invalid_request_error", "invalid_image", "input");
        const bytes = Buffer.from(match[2]!, "base64");
        if (bytes.byteLength > maxImageBytes) return sendOpenAiError(reply, 400, `An image exceeds the ${formatMegabytes(maxImageBytes)} limit.`, "invalid_request_error", "invalid_image", "input");
        decoded.push({ mediaType: match[1]!, bytes });
      }
      images.push(decoded);
    }

    const allTexts = groups.flatMap((group) => group.texts);
    let textResults: Awaited<ReturnType<FastifyInstance["platform"]["queryService"]["moderateText"]>> = [];
    try {
      textResults =
        allTexts.length > 0
          ? await app.platform.queryService.moderateText(
              {
                userId: user.id,
                question: "[moderation]",
                targetRegion: user.assignedRegions?.[0] ?? user.region,
                requestedClassification: "SECRET",
                requestedModel: "federis-moderation",
                tenantId: request.authPrincipal?.tenantId ?? user.tenantId,
                workspaceId: user.workspaceIds?.[0]
              },
              allTexts,
              request.apiKeyPrincipal ? { apiKeyPrincipal: request.apiKeyPrincipal, ...(caller.endUser ? { endUser: caller.endUser } : {}) } : {}
            )
          : [];
    } catch (error) {
      request.log.error({ err: error }, "Text moderation failed");
      return sendOpenAiError(reply, 502, "The text guardrail could not evaluate the input.", "server_error", "moderation_unavailable");
    }

    const threshold = app.config.FEDERIS_MODERATION_IMAGE_THRESHOLD;
    const results = [];
    let textCursor = 0;
    for (const [index, group] of groups.entries()) {
      const categories: Record<string, boolean> = {};
      const scores: Record<string, number> = {};
      const appliedTo: Record<string, Array<"text" | "image">> = {};
      const mark = (category: string, flagged: boolean, score: number, type: "text" | "image") => {
        categories[category] = (categories[category] ?? false) || flagged;
        scores[category] = Math.max(scores[category] ?? 0, score);
        appliedTo[category] = [...new Set([...(appliedTo[category] ?? []), type])];
      };
      for (const result of textResults.slice(textCursor, textCursor + group.texts.length)) {
        for (const [category, flagged] of Object.entries(result.categories)) mark(category, flagged, flagged ? 1 : 0, "text");
      }
      const textFlagged = textResults.slice(textCursor, textCursor + group.texts.length).some((result) => result.flagged);
      textCursor += group.texts.length;
      let imageFlagged = false;
      for (const image of images[index] ?? []) {
        let scored: Awaited<ReturnType<ContentModerationProvider["moderateImage"]>>;
        try {
          const fitted = await fitImage(image, app.config.FEDERIS_IMAGE_MAX_EDGE_PX);
          scored = await moderation.moderateImage({ mediaType: fitted.mediaType, bytes: fitted.bytes });
        } catch (error) {
          return sendOpenAiError(reply, 502, error instanceof Error ? error.message : "Image moderation failed.", "server_error", "moderation_unavailable");
        }
        for (const [category, score] of Object.entries(scored.categoryScores)) {
          mark(category, score >= threshold, score, "image");
          imageFlagged ||= score >= threshold;
        }
      }
      results.push({ flagged: textFlagged || imageFlagged, categories, category_scores: scores, category_applied_input_types: appliedTo });
    }

    return reply.status(200).send({ id: `modr-${request.id}`, model: input.model ?? `federis-moderation:${moderation.id}`, results });
  });

  app.post("/v1/embeddings", async (request, reply) => {
    const parsed = OpenAiEmbeddingRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const detail = firstIssue?.message
        ? ` ${firstIssue.message}.`
        : "";

      return sendOpenAiError(
        reply,
        400,
        `Invalid OpenAI-compatible embeddings request.${detail}`,
        "invalid_request_error",
        "invalid_request",
        firstIssue?.path.join(".") || "body"
      );
    }

    const input = parsed.data;
    const { userId } = resolveCaller(request, input, app.config.FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID);

    if (!userId && !request.apiKeyPrincipal) {
      return sendOpenAiError(
        reply,
        400,
        "Federis AI embeddings route requires user context via bearer token subject, body.user, x-federis-user-id, or a scoped Federis API key.",
        "invalid_request_error",
        "user_context_required",
        "user"
      );
    }

    const inputs = normalizeEmbeddingInputs(input.input);
    const actorUserId =
      userId ?? request.apiKeyPrincipal?.actorId ?? request.authPrincipal?.userId ?? "unknown";
    const promptTokens = inputs.reduce(
      (total, value) => total + estimateTokens(value),
      0
    );

    // Embeddings consume real provider tokens the same way chat completions
    // do, so they must be metered against the same department/user monthly
    // budgets rather than bypassing quota enforcement entirely.
    const embeddingUser = app.platform.bootstrap.users.find(
      (candidate) => candidate.id === actorUserId
    ) ?? (request.authPrincipal || request.apiKeyPrincipal ? app.platform.bootstrap.users[0] : undefined);
    if (embeddingUser) {
      const meterResult = await app.platform.queryService.meterAncillaryUsage({
        userId: embeddingUser.id,
        department: embeddingUser.department,
        tenantId: embeddingUser.tenantId ?? organizationTenantOr(LOCAL_DEMO_BANK_TENANT_ID),
        estimatedTokens: promptTokens,
        requestId: `emb_${randomUUID()}`
      });
      if (!meterResult.allowed) {
        appendOpenAiEmbeddingAudit(request, {
          actorUserId,
          model: input.model,
          inputCount: inputs.length,
          promptTokens,
          status: "FAILED",
          providerMode: app.config.FEDERIS_EMBEDDING_PROVIDER_MODE,
          error: meterResult.reason
        });
        return sendOpenAiError(
          reply,
          429,
          `Federis AI denied this embeddings request: ${meterResult.reason}`,
          "insufficient_quota",
          "token_budget_exceeded",
          "input"
        );
      }
    }

    let embeddings: number[][];
    // A deployed catalog embedding model (Model Factory, e.g. bge-m3) answers
    // itself, at its own endpoint and served name; any other name keeps the
    // platform's configured embedding provider. (Every request used to go to
    // that provider while the response named the requested model.)
    const catalogEmbeddingModel = (await app.platform.adminRegistry.getModelCatalog()).models.find(
      (model) => model.id === input.model && model.task === "embed" && Boolean(model.endpointUrl)
    );
    try {
      const adapter = catalogEmbeddingModel ? buildEmbeddingAdapter({
        mode: "http",
        endpoint: catalogEmbeddingModel.endpointUrl!.replace(/\/+$/u, "").endsWith("/embeddings")
          ? catalogEmbeddingModel.endpointUrl!
          : `${catalogEmbeddingModel.endpointUrl!.replace(/\/+$/u, "")}/embeddings`,
        // Model Factory's vLLM deploys serve the catalog id (--served-model-name).
        model: catalogEmbeddingModel.runtimeTarget === "vllm" ? catalogEmbeddingModel.id : catalogEmbeddingModel.providerModelId,
        ...(catalogEmbeddingModel.apiKey ? { apiKey: catalogEmbeddingModel.apiKey } : {}),
        timeoutMs: Math.max(app.config.FEDERIS_EMBEDDING_TIMEOUT_MS, 30_000),
        fetcher: buildIntegrationFetcher(app.config)
      }) : buildEmbeddingAdapter({
        mode: app.config.FEDERIS_EMBEDDING_PROVIDER_MODE,
        ...(app.config.FEDERIS_EMBEDDING_ENDPOINT
          ? { endpoint: app.config.FEDERIS_EMBEDDING_ENDPOINT }
          : {}),
        ...(app.config.FEDERIS_EMBEDDING_MODEL
          ? { model: app.config.FEDERIS_EMBEDDING_MODEL }
          : {}),
        ...(app.config.FEDERIS_EMBEDDING_API_KEY
          ? { apiKey: app.config.FEDERIS_EMBEDDING_API_KEY }
          : {}),
        timeoutMs: app.config.FEDERIS_EMBEDDING_TIMEOUT_MS,
        fetcher: buildIntegrationFetcher(app.config)
      });
      embeddings = await adapter.generateEmbeddings(inputs);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "unexpected embedding failure";
      appendOpenAiEmbeddingAudit(request, {
        actorUserId,
        model: input.model,
        inputCount: inputs.length,
        promptTokens,
        status: "FAILED",
        providerMode: app.config.FEDERIS_EMBEDDING_PROVIDER_MODE,
        error: message
      });
      return sendOpenAiError(
        reply,
        503,
        `Federis AI embedding provider is unavailable: ${message}`,
        "server_error",
        "embedding_provider_unavailable",
        "model"
      );
    }
    appendOpenAiEmbeddingAudit(request, {
      actorUserId,
      model: input.model,
      inputCount: inputs.length,
      promptTokens,
      status: "SUCCESS",
      providerMode: app.config.FEDERIS_EMBEDDING_PROVIDER_MODE,
      vectorCount: embeddings.length,
      vectorDimensions: embeddings[0]?.length ?? 0
    });

    return reply.status(200).send({
      object: "list",
      data: embeddings.map((embedding, index) => ({
        object: "embedding",
        index,
        embedding
      })),
      model: input.model,
      usage: {
        prompt_tokens: promptTokens,
        total_tokens: promptTokens
      }
    });
  });
};
