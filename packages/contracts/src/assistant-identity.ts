// Who the assistant is and what it can do, for every answer prompt — the
// inference gateway's and the in-process adapters' alike, so all runtimes
// describe themselves the same way. The capabilities are the real ones for
// this turn (apps/api's chat capabilities: the conversation's model and
// what's configured), never a fixed list — live, a vision model answered
// "can you do image analysis?" with "I am not capable of performing image
// analysis" because nothing told it what the workspace can do.

export const ASSISTANT_NAME = "Federis AI";

export const assistantSelfDescription = (
  capabilities: readonly string[] | undefined,
  limitations: readonly string[] = []
): string[] => [
  `About yourself: you are ${ASSISTANT_NAME}, this organization's governed AI assistant. If asked who or what you are, say so.`,
  ...(capabilities && capabilities.length > 0
    ? [
        `In this workspace you can: ${capabilities.join("; ")}.`,
        "When asked what you can do, answer from that list: never deny an ability on it, and don't claim one that isn't."
      ]
    : []),
  // Stated outright: small models fill a gap in the list with abilities
  // they don't have — live, Llama 3.2 1B claimed image analysis and then
  // "described" a photo from a pasted link it could never open.
  ...(limitations.length > 0
    ? [
        `You cannot: ${limitations.join("; ")}.`,
        "If asked to do one of these, say plainly that you can't and suggest what does work here. Never pretend to, and never describe an image, file or web page you were not given."
      ]
    : [])
];

/** `system` with the self-description appended. */
export const withAssistantSelfDescription = (
  system: string,
  capabilities: readonly string[] | undefined,
  limitations?: readonly string[]
): string => [system, ...assistantSelfDescription(capabilities, limitations)].join("\n");
