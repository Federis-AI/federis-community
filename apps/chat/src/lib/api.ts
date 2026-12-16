import {
  ChatArtifactUploadResponseSchema,
  ChatCapabilityStatusSchema,
  ChatModelStatusResponseSchema,
  type ChatModelStatus,
  ChatConversationDetailSchema,
  ChatConversationListSchema,
  ChatConversationSchema,
  ChatExportSchema,
  ChatImagePlanSchema,
  ChatMessageExchangeSchema,
  ChatMessageSchema,
  GenerateChatImageResponseSchema,
  HumanEscalationSchema,
  UserSchema,
  type ChatAttachment,
  type ChatCapabilityStatus,
  type Classification,
  type ChatConversation,
  type ChatConversationDetail,
  type ChatConversationStatus,
  type ChatExport,
  type ChatImagePlan,
  type GenerateChatImageResponse,
  type ImageAspectRatio,
  type ChatMessage,
  type ChatMessageExchange,
  type HumanEscalation,
  type User
} from "@federis/contracts";
import { z } from "zod/v3";

import { getRuntimeConfig } from "./runtime-config.js";

const ChatSessionSchema = z.object({
  user: UserSchema,
  models: z.array(z.string().min(1)).min(1)
});

const LocalLoginSchema = z.object({
  accessToken: z.string().min(1),
  userId: z.string().min(1),
  role: z.string().min(1)
});

export type ChatSession = {
  user: User;
  models: string[];
};

export type LocalLogin = z.infer<typeof LocalLoginSchema>;
export type {
  ChatAttachment,
  ChatCapabilityStatus,
  Classification,
  ChatConversation,
  ChatConversationDetail,
  ChatConversationStatus,
  ChatExport,
  ChatMessage,
  ChatMessageExchange,
  HumanEscalation
};

const apiBaseUrl = (): string =>
  getRuntimeConfig().apiBaseUrl ?? "";

export const normalizeApiBearerToken = (
  token: string | undefined
): string | undefined => {
  let normalized = token?.trim();

  if (!normalized) {
    return undefined;
  }

  const bearerMatch = /^Bearer\s+(.+)$/iu.exec(normalized);
  if (bearerMatch) {
    normalized = bearerMatch[1]?.trim();
  }

  return normalized || undefined;
};

const requestJson = async <T>(
  path: string,
  token: string | undefined,
  init?: RequestInit
): Promise<T> => {
  const headers = new Headers(init?.headers);
  const normalizedToken = normalizeApiBearerToken(token);
  if (normalizedToken) {
    headers.set("authorization", `Bearer ${normalizedToken}`);
  }
  const response = await fetch(`${apiBaseUrl()}${path}`, { ...init, headers });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { error?: string; message?: string }
      | null;
    throw new Error(
      body?.error ?? body?.message ?? `Request failed with status ${response.status}.`
    );
  }

  return (await response.json()) as T;
};

const requestEmpty = async (
  path: string,
  token: string | undefined,
  init?: RequestInit
): Promise<void> => {
  const headers = new Headers(init?.headers);
  const normalizedToken = normalizeApiBearerToken(token);
  if (normalizedToken) {
    headers.set("authorization", `Bearer ${normalizedToken}`);
  }
  const response = await fetch(`${apiBaseUrl()}${path}`, { ...init, headers });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { error?: string; message?: string }
      | null;
    throw new Error(body?.error ?? body?.message ?? `Request failed with status ${response.status}.`);
  }
};

const requestBlob = async (
  path: string,
  token: string | undefined
): Promise<Blob> => {
  const headers = new Headers();
  const normalizedToken = normalizeApiBearerToken(token);
  if (normalizedToken) {
    headers.set("authorization", `Bearer ${normalizedToken}`);
  }
  const response = await fetch(`${apiBaseUrl()}${path}`, { headers });
  if (!response.ok) throw new Error(`Artifact request failed with status ${response.status}.`);
  return await response.blob();
};

export const fetchChatSession = async (
  token?: string
): Promise<ChatSession> =>
  ChatSessionSchema.parse(
    await requestJson<unknown>("/api/chat/session", token)
  );

// `model` is the conversation's own selected model (ChatConversation.model)
// — passing it returns per-model modelImageInput/modelImageOutput fields
// alongside the platform-wide flags, so upload/generate-image controls can
// be shown only when THIS model actually supports it (vision works like
// any other chat model; there's no separate role/assignment to check).
export const fetchChatCapabilities = async (
  token?: string,
  model?: string
): Promise<ChatCapabilityStatus> =>
  ChatCapabilityStatusSchema.parse(
    await requestJson<unknown>(
      `/api/chat/capabilities${model ? `?model=${encodeURIComponent(model)}` : ""}`,
      token
    )
  );

