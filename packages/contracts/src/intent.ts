// How a chat turn should be answered, decided by an LLM (apps/api's
// ChatIntentRouter) and carried with the request so every downstream
// decision — web search, retrieval query, prompt mode, grounding checks —
// uses the same classification instead of re-guessing from keywords.

import { z } from "zod/v3";

import { ResponseLanguageSchema } from "./language.js";

export const ChatRouteSchema = z.enum([
  // Small talk: greetings, thanks, how-are-you — no facts to ground.
  "CONVERSATIONAL",
  // Answerable from the model's own general knowledge (concepts, how-to,
  // coding, drafting, history...).
  "GENERAL_KNOWLEDGE",
  // Needs live public information (weather, news, prices, scores, "today").
  "WEB_SEARCH",
  // About the organization's own documents, policies, customers, accounts
  // or regulated figures — must be answered from governed internal evidence.
  "INTERNAL_KNOWLEDGE",
  // Answered from a file or image the user attached: describe, read or
  // transcribe it, summarise or analyse it, or carry out what it asks. No
  // knowledge-base or web search — the attachment is the material.
  "ATTACHMENT"
]);
export type ChatRoute = z.infer<typeof ChatRouteSchema>;

export const ChatIntentSchema = z.object({
  route: ChatRouteSchema,
  // True when the answer must come only from retrieved evidence (never from
  // the model's parametric memory): internal, regulated, account-specific,
  // legal/medical-advice or time-sensitive questions.
  requiresGrounding: z.boolean(),
  isFollowUp: z.boolean(),
  // True when the turn asks about a file or image attached in the
  // conversation, however far back ("extract the text in that image"):
  // the chat re-reads that attachment for this question.
  aboutAttachment: z.boolean().optional(),
  // The current turn rewritten to stand on its own ("and for medium-risk?"
  // -> "KYC refresh period for medium-risk customers"); used for retrieval
  // and web search. Equals the current turn when it already stands alone.
  standaloneQuery: z.string().min(1).max(1000),
  language: ResponseLanguageSchema.optional(),
  confidence: z.number().min(0).max(1),
  // "llm" when the model classified it; "fallback" when the LLM call failed
  // and deterministic rules were used instead.
  source: z.enum(["llm", "fallback"]),
  classifierModel: z.string().optional(),
  reasons: z.array(z.string()).max(8)
});
export type ChatIntent = z.infer<typeof ChatIntentSchema>;

// Image turns: whether a prompt changes the conversation's previous image
// (EDIT: the model renders from that image as a reference) or asks for a
// new one, and any aspect ratio the prompt asks for — read by an LLM in any
// language (apps/api's ImageIntentRouter), with rules only as a fallback.
export const ImageAspectRatioSchema = z.enum(["1:1", "16:9", "9:16", "4:3", "3:4"]);
export type ImageAspectRatio = z.infer<typeof ImageAspectRatioSchema>;

export const ImageIntentSchema = z.object({
  mode: z.enum(["NEW", "EDIT"]),
  // Only when the prompt asks for one; otherwise an edit keeps the previous
  // image's shape and a new image uses the requested/default ratio.
  aspectRatio: ImageAspectRatioSchema.optional(),
  // What the image model renders, in English: for EDIT the change to make
  // to the reference image, for NEW a self-contained description (a
  // follow-up's context from earlier turns folded in).
  prompt: z.string().min(1).max(4000),
  confidence: z.number().min(0).max(1),
  source: z.enum(["llm", "fallback"]),
  classifierModel: z.string().optional(),
  reasons: z.array(z.string()).max(8)
});
export type ImageIntent = z.infer<typeof ImageIntentSchema>;
