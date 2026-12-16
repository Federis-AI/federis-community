import { z } from "zod/v3";

import { ClassificationSchema } from "./basic-schemas.js";
import { ImageAspectRatioSchema } from "./intent.js";

export const ChatConversationStatusSchema = z.enum(["ACTIVE", "ARCHIVED"]);
export type ChatConversationStatus = z.infer<typeof ChatConversationStatusSchema>;

export const ChatMessageRoleSchema = z.enum(["USER", "ASSISTANT", "SYSTEM"]);
export type ChatMessageRole = z.infer<typeof ChatMessageRoleSchema>;

export const ChatMessageStatusSchema = z.enum([
  "PENDING",
  "COMPLETE",
  "FAILED",
  "STOPPED"
]);
export type ChatMessageStatus = z.infer<typeof ChatMessageStatusSchema>;

export const ChatCitationSchema = z.object({
  documentId: z.string().min(1),
  title: z.string().min(1),
  excerpt: z.string(),
  region: z.string().min(1),
  classification: ClassificationSchema,
  score: z.number().min(0).max(1),
  url: z.string().url().optional()
});
export type ChatCitation = z.infer<typeof ChatCitationSchema>;

export const ChatAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(127),
  kind: z
    .enum(["DOCUMENT", "IMAGE", "AUDIO", "GENERATED_IMAGE", "GENERATED_AUDIO"])
    .default("DOCUMENT"),
  sizeBytes: z.number().int().nonnegative().max(26_214_400),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["PROCESSING", "VALIDATED", "READY", "REJECTED"]),
  classification: ClassificationSchema,
  downloadPath: z.string().startsWith("/api/chat/artifacts/").optional(),
  processingSummary: z.string().max(2000).optional(),
  // Pixel size of an image, when known (generated images) — the chat sizes
  // its loading placeholder from it, so nothing shifts when the image lands.
  width: z.number().int().positive().max(20_000).optional(),
  height: z.number().int().positive().max(20_000).optional(),
  createdAt: z.string().datetime()
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

// RBI MRM 2026 §59(ii) — AI disclosure object attached to every assistant message
export const AiDisclosureSchema = z.object({
  isAiGenerated: z.literal(true),
  systemName: z.string().default("Federis AI"),
  regulatoryBasis: z.string().default("RBI Model Risk Management Guidance 2026, §59(ii)"),
  limitations: z.array(z.string()).default([
    "Outputs may be incomplete or incorrect — verify with authoritative sources before acting.",
    "This system does not replace professional or legal advice.",
    "Content is AI-generated and has not been independently verified."
  ]),
  humanEscalationAvailable: z.boolean().default(true),
  humanEscalationPrompt: z
    .string()
    .default("You may request human assistance at any time by asking to speak with a human agent.")
});
export type AiDisclosure = z.infer<typeof AiDisclosureSchema>;

// RBI MRM 2026 §59(iii) — human escalation request record
export const HumanEscalationStatusSchema = z.enum([
  // Recorded in the audit trail only (no handoff queue configured).
  "REQUESTED",
  // In the tenant's handoff queue, waiting for a handler.
  "QUEUED",
  "ACKNOWLEDGED",
  "IN_PROGRESS",
  "RESOLVED",
  "CLOSED"
]);
export type HumanEscalationStatus = z.infer<typeof HumanEscalationStatusSchema>;

export const HumanEscalationSchema = z.object({
  escalationId: z.string().min(1),
  requestedAt: z.string().datetime(),
  status: HumanEscalationStatusSchema,
  // QUEUED: persisted in the tenant's handoff queue, to be picked up by this time.
  slaDueAt: z.string().datetime().optional(),
  assignedTo: z.string().optional(),
  resolvedAt: z.string().datetime().optional(),
  resolutionNote: z.string().max(2000).optional()
});
export type HumanEscalation = z.infer<typeof HumanEscalationSchema>;

export const RequestHumanEscalationSchema = z.object({
  reason: z.string().trim().max(1000).optional()
});
export type RequestHumanEscalation = z.infer<typeof RequestHumanEscalationSchema>;