// Whether each of the user's chat models can answer right now (scaled down,
// loading, degraded …), for the model picker.
export const fetchChatModelStatuses = async (token?: string): Promise<Record<string, ChatModelStatus>> =>
  ChatModelStatusResponseSchema.parse(await requestJson<unknown>("/api/chat/models/status", token)).models;

export const loginWithLocalCredentials = async (
  username: string,
  password: string
): Promise<LocalLogin> =>
  LocalLoginSchema.parse(
    await requestJson<unknown>("/api/auth/login", undefined, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password })
    })
  );

export const listChatConversations = async (
  token: string | undefined,
  status: ChatConversationStatus = "ACTIVE"
): Promise<ChatConversation[]> =>
  ChatConversationListSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations?status=${status}`, token)
  ).conversations;

export const createChatConversation = async (
  token: string | undefined,
  model: string
): Promise<ChatConversation> =>
  ChatConversationSchema.parse(
    await requestJson<unknown>("/api/chat/conversations", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "New conversation", model })
    })
  );

export const fetchChatConversation = async (
  token: string | undefined,
  conversationId: string
): Promise<ChatConversationDetail> =>
  ChatConversationDetailSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations/${conversationId}`, token)
  );

export const updateChatConversation = async (
  token: string | undefined,
  conversation: ChatConversation,
  update: Partial<Pick<ChatConversation, "title" | "model" | "status" | "pinned">>
): Promise<ChatConversation> =>
  ChatConversationSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations/${conversation.id}`, token, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...update, version: conversation.version })
    })
  );

export const deleteChatConversation = async (
  token: string | undefined,
  conversationId: string
): Promise<void> =>
  requestEmpty(`/api/chat/conversations/${conversationId}`, token, { method: "DELETE" });

export const sendChatMessage = async (
  token: string | undefined,
  conversationId: string,
  input: {
    content: string;
    model: string;
    parentMessageId?: string;
    classification: Classification;
    webSearch: boolean;
    artifactReferences: Array<{ artifactId: string }>;
    attachments?: [];
  },
  signal?: AbortSignal
): Promise<ChatMessageExchange> =>
  ChatMessageExchangeSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations/${conversationId}/messages`, token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      ...(signal ? { signal } : {})
    })
  );

// POST /api/chat/conversations/:id/messages/stream — same request shape as
// sendChatMessage, but relays each answer token to `onToken` as it arrives
// over SSE instead of waiting for the whole answer. Resolves with the same
// ChatMessageExchange sendChatMessage would have returned once the server
// emits its "done" event — callers should treat the resolved exchange's
// assistantMessage.content as the source of truth for what to display,
// not the concatenation of tokens already passed to onToken: a guardrail/
// hallucination refusal, or a rule-based extractive/factual/web-grounded
// answer, can all replace the raw streamed text (see
// runChatMessagePipeline in apps/api's chat.ts). A "error" event with
// retract:true means no final answer was produced at all — discard
// whatever onToken already rendered and surface `message` as the failure.
export const sendChatMessageStream = async (
  token: string | undefined,
  conversationId: string,
  input: {
    content: string;
    model: string;
    parentMessageId?: string;
    classification: Classification;
    webSearch: boolean;
    artifactReferences: Array<{ artifactId: string }>;
    attachments?: [];
  },
  onToken: (token: string) => void,
  signal?: AbortSignal
): Promise<ChatMessageExchange> => {
  let exchange: ChatMessageExchange | undefined;
  await postSse(`/api/chat/conversations/${conversationId}/messages/stream`, token, input, signal, (event) => {
    if (event.type === "token" && typeof event.token === "string") {
      onToken(event.token);
    } else if (event.type === "done") {
      exchange = ChatMessageExchangeSchema.parse({
        conversation: event.conversation,
        userMessage: event.userMessage,
        assistantMessage: event.assistantMessage
      });
    }
  });
  if (!exchange) {
    throw new Error("Streaming response ended without a completed message.");
  }
  return exchange;
};

type SseEvent = { type: string; [key: string]: unknown };

/**
 * A failed chat request, with the server's error code — e.g.
 * "FEDERIS-MODEL-LOADING" (GPU scheduling is loading the model; resend
 * after retryAfterSeconds).
 */
export class ChatRequestError extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "ChatRequestError";
  }
}

export const MODEL_LOADING_ERROR_CODE = "FEDERIS-MODEL-LOADING";
/** RBI MRMF kill switch: model risk governance suspended the model mid-answer. */
export const MODEL_SUSPENDED_ERROR_CODE = "FEDERIS-4016";

