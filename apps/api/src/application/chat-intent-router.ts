import {
  budgetConversationHistory,
  ChatRouteSchema,
  detectResponseLanguage,
  extractLatestUserTurn,
  isConversationalMessage,
  requiresGroundedEvidence,
  responseLanguageFromCode,
  type ChatIntent,
  type ConversationTurn,
  type ResponseLanguage,
  type RetrievalResult,
  type User
} from "@federis/contracts";
import { z } from "zod/v3";

import type { InferenceProvider } from "../domain/ports.js";
import { extractJsonObject } from "../infrastructure/database-query/llm-json.js";

// LLM intent routing for chat turns: whether a message is small talk, a
// general-knowledge question, something that needs live web data, or a
// question about the organization's own documents/data — plus the
// follow-up rewrite and the user's language. Keyword lists can only match
// the phrasings (and languages) someone enumerated; the model reads the
// actual intent, in any language, with the conversation for context.
//
// The same shape as QueryRouter (database-query/query-router.ts): the
// model's output is validated, never trusted raw, and deterministic
// classifiers are only a fallback for when the LLM call fails, times out
// or returns something unusable — they are not the classifier.

const LlmIntentSchema = z.object({
  route: ChatRouteSchema,
  requires_grounding: z.boolean(),
  is_follow_up: z.boolean(),
  about_attachment: z.boolean().optional(),
  standalone_query: z.string().trim().min(1).max(1000),
  language: z.string().trim().min(2).max(10).optional(),
  romanized: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
  reason: z.string().max(300).optional()
});

// Constrains the model's output where the runtime supports it (vLLM
// structured outputs, OpenAI-style json_schema). Strict-mode compatible:
// every property required, no extras. Without it a 1B model copied the
// prompt's template literally ("route":"CONVERSATIONAL|GENERAL_KNOWLEDGE|...")
// on every turn, so routing always fell back to rules.
export const INTENT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    route: { type: "string", enum: ChatRouteSchema.options },
    requires_grounding: { type: "boolean" },
    is_follow_up: { type: "boolean" },
    about_attachment: { type: "boolean" },
    standalone_query: { type: "string" },
    language: { type: "string" },
    romanized: { type: "boolean" },
    confidence: { type: "number" },
    reason: { type: "string" }
  },
  required: [
    "route",
    "requires_grounding",
    "is_follow_up",
    "about_attachment",
    "standalone_query",
    "language",
    "romanized",
    "confidence",
    "reason"
  ]
};

// Budget for the context the classifier sees — enough to resolve a
// follow-up, small enough to keep the extra call fast.
const CLASSIFIER_HISTORY_TURNS = 6;
const CLASSIFIER_HISTORY_CHARS = 2500;