// Reports whether a message's "Web" search actually reached its provider —
// distinct from "attempted and found zero results". Without this, a
// SearXNG/Brave/DuckDuckGo/multimodal-gateway outage looked identical to a
// legitimate empty result set: the chat still answered (just without web
// grounding) with nothing anywhere — logs, audit trail, or UI — to tell an
// operator or the user that the search itself never actually ran.
export const ChatGovernanceWebSearchSchema = z.object({
  attempted: z.boolean(),
  succeeded: z.boolean(),
  provider: z.string().min(1),
  resultCount: z.number().int().nonnegative(),
  error: z.string().max(2000).optional()
});
export type ChatGovernanceWebSearch = z.infer<typeof ChatGovernanceWebSearchSchema>;

export const ChatGovernanceSchema = z.object({
  finalStatus: z.enum(["ANSWERED", "DENIED", "REFUSED", "HELD_FOR_REVIEW"]),
  requestId: z.string().min(1),
  traceId: z.string().min(1),
  model: z.string().min(1),
  policy: z.string().min(1),
  guardrail: z.string().min(1),
  auditEventCount: z.number().int().nonnegative(),
  evidenceScore: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  latencyMs: z.number().int().nonnegative(),
  aiDisclosure: AiDisclosureSchema.optional(),
  humanEscalation: HumanEscalationSchema.optional(),
  // RBI MRMF §§60-61: the review case of an answer held for a reviewer
  // (finalStatus HELD_FOR_REVIEW) and when its review is due.
  reviewHold: z.object({ reviewCaseId: z.string(), reason: z.string(), dueAt: z.string() }).optional(),
  webSearch: ChatGovernanceWebSearchSchema.optional(),
  preGuardrail: z
    .object({
      action: z.enum(["ALLOW", "MODIFY", "REFUSE", "REJECT"]),
      piiIntervention: z.boolean(),
      maskedPrompt: z.string(),
      failClosed: z.boolean(),
      interventions: z
        .array(
          z.object({
            type: z.string().min(1),
            summary: z.string(),
            before: z.string().optional(),
            after: z.string().optional(),
            displayToken: z.string().optional()
          })
        )
        .default([])
    })
    .optional()
});
export type ChatGovernance = z.infer<typeof ChatGovernanceSchema>;

export const ChatFeedbackSchema = z.object({
  rating: z.enum(["UP", "DOWN"]),
  reason: z.string().trim().max(1000).optional(),
  createdAt: z.string().datetime()
});
export type ChatFeedback = z.infer<typeof ChatFeedbackSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  role: ChatMessageRoleSchema,
  status: ChatMessageStatusSchema,
  content: z.string().max(100_000),
  classification: ClassificationSchema.default("TOP_SECRET"),
  createdAt: z.string().datetime(),
  parentMessageId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  attachments: z.array(ChatAttachmentSchema).default([]),
  citations: z.array(ChatCitationSchema).default([]),
  governance: ChatGovernanceSchema.optional(),
  feedback: ChatFeedbackSchema.optional()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatConversationSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  title: z.string().trim().min(1).max(120),
  model: z.string().min(1),
  status: ChatConversationStatusSchema,
  pinned: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastMessageAt: z.string().datetime().optional(),
  messageCount: z.number().int().nonnegative(),
  version: z.number().int().positive()
});
export type ChatConversation = z.infer<typeof ChatConversationSchema>;

export const ChatConversationDetailSchema = ChatConversationSchema.extend({
  messages: z.array(ChatMessageSchema)
});
export type ChatConversationDetail = z.infer<typeof ChatConversationDetailSchema>;

export const CreateChatConversationRequestSchema = z.object({
  title: z.string().trim().min(1).max(120).default("New conversation"),
  model: z.string().min(1)
});
export type CreateChatConversationRequest = z.infer<
  typeof CreateChatConversationRequestSchema
>;

