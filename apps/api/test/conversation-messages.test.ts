import { describe, expect, it } from "vitest";
import {
  budgetConversationHistory,
  buildConversationMessages,
  detectResponseLanguage,
  flattenConversationMessages,
  HISTORY_ASSISTANT_TURN_MAX_CHARS,
  splitSystemMessage
} from "@federis/contracts";

describe("buildConversationMessages", () => {
  it("returns system, alternating history and the current user turn", () => {
    const messages = buildConversationMessages({
      system: "You are Federis AI.",
      user: "Question: and for medium-risk?",
      history: [
        { role: "user", content: "KYC refresh for high-risk?" },
        { role: "assistant", content: "Every 2 years." }
      ]
    });
    expect(messages).toEqual([
      { role: "system", content: "You are Federis AI." },
      { role: "user", content: "KYC refresh for high-risk?" },
      { role: "assistant", content: "Every 2 years." },
      { role: "user", content: "Question: and for medium-risk?" }
    ]);
  });

  it("appends the language instruction to the system prompt only for non-English", () => {
    const hindi = buildConversationMessages({
      system: "You are Federis AI.",
      user: "KYC क्या है?",
      responseLanguage: detectResponseLanguage("KYC क्या है?")
    });
    expect(hindi[0]!.content).toMatch(/^You are Federis AI\.\nReply in Hindi/u);
    const english = buildConversationMessages({
      system: "You are Federis AI.",
      user: "What is KYC?",
      responseLanguage: detectResponseLanguage("What is KYC?")
    });
    expect(english[0]!.content).toBe("You are Federis AI.");
  });

  it("merges consecutive same-role turns and never opens history with an assistant turn", () => {
    const messages = buildConversationMessages({
      system: "s",
      user: "current",
      history: [
        { role: "assistant", content: "orphan reply" },
        { role: "user", content: "first" },
        { role: "user", content: "second (its reply was excluded)" }
      ]
    });
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[1]!.content).toBe("first\n\nsecond (its reply was excluded)\n\ncurrent");
  });
});

describe("budgetConversationHistory", () => {
  it("keeps the newest turns within the character budget and trims long assistant answers", () => {
    const long = "x".repeat(5000);
    const turns = budgetConversationHistory(
      [
        { role: "user", content: "oldest" },
        { role: "assistant", content: "old answer" },
        { role: "user", content: "newer" },
        { role: "assistant", content: long }
      ],
      { maxChars: 1215 }
    );
    expect(turns.map((t) => t.content.slice(0, 5))).toEqual(["newer", "xxxxx"]);
    expect(turns[1]!.content.length).toBeLessThanOrEqual(HISTORY_ASSISTANT_TURN_MAX_CHARS + 2);
  });
});

describe("flattenConversationMessages / splitSystemMessage", () => {
  const messages = buildConversationMessages({
    system: "sys",
    user: "now",
    history: [
      { role: "user", content: "before" },
      { role: "assistant", content: "reply" }
    ]
  });

  it("renders a neutral transcript for text-only runtimes", () => {
    expect(flattenConversationMessages(messages)).toBe(
      "sys\n\nConversation so far:\nUser: before\n\nAssistant: reply\n\nnow"
    );
  });

  it("is exactly `system\\n\\nuser` when there is no history", () => {
    expect(flattenConversationMessages(buildConversationMessages({ system: "sys", user: "now" }))).toBe("sys\n\nnow");
  });

  it("separates the system prompt for APIs that take it on its own", () => {
    expect(splitSystemMessage(messages)).toEqual({
      system: "sys",
      turns: [
        { role: "user", content: "before" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "now" }
      ]
    });
  });
});