export const buildIntentPrompt = (currentTurn: string, history: ConversationTurn[], attachments: string[] = []): string => {
  const context = budgetConversationHistory(history, {
    maxTurns: CLASSIFIER_HISTORY_TURNS,
    maxChars: CLASSIFIER_HISTORY_CHARS
  });
  return [
    "You route messages for an enterprise banking assistant. Classify the LATEST user message; use the conversation only to understand what a follow-up refers to.",
    "",
    "Routes:",
    "- CONVERSATIONAL: greetings, thanks, goodbyes, small talk, \"how are you\", and questions about you, the assistant (\"who are you?\", \"can you read images?\", \"what can you do?\") — in any language.",
    "- GENERAL_KNOWLEDGE: answerable from general world or technical knowledge: concepts, definitions, how-to, coding, writing or drafting, maths, science, history.",
    "- WEB_SEARCH: needs live or recent public information: weather, news, today's prices or market rates, sports scores, current events, anything \"latest\" or \"today\".",
    "- INTERNAL_KNOWLEDGE: about this organization's own documents, policies, procedures, forms, customers, accounts, loans or transactions, or regulated figures and rules (RBI rates, KYC/AML, compliance).",
    "- ATTACHMENT: answered from a file or image the user attached, by itself: describe it, read or transcribe its text, summarise or analyse it, answer questions about what it shows, or carry out a task written in it. Use INTERNAL_KNOWLEDGE (with about_attachment true) only when the answer also needs this organization's own documents or rules, e.g. checking the attachment against a policy.",
    "",
    "Also decide:",
    "- requires_grounding: true when the answer must come only from verified documents or data (internal information, regulated or financial figures, legal or medical advice, anything time-sensitive); false for small talk and general knowledge.",
    "- is_follow_up: true when the latest message depends on earlier turns (\"and for medium-risk?\", \"explain more\", \"uska matlab kya hai?\").",
    "- about_attachment: true when the latest message asks about a file or image attached in this conversation, however long ago (\"what does that screenshot say?\", \"extract the text in that image\", \"summarize the PDF\"); false otherwise.",
    "  A question about an attached file is answered from that file: route ATTACHMENT unless it also needs the organization's documents (INTERNAL_KNOWLEDGE) or live public information (WEB_SEARCH).",
    "- standalone_query: the latest message rewritten in English as a short, self-contained search query, resolving pronouns and follow-ups from the conversation. Never add facts that are not in the conversation.",
    "- language: ISO 639-1 code of the language the latest message is written in (\"en\", \"hi\", \"ta\", ...); romanized: true when it is written in Latin letters instead of that language's usual script (e.g. Hinglish \"kaise ho tum\").",
    "",
    context.length > 0
      ? `Conversation (oldest first):\n${context.map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content}`).join("\n")}`
      : "Conversation: (none)",
    ...(attachments.length > 0 ? ["", `Files attached in this conversation (oldest first): ${attachments.join("; ")}`] : []),
    "",
    "Latest user message:",
    "<<<",
    currentTurn,
    ">>>",
    "",
    // Field descriptions, not a fill-in template: small models copy a
    // template's placeholder text instead of filling it in.
    "Respond with ONLY one JSON object and nothing else. Its keys:",
    '"route" (exactly one of: "CONVERSATIONAL", "GENERAL_KNOWLEDGE", "WEB_SEARCH", "INTERNAL_KNOWLEDGE", "ATTACHMENT"), "requires_grounding" (true or false), "is_follow_up" (true or false), "about_attachment" (true or false), "standalone_query" (text), "language" (ISO 639-1 code), "romanized" (true or false), "confidence" (number from 0 to 1), "reason" (a few words).'
  ].join("\n");
};

// Script and explicit "answer in X" requests are facts about the text, not
// guesses — they outrank the model. Otherwise (Latin-script text: English,
// Hinglish, other romanized languages) the model's reading wins.
const resolveLanguage = (
  detected: ResponseLanguage,
  llmCode: string | undefined,
  llmRomanized: boolean | undefined
): ResponseLanguage => {
  // The Hinglish word match is evidence too: live, the 1B intent model
  // labelled "kaise ho tum?" as "en", which would have answered Hinglish
  // in English. The model's reading only fills in when the detector found
  // nothing beyond plain Latin text.
  const factual =
    detected.source === "explicit_request" ||
    detected.source === "romanized_lexicon" ||
    (detected.source === "conversation" && detected.confidence >= 0.8) ||
    (detected.source === "script" && detected.script !== "Latin");
  if (factual || !llmCode) return detected;
  return responseLanguageFromCode(llmCode, llmRomanized ?? false, "romanized_lexicon", 0.85) ?? detected;
};

// Policy, not classification: whatever the model says, internal and live
// questions are grounded and small talk is not.
// An ATTACHMENT turn is grounded in the attachment itself (counted as
// evidence by the grounding checks), not in retrieved documents.
const enforceGroundingPolicy = (route: ChatIntent["route"], requiresGrounding: boolean): boolean =>
  route === "INTERNAL_KNOWLEDGE" || route === "WEB_SEARCH" ? true : route === "CONVERSATIONAL" || route === "ATTACHMENT" ? false : requiresGrounding;

// Small talk in the languages this platform's users write in. Only used
// when the LLM classifier is unavailable — the LLM is the classifier —
// but that fallback still runs for weak or unreachable intent models, and
// without these a Hinglish greeting was routed as a general question.
const MULTILINGUAL_SMALL_TALK = [
  /^(namaste|namaskar|pranam|salaam|sat\s*sri\s*akal|vanakkam|namaskaram)(\s*ji)?[\s!.]*$/iu,
  /^((aap|tum)\s*)?(kaise|kaisi)\s*(ho|hain|hai|hoo)(\s*(aap|tum|ji|bhai|yaar))?[\s?!.]*$/iu,
  /^(aur\s*|aaur\s*)?(batao|bataiye|sunao)?\s*(kya\s*(haal|chal\s*r[a]?ha)\s*(hai|chaal)?|sab\s*(theek|thik|badhiya)\s*(hai)?|kaisa\s*chal\s*r[a]?ha\s*hai)[\s?!.]*$/iu,
  /^(dhanyavaad|dhanyavad|dhanyawad|shukriya|bahut\s*shukriya)(\s*ji)?[\s!.]*$/iu,
  /^(theek\s*hai|thik\s*hai|accha|acha|achha|haan\s*ji|ok\s*ji|alvida|phir\s*milenge)[\s!.]*$/iu,
  /^(नमस्ते|नमस्कार|प्रणाम)(\s*जी)?[\s!।.]*$/u,
  /^((आप|तुम)\s*)?कैसे\s*(हो|हैं|है)(\s*(आप|तुम))?[\s?!।.]*$/u,
  /^(क्या\s*हाल\s*(है|चाल)?|सब\s*ठीक\s*(है)?)[\s?!।.]*$/u,
  /^(धन्यवाद|शुक्रिया|ठीक\s*है|अच्छा|अलविदा)[\s!।.]*$/u
];

const isSmallTalk = (text: string): boolean =>
  isConversationalMessage(text) || MULTILINGUAL_SMALL_TALK.some((re) => re.test(text.trim()));

/** Used only when the LLM classifier is unavailable. */
export const fallbackChatIntent = (
  currentTurn: string,
  history: ConversationTurn[],
  reason: string
): ChatIntent => {
  const text = extractLatestUserTurn(currentTurn);
  const conversational = isSmallTalk(text);
  const grounded = !conversational && requiresGroundedEvidence(text);
  return {
    route: conversational ? "CONVERSATIONAL" : grounded ? "INTERNAL_KNOWLEDGE" : "GENERAL_KNOWLEDGE",
    requiresGrounding: grounded,
    isFollowUp: false,
    standaloneQuery: text.slice(0, 1000) || currentTurn.slice(0, 1000),
    language: detectResponseLanguage(
      text,
      history.filter((turn) => turn.role === "user").map((turn) => turn.content)
    ),
    confidence: 0.3,
    source: "fallback",
    reasons: [reason]
  };
};

export type ChatIntentRouterInput = {
  currentTurn: string;
  history: ConversationTurn[];
  /** Files attached in the conversation, oldest first (names). */
  attachments?: string[];
  user: User;
  /** Model the classification call runs on. */
  model: string;
  targetRegion?: string;
};

export class ChatIntentRouter {
  constructor(
    private readonly inferenceProvider: InferenceProvider,
    private readonly timeoutMs = 8000
  ) {}

  async classify(input: ChatIntentRouterInput): Promise<ChatIntent> {
    const currentTurn = extractLatestUserTurn(input.currentTurn);
    const detected = detectResponseLanguage(
      currentTurn,
      input.history.filter((turn) => turn.role === "user").map((turn) => turn.content)
    );
    const retrieval: RetrievalResult = {
      query: currentTurn,
      documents: [],
      citations: [],
      reasoning: ["Synthetic context for internal chat intent classification."],
      searchedRegions: [],
      excludedDocumentIds: [],
      evidenceScore: 1
    };

    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(
          this.inferenceProvider.generate({
            question: buildIntentPrompt(currentTurn, input.history, input.attachments),
            requestedModel: input.model,
            retrieval,
            user: input.user,
            task: "instruction",
            responseSchema: INTENT_RESPONSE_SCHEMA,
            ...(input.targetRegion ? { targetRegion: input.targetRegion } : {})
          })
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`intent classification timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
        })
      ]);
      if (result.degraded) {
        return fallbackChatIntent(input.currentTurn, input.history, `Intent model unavailable; served by degraded fallback ${result.provider}.`);
      }
      const parsed = LlmIntentSchema.safeParse(extractJsonObject(result.answer));
      if (!parsed.success) {
        return fallbackChatIntent(input.currentTurn, input.history, "LLM intent output did not match the expected shape.");
      }
      const llm = parsed.data;
      // Nothing attached in this conversation: there's no file to answer from.
      if (llm.route === "ATTACHMENT" && (input.attachments?.length ?? 0) === 0) llm.route = "GENERAL_KNOWLEDGE";
      return {
        route: llm.route,
        requiresGrounding: enforceGroundingPolicy(llm.route, llm.requires_grounding),
        isFollowUp: llm.is_follow_up && input.history.length > 0,
        aboutAttachment: (llm.about_attachment === true || llm.route === "ATTACHMENT") && (input.attachments?.length ?? 0) > 0,
        standaloneQuery: llm.standalone_query,
        language: resolveLanguage(detected, llm.language, llm.romanized),
        confidence: llm.confidence ?? 0.7,
        source: "llm",
        classifierModel: input.model,
        reasons: llm.reason ? [llm.reason] : []
      };
    } catch (error) {
      return fallbackChatIntent(
        input.currentTurn,
        input.history,
        `LLM intent classification unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