export const UpdateChatConversationRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    model: z.string().min(1).optional(),
    status: ChatConversationStatusSchema.optional(),
    pinned: z.boolean().optional(),
    version: z.number().int().positive()
  })
  .refine(
    (input) =>
      input.title !== undefined ||
      input.model !== undefined ||
      input.status !== undefined ||
      input.pinned !== undefined,
    "At least one conversation field must be updated."
  );
export type UpdateChatConversationRequest = z.infer<
  typeof UpdateChatConversationRequestSchema
>;

export const ChatAttachmentUploadSchema = z.object({
  name: z.string().trim().min(1).max(255),
  mediaType: z.enum([
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json"
  ]),
  sizeBytes: z.number().int().nonnegative().max(1_048_576),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  extractedText: z.string().max(100_000),
  classification: ClassificationSchema
});
export type ChatAttachmentUpload = z.infer<typeof ChatAttachmentUploadSchema>;

export const ChatArtifactUploadRequestSchema = z.object({
  conversationId: z.string().min(8).max(100),
  name: z.string().trim().min(1).max(255),
  mediaType: z.enum([
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "image/png",
    "image/jpeg",
    "image/webp",
    "audio/webm",
    "audio/wav",
    "audio/mpeg",
    "audio/mp4"
  ]),
  dataBase64: z.string().min(1).max(35_000_000),
  classification: ClassificationSchema
});
export type ChatArtifactUploadRequest = z.infer<
  typeof ChatArtifactUploadRequestSchema
>;

export const ChatArtifactUploadResponseSchema = z.object({
  artifact: ChatAttachmentSchema,
  transcript: z.string().max(100_000).optional()
});
export type ChatArtifactUploadResponse = z.infer<
  typeof ChatArtifactUploadResponseSchema
>;

export const ChatArtifactReferenceSchema = z.object({
  artifactId: z.string().min(8).max(100)
});
export type ChatArtifactReference = z.infer<typeof ChatArtifactReferenceSchema>;

// Whether a chat model can answer right now (GET /api/chat/models/status),
// for the model picker: READY, LOADING (etaSeconds), LOADS_ON_USE (an
// exclusive GPU loads it when used), SCALED_DOWN (turned off / 0 replicas),
// DEGRADED or DOWN.
export const ChatModelStateSchema = z.enum(["READY", "LOADING", "LOADS_ON_USE", "SCALED_DOWN", "DEGRADED", "DOWN"]);
export const ChatModelStatusSchema = z.object({
  state: ChatModelStateSchema,
  detail: z.string().optional(),
  etaSeconds: z.number().int().nonnegative().optional()
});
export type ChatModelStatus = z.infer<typeof ChatModelStatusSchema>;
export const ChatModelStatusResponseSchema = z.object({
  models: z.record(z.string(), ChatModelStatusSchema)
});
export type ChatModelStatusResponse = z.infer<typeof ChatModelStatusResponseSchema>;

export const ChatCapabilityStatusSchema = z.object({
  binaryDocuments: z.boolean(),
  imageAnalysis: z.boolean(),
  voiceInput: z.boolean(),
  voiceOutput: z.boolean(),
  publicWebSearch: z.boolean(),
  imageGeneration: z.boolean(),
  provider: z.string().min(1),
  publicWebSearchProvider: z.string().min(1),
  publicWebSearchMode: z.enum(["disabled", "provider", "native", "demo", "searxng"]),
  artifactStore: z.string().min(1),
  maximumUploadBytes: z.number().int().positive(),
  // Per-model, not platform-wide: whether the specific model passed via
  // ?model= actually supports image input/output (deploy-time declared
  // modality, or confirmed by real capability discovery). Vision works
  // exactly like any other chat model with no separate role/assignment —
  // this is the one place capability shows up, gating the chat UI's
  // upload/generate-image controls per the caller's selected model.
  // Omitted when no ?model= query param was supplied.
  modelId: z.string().optional(),
  modelImageInput: z.boolean().optional(),
  modelImageOutput: z.boolean().optional(),
  // false for an image-generation-only model: every message it gets is an
  // image prompt (the composer sends it to the image route).
  modelTextOutput: z.boolean().optional()
});
export type ChatCapabilityStatus = z.infer<typeof ChatCapabilityStatusSchema>;