// POSTs `body` and hands each SSE `data:` event to `onEvent` until the
// stream ends; an {type:"error"} event rejects with its message.
const postSse = async (
  path: string,
  token: string | undefined,
  body: unknown,
  signal: AbortSignal | undefined,
  onEvent: (event: SseEvent) => void
): Promise<void> => {
  const headers = new Headers({ "content-type": "application/json" });
  const normalizedToken = normalizeApiBearerToken(token);
  if (normalizedToken) headers.set("authorization", `Bearer ${normalizedToken}`);

  const response = await fetch(`${apiBaseUrl()}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  });

  if (!response.ok || !response.body) {
    const errorBody = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
      errorCode?: string;
      retryAfterSeconds?: number;
    } | null;
    const retryAfter = errorBody?.retryAfterSeconds ?? (Number(response.headers.get("retry-after")) || undefined);
    throw new ChatRequestError(
      errorBody?.error ?? errorBody?.message ?? `Request failed with status ${response.status}.`,
      errorBody?.errorCode,
      retryAfter
    );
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
      let event: SseEvent;
      try {
        event = JSON.parse(data) as SseEvent;
      } catch {
        continue; // skip a malformed SSE line rather than aborting the stream
      }
      if (event.type === "error") {
        throw new ChatRequestError(
          typeof event.message === "string" ? event.message : "The AI processing service encountered an error.",
          typeof event.errorCode === "string" ? event.errorCode : undefined,
          typeof event.retryAfterSeconds === "number" ? event.retryAfterSeconds : undefined
        );
      }
      onEvent(event);
    }
  }
};

// POST /api/chat/conversations/:id/images/stream — `onPlan` gets how the
// image will be rendered (new or an edit of the previous image, and its
// aspect ratio) as soon as the server has read the prompt, before the
// model runs; resolves with the finished exchange.
export const generateChatImageStream = async (
  token: string | undefined,
  conversationId: string,
  input: { prompt: string; classification: Classification; aspectRatio?: ImageAspectRatio },
  onPlan: (plan: ChatImagePlan) => void,
  signal?: AbortSignal
): Promise<GenerateChatImageResponse> => {
  let result: GenerateChatImageResponse | undefined;
  await postSse(`/api/chat/conversations/${conversationId}/images/stream`, token, input, signal, (event) => {
    if (event.type === "plan") onPlan(ChatImagePlanSchema.parse(event.plan));
    else if (event.type === "done") result = GenerateChatImageResponseSchema.parse(event);
  });
  if (!result) throw new Error("Image stream ended without a result.");
  return result;
};

export const uploadChatArtifact = async (
  token: string | undefined,
  input: {
    conversationId: string;
    name: string;
    mediaType: string;
    dataBase64: string;
    classification: Classification;
  }
) =>
  ChatArtifactUploadResponseSchema.parse(
    await requestJson<unknown>("/api/chat/artifacts", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    })
  );

export const fetchChatArtifact = async (
  token: string | undefined,
  path: string
): Promise<Blob> => requestBlob(path, token);

export const generateChatImage = async (
  token: string | undefined,
  conversationId: string,
  input: { prompt: string; classification: Classification; aspectRatio?: string }
): Promise<ChatMessageExchange> =>
  GenerateChatImageResponseSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations/${conversationId}/images`, token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    })
  );

export const synthesizeChatSpeech = async (
  token: string | undefined,
  conversationId: string,
  messageId: string
): Promise<ChatAttachment> =>
  ChatArtifactUploadResponseSchema.parse(
    await requestJson<unknown>(
      `/api/chat/conversations/${conversationId}/messages/${messageId}/speech`,
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ voice: "default" })
      }
    )
  ).artifact;

export const submitChatFeedback = async (
  token: string | undefined,
  conversationId: string,
  messageId: string,
  rating: "UP" | "DOWN"
): Promise<ChatMessage> =>
  ChatMessageSchema.parse(
    await requestJson<unknown>(
      `/api/chat/conversations/${conversationId}/messages/${messageId}/feedback`,
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating })
      }
    )
  );

export const exportChatConversation = async (
  token: string | undefined,
  conversationId: string
): Promise<ChatExport> =>
  ChatExportSchema.parse(
    await requestJson<unknown>(`/api/chat/conversations/${conversationId}/export`, token)
  );

// RBI MRMF §59(iii) — ask for a person on an answer. The server returns the
// same case when asked again for the same answer (200), so repeat calls are safe.
export const requestHumanEscalation = async (
  token: string | undefined,
  conversationId: string,
  messageId: string,
  reason?: string
): Promise<HumanEscalation> =>
  HumanEscalationSchema.parse(
    await requestJson<unknown>(
      `/api/chat/conversations/${conversationId}/messages/${messageId}/escalate`,
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reason ? { reason } : {})
      }
    )
  );
