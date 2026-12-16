// Conversation memory as structured chat turns, shared by every runtime.
//
// History used to be flattened into the request's `question` string
// ("[user] ...\n\n[assistant] ...\n\n[user] <current>"). Chat-tuned models
// then saw earlier turns as part of "the question", and a model fed raw
// text (Triton) continued the transcript itself — confirmed live: it
// invented a fake "[user] tumhara naam hai?" turn. Every runtime now gets
// real system / user / assistant turns built here, so the same history,
// language instruction and budget apply whichever engine serves the model.

import { z } from "zod/v3";

import { buildLanguageInstruction, type ResponseLanguage } from "./language.js";

export const ConversationTurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1).max(8000)
});
export type ConversationTurn = z.infer<typeof ConversationTurnSchema>;

export type ChatRoleMessage = { role: "system" | "user" | "assistant"; content: string };

// Budget for the history carried into one request. The newest turns are
// kept whole; older ones drop off first, and a long assistant answer is cut
// so one essay can't push every earlier turn out.
export const HISTORY_MAX_TURNS = 12;
export const HISTORY_MAX_CHARS = 6000;
export const HISTORY_ASSISTANT_TURN_MAX_CHARS = 1200;

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max).trimEnd()} …`;

/** Trims history to the per-request budget, newest turns first. */
export const budgetConversationHistory = (
  turns: ConversationTurn[],
  options: { maxTurns?: number; maxChars?: number } = {}
): ConversationTurn[] => {
  const maxTurns = options.maxTurns ?? HISTORY_MAX_TURNS;
  const maxChars = options.maxChars ?? HISTORY_MAX_CHARS;
  const kept: ConversationTurn[] = [];
  let used = 0;
  for (let index = turns.length - 1; index >= 0 && kept.length < maxTurns; index -= 1) {
    const turn = turns[index]!;
    const content = turn.role === "assistant" ? truncate(turn.content, HISTORY_ASSISTANT_TURN_MAX_CHARS) : turn.content;
    if (used + content.length > maxChars) break;
    used += content.length;
    kept.unshift({ role: turn.role, content });
  }
  // Chat templates (and the Anthropic/Bedrock APIs) expect history to open
  // with a user turn.
  while (kept[0]?.role === "assistant") kept.shift();
  return kept;
};

// Consecutive same-role turns (a user message whose reply was excluded as
// refused, say) are merged: strictly alternating turns are required by
// Anthropic/Bedrock and by several open-model chat templates.
const alternate = (turns: ConversationTurn[]): ConversationTurn[] => {
  const merged: ConversationTurn[] = [];
  for (const turn of turns) {
    const last = merged.at(-1);
    if (last && last.role === turn.role) {
      last.content = `${last.content}\n\n${turn.content}`;
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
};

/**
 * system + history + current user turn, with the response-language
 * instruction appended to the system prompt. `user` is the current turn as
 * the runtime should see it (question plus any evidence).
 */
export const buildConversationMessages = (input: {
  system: string;
  user: string;
  history?: ConversationTurn[] | undefined;
  responseLanguage?: ResponseLanguage | undefined;
}): ChatRoleMessage[] => {
  const languageInstruction = buildLanguageInstruction(input.responseLanguage);
  const system = languageInstruction ? `${input.system}\n${languageInstruction}` : input.system;
  const history = alternate(budgetConversationHistory(input.history ?? []));
  // The current turn is always a user turn; a history ending in a user turn
  // (its reply was excluded) is merged into it rather than sent twice.
  const turns = alternate([...history, { role: "user", content: input.user }]);
  return [{ role: "system", content: system }, ...turns];
};

/** For text-only runtimes (no chat roles): one prompt string in a neutral transcript layout. */
export const flattenConversationMessages = (messages: ChatRoleMessage[]): string => {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const turns = messages.filter((m) => m.role !== "system");
  if (turns.length === 1) return `${system}\n\n${turns[0]!.content}`;
  const transcript = turns
    .slice(0, -1)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n\n");
  return `${system}\n\nConversation so far:\n${transcript}\n\n${turns.at(-1)!.content}`;
};

/** Splits a messages list into the system prompt and the rest (Anthropic/Bedrock take system separately). */
export const splitSystemMessage = (
  messages: ChatRoleMessage[]
): { system: string; turns: Array<{ role: "user" | "assistant"; content: string }> } => ({
  system: messages.filter((m) => m.role === "system").map((m) => m.content).join("\n"),
  turns: messages.filter((m): m is { role: "user" | "assistant"; content: string } => m.role !== "system")
});

/**
 * Prompt for the translation step: a grounded answer is verified against
 * its evidence in the evidence's language first, and only the verified text
 * is translated into the user's language.
 */
export const buildTranslationPrompt = (targetLanguageDescription: string): string =>
  [
    `Translate the user's text into ${targetLanguageDescription}.`,
    "Output only the translation — no preamble, notes, or quotation marks.",
    "Translate the meaning faithfully: add nothing, remove nothing, and do not answer or comment on the text.",
    "Keep product names, technical terms, numbers, amounts, dates, URLs and citation markers like [1] exactly as they are.",
    "Preserve the formatting (paragraphs, bullet points, numbered lists, bold)."
  ].join("\n");