export const SendChatMessageRequestSchema = z.object({
  content: z.string().trim().min(5).max(4000),
  model: z.string().min(1),
  parentMessageId: z.string().min(1).optional(),
  classification: ClassificationSchema.optional(),
  webSearch: z.boolean().default(false),
  attachments: z.array(ChatAttachmentUploadSchema).max(5).default([]),
  artifactReferences: z.array(ChatArtifactReferenceSchema).max(5).default([])
});
export type SendChatMessageRequest = z.infer<typeof SendChatMessageRequestSchema>;

export const GenerateChatImageRequestSchema = z.object({
  prompt: z.string().trim().min(5).max(4000),
  classification: ClassificationSchema,
  // An explicit choice wins over the prompt's own reading; omitted, the
  // ratio comes from the prompt, else the previous image (for an edit),
  // else 1:1.
  aspectRatio: ImageAspectRatioSchema.optional()
});
export type GenerateChatImageRequest = z.infer<
  typeof GenerateChatImageRequestSchema
>;

// How an image turn is rendered, decided before the model runs — streamed
// first (the chat UI sizes its placeholder from aspectRatio) and returned
// with the result.
export const ChatImagePlanSchema = z.object({
  mode: z.enum(["NEW", "EDIT"]),
  aspectRatio: ImageAspectRatioSchema,
  // The generated image an EDIT renders from.
  referenceArtifactId: z.string().optional(),
  intentSource: z.enum(["llm", "fallback"])
});
export type ChatImagePlan = z.infer<typeof ChatImagePlanSchema>;

export const GenerateChatImageResponseSchema = z.object({
  conversation: ChatConversationSchema,
  userMessage: ChatMessageSchema,
  assistantMessage: ChatMessageSchema,
  plan: ChatImagePlanSchema.optional()
});
export type GenerateChatImageResponse = z.infer<
  typeof GenerateChatImageResponseSchema
>;

export const SynthesizeChatSpeechRequestSchema = z.object({
  voice: z.string().trim().min(1).max(80).default("default")
});
export type SynthesizeChatSpeechRequest = z.infer<
  typeof SynthesizeChatSpeechRequestSchema
>;

export const SubmitChatFeedbackRequestSchema = z.object({
  rating: z.enum(["UP", "DOWN"]),
  reason: z.string().trim().max(1000).optional()
});
export type SubmitChatFeedbackRequest = z.infer<
  typeof SubmitChatFeedbackRequestSchema
>;

export const ChatConversationListSchema = z.object({
  conversations: z.array(ChatConversationSchema)
});

export const ChatMessageExchangeSchema = z.object({
  conversation: ChatConversationSchema,
  userMessage: ChatMessageSchema,
  assistantMessage: ChatMessageSchema
});
export type ChatMessageExchange = z.infer<typeof ChatMessageExchangeSchema>;

export const ChatExportSchema = z.object({
  productName: z.literal("Federis AI"),
  exportedAt: z.string().datetime(),
  conversation: ChatConversationDetailSchema
});
export type ChatExport = z.infer<typeof ChatExportSchema>;

/**
 * GET /api/v2/mrmf/handoffs/:id/exchange — what the customer asked and what
 * the model answered, for the person handling their request (RBI MRMF
 * §59(iii)). Only that one exchange, never the rest of the conversation; a
 * message above the handler's clearance is withheld.
 */
export const HandoffExchangeSchema = z.object({
  handoffId: z.string(),
  available: z.boolean(),
  /** Why it is not shown, when `available` is false. */
  unavailableReason: z.string().nullable(),
  question: z
    .object({ content: z.string(), createdAt: z.string(), classification: ClassificationSchema })
    .nullable(),
  answer: z
    .object({
      content: z.string(),
      createdAt: z.string(),
      classification: ClassificationSchema,
      model: z.string().nullable(),
      sources: z.array(z.object({ title: z.string(), excerpt: z.string() }))
    })
    .nullable()
});
export type HandoffExchange = z.infer<typeof HandoffExchangeSchema>;
