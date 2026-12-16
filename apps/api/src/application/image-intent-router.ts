import {
  budgetConversationHistory,
  ImageAspectRatioSchema,
  type ConversationTurn,
  type ImageIntent,
  type RetrievalResult,
  type User
} from "@federis/contracts";
import { z } from "zod/v3";

import type { InferenceProvider } from "../domain/ports.js";
import { extractJsonObject } from "../infrastructure/database-query/llm-json.js";

// LLM intent routing for image turns: whether a prompt changes the
// conversation's previous image (rendered from it as a reference) or asks
// for a new one, and any shape it asks for — read in any language, with the
// conversation for context. Same shape as ChatIntentRouter: the output is
// validated, never trusted raw, and the rule fallback (a new image from the
// prompt as written) only runs when the LLM call fails.

const LlmImageIntentSchema = z.object({
  mode: z.enum(["NEW", "EDIT"]),
  aspect_ratio: z.union([ImageAspectRatioSchema, z.literal("unspecified")]),
  prompt: z.string().trim().min(1).max(4000),
  confidence: z.number().min(0).max(1).optional(),
  reason: z.string().max(300).optional()
});

export const IMAGE_INTENT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { type: "string", enum: ["NEW", "EDIT"] },
    aspect_ratio: { type: "string", enum: [...ImageAspectRatioSchema.options, "unspecified"] },
    prompt: { type: "string" },
    confidence: { type: "number" },
    reason: { type: "string" }
  },
  required: ["mode", "aspect_ratio", "prompt", "confidence", "reason"]
};

const CLASSIFIER_HISTORY_TURNS = 8;
const CLASSIFIER_HISTORY_CHARS = 3000;

export const buildImageIntentPrompt = (currentTurn: string, history: ConversationTurn[], hasPreviousImage: boolean): string => {
  const context = budgetConversationHistory(history, {
    maxTurns: CLASSIFIER_HISTORY_TURNS,
    maxChars: CLASSIFIER_HISTORY_CHARS
  });
  return [
    "You prepare requests for an image-generation model. Read the LATEST user message; use the conversation only to understand what it refers to.",
    "",
    hasPreviousImage
      ? "The conversation already has a generated image (the most recent one is the last Assistant image turn)."
      : "The conversation has no generated image yet.",
    "",
    "Decide:",
    "- mode: \"EDIT\" when the latest message asks to change, adjust, fix, restyle, extend, reframe or resize the previous image (\"make the cloak red\", \"now at night\", \"make it 16:9\", \"isko landscape bana do\"); \"NEW\" when it asks for a different picture. Only choose EDIT when the conversation has a generated image.",
    "- aspect_ratio: the shape the message asks for — \"1:1\" (square), \"16:9\" (widescreen, landscape, banner, desktop wallpaper), \"9:16\" (vertical, portrait orientation, phone wallpaper, story), \"4:3\" or \"3:4\" — or \"unspecified\" when it asks for none.",
    "- prompt: in English, what the image model should render. For EDIT: the change to make to the previous image, as a short instruction (\"Change the cloak to red; keep everything else the same.\"); for a shape-only change: \"Keep the same scene and subject, recomposed to fit the new frame.\". For NEW: a self-contained description of the picture, folding in anything the message refers back to. Never add details the user did not ask for.",
    "",
    context.length > 0
      ? `Conversation (oldest first):\n${context.map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content}`).join("\n")}`
      : "Conversation: (none)",
    "",
    "Latest user message:",
    "<<<",
    currentTurn,
    ">>>",
    "",
    "Respond with ONLY one JSON object and nothing else. Its keys:",
    '"mode" ("NEW" or "EDIT"), "aspect_ratio" (exactly one of: "1:1", "16:9", "9:16", "4:3", "3:4", "unspecified"), "prompt" (text), "confidence" (number from 0 to 1), "reason" (a few words).'
  ].join("\n");
};

/** Used only when the LLM classifier is unavailable: a new image, from the prompt as written. */
export const fallbackImageIntent = (currentTurn: string, reason: string): ImageIntent => ({
  mode: "NEW",
  prompt: currentTurn.slice(0, 4000),
  confidence: 0.3,
  source: "fallback",
  reasons: [reason]
});

export type ImageIntentRouterInput = {
  currentTurn: string;
  history: ConversationTurn[];
  hasPreviousImage: boolean;
  user: User;
  /** Model the classification call runs on. */
  model: string;
  targetRegion?: string;
};

export class ImageIntentRouter {
  constructor(
    private readonly inferenceProvider: InferenceProvider,
    private readonly timeoutMs = 10_000
  ) {}

  async classify(input: ImageIntentRouterInput): Promise<ImageIntent> {
    const retrieval: RetrievalResult = {
      query: input.currentTurn,
      documents: [],
      citations: [],
      reasoning: ["Synthetic context for image intent classification."],
      searchedRegions: [],
      excludedDocumentIds: [],
      evidenceScore: 1
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(
          this.inferenceProvider.generate({
            question: buildImageIntentPrompt(input.currentTurn, input.history, input.hasPreviousImage),
            requestedModel: input.model,
            retrieval,
            user: input.user,
            task: "instruction",
            responseSchema: IMAGE_INTENT_RESPONSE_SCHEMA,
            ...(input.targetRegion ? { targetRegion: input.targetRegion } : {})
          })
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`image intent classification timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
        })
      ]);
      if (result.degraded) {
        return fallbackImageIntent(input.currentTurn, `Intent model unavailable; served by degraded fallback ${result.provider}.`);
      }
      const parsed = LlmImageIntentSchema.safeParse(extractJsonObject(result.answer));
      if (!parsed.success) {
        return fallbackImageIntent(input.currentTurn, "LLM image intent output did not match the expected shape.");
      }
      const llm = parsed.data;
      return {
        // An edit needs an image to edit, whatever the model said.
        mode: llm.mode === "EDIT" && input.hasPreviousImage ? "EDIT" : "NEW",
        ...(llm.aspect_ratio !== "unspecified" ? { aspectRatio: llm.aspect_ratio } : {}),
        prompt: llm.prompt,
        confidence: llm.confidence ?? 0.7,
        source: "llm",
        classifierModel: input.model,
        reasons: llm.reason ? [llm.reason] : []
      };
    } catch (error) {
      return fallbackImageIntent(
        input.currentTurn,
        `LLM image intent classification unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
