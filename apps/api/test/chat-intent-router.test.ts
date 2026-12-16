import { describe, expect, it } from "vitest";
import type { InferenceResult, User } from "@federis/contracts";

import { adjustChatCompletionBodyForUnsupportedParamError } from "@federis/contracts";

import { buildIntentPrompt, ChatIntentRouter, fallbackChatIntent, INTENT_RESPONSE_SCHEMA } from "../src/application/chat-intent-router.js";
import type { InferenceCallInput, InferenceProvider } from "../src/domain/ports.js";

const user = {
  id: "u1",
  displayName: "Test User",
  role: "ANALYST",
  region: "IN",
  assignedRegions: ["IN"],
  department: "Ops",
  clearance: "SECRET",
  allowedModels: ["m1"]
} as unknown as User;

const result = (answer: string, overrides: Partial<InferenceResult> = {}): InferenceResult =>
  ({
    provider: "test",
    model: "m1",
    answer,
    confidence: 1,
    citations: [],
    notes: [],
    latencyMs: 1,
    degraded: false,
    ...overrides
  }) as InferenceResult;

const providerAnswering = (answer: string | (() => Promise<InferenceResult>), calls: InferenceCallInput[] = []): InferenceProvider => ({
  generate: async (input) => {
    calls.push(input);
    return typeof answer === "string" ? result(answer) : answer();
  }
});

const classify = (router: ChatIntentRouter, currentTurn: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) =>
  router.classify({ currentTurn: `[user] ${currentTurn}`, history, user, model: "m1" });

describe("ChatIntentRouter", () => {
  it("uses the LLM's routing, follow-up rewrite and reason, and sends an instruction task to the chosen model", async () => {
    const calls: InferenceCallInput[] = [];
    const router = new ChatIntentRouter(
      providerAnswering(
        '```json\n{"route":"INTERNAL_KNOWLEDGE","requires_grounding":true,"is_follow_up":true,"standalone_query":"KYC refresh period for medium-risk customers","language":"en","romanized":false,"confidence":0.92,"reason":"follow-up about KYC policy"}\n```',
        calls
      )
    );

    const intent = await classify(router, "and for medium-risk?", [
      { role: "user", content: "What is the KYC refresh period for high-risk customers?" },
      { role: "assistant", content: "Every 2 years." }
    ]);

    expect(intent).toMatchObject({
      route: "INTERNAL_KNOWLEDGE",
      requiresGrounding: true,
      isFollowUp: true,
      standaloneQuery: "KYC refresh period for medium-risk customers",
      source: "llm",
      classifierModel: "m1",
      confidence: 0.92
    });
    expect(calls[0]).toMatchObject({ task: "instruction", requestedModel: "m1", responseSchema: INTENT_RESPONSE_SCHEMA });
    expect(calls[0]!.question).toContain("User: What is the KYC refresh period for high-risk customers?");
    expect(calls[0]!.question).toContain("<<<\nand for medium-risk?\n>>>");
  });

  it("says whether a turn is about an attachment, knowing the conversation's files beyond its history window", async () => {
    const calls: InferenceCallInput[] = [];
    const router = new ChatIntentRouter(
      providerAnswering(
        '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false,"is_follow_up":true,"about_attachment":true,"standalone_query":"Extract the text in screenshot.png"}',
        calls
      )
    );
    const history = [{ role: "user" as const, content: "hello" }, { role: "assistant" as const, content: "Hi!" }];
    const intent = await router.classify({
      currentTurn: "[user] extract the text in that image",
      history,
      attachments: ["screenshot.png (image)"],
      user,
      model: "m1"
    });
    expect(intent.aboutAttachment).toBe(true);
    expect(calls[0]!.question).toContain("Files attached in this conversation (oldest first): screenshot.png (image)");
    expect(INTENT_RESPONSE_SCHEMA.required).toContain("about_attachment");

    // No files in the conversation: nothing to be about.
    expect((await classify(router, "extract the text in that image", history)).aboutAttachment).toBe(false);
  });

  it("routes a turn answered from an attachment to ATTACHMENT — not grounded in documents — and needs an attachment to do so", async () => {
    const router = new ChatIntentRouter(
      providerAnswering('{"route":"ATTACHMENT","requires_grounding":true,"is_follow_up":false,"about_attachment":false,"standalone_query":"Do what the attached image asks"}')
    );
    const withFile = await router.classify({ currentTurn: "[user] do what it says in the image", history: [], attachments: ["note.png (image)"], user, model: "m1" });
    expect(withFile).toMatchObject({ route: "ATTACHMENT", requiresGrounding: false, aboutAttachment: true });
    const withoutFile = await classify(router, "do what it says in the image");
    expect(withoutFile.route).toBe("GENERAL_KNOWLEDGE");
    expect(buildIntentPrompt("[user] x", [])).toContain("- ATTACHMENT:");
  });

  it("enforces grounding policy regardless of what the model claims", async () => {
    const internal = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"INTERNAL_KNOWLEDGE","requires_grounding":false,"is_follow_up":false,"standalone_query":"loan status"}')),
      "mera loan status kya hai?"
    );
    expect(internal.requiresGrounding).toBe(true);
    const smallTalk = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"CONVERSATIONAL","requires_grounding":true,"is_follow_up":false,"standalone_query":"hello"}')),
      "hello"
    );
    expect(smallTalk.requiresGrounding).toBe(false);
  });

  it("takes romanized-language readings from the model but never overrides a non-Latin script", async () => {
    const hinglish = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"CONVERSATIONAL","requires_grounding":false,"is_follow_up":false,"standalone_query":"how are you","language":"hi","romanized":true}')),
      "sab badhiya?"
    );
    expect(hinglish.language).toMatchObject({ code: "hi", romanized: true, script: "Latin" });

    const tamil = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"CONVERSATIONAL","requires_grounding":false,"is_follow_up":false,"standalone_query":"what is your name","language":"en"}')),
      "உங்கள் பெயர் என்ன?"
    );
    expect(tamil.language?.code).toBe("ta");
  });

  it("keeps the detector's Hinglish reading when the model says English", async () => {
    const intent = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"CONVERSATIONAL","requires_grounding":false,"is_follow_up":false,"standalone_query":"how are you","language":"en","romanized":true}')),
      "kaise ho tum?"
    );
    expect(intent.language).toMatchObject({ code: "hi", romanized: true });
  });

  it("ignores an unknown language code from the model", async () => {
    const intent = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"GENERAL_KNOWLEDGE","requires_grounding":false,"is_follow_up":false,"standalone_query":"what is kubernetes","language":"xx","romanized":true}')),
      "What is Kubernetes and why do teams use it?"
    );
    expect(intent.language?.code).toBe("en");
  });

  it("does not flag a follow-up when there is no conversation to follow", async () => {
    const intent = await classify(
      new ChatIntentRouter(providerAnswering('{"route":"GENERAL_KNOWLEDGE","requires_grounding":false,"is_follow_up":true,"standalone_query":"explain more"}')),
      "explain more"
    );
    expect(intent.isFollowUp).toBe(false);
  });

  it.each([
    ["non-JSON output", providerAnswering("Sure! This is a general question.")],
    ["JSON of the wrong shape", providerAnswering('{"route":"SOMETHING_ELSE"}')],
    ["a failing model call", providerAnswering(async () => { throw new Error("upstream 503"); })],
    ["the governed degraded fallback", providerAnswering(async () => result("{}", { degraded: true, provider: "mock-secure-degraded-fallback" }))]
  ])("falls back to deterministic rules on %s", async (_label, provider) => {
    const intent = await classify(new ChatIntentRouter(provider), "hello");
    expect(intent).toMatchObject({ source: "fallback", route: "CONVERSATIONAL" });
    expect(intent.reasons[0]).toBeTruthy();
  });

  it("falls back when the model does not answer within the timeout", async () => {
    const slow = providerAnswering(() => new Promise<InferenceResult>((resolve) => setTimeout(() => resolve(result("{}")), 500)));
    const intent = await router(slow, 20).classify({ currentTurn: "[user] What is the RBI repo rate today?", history: [], user, model: "m1" });
    expect(intent).toMatchObject({ source: "fallback", route: "INTERNAL_KNOWLEDGE", requiresGrounding: true });
    expect(intent.reasons[0]).toContain("timed out");
  });
});

const router = (provider: InferenceProvider, timeoutMs: number) => new ChatIntentRouter(provider, timeoutMs);

describe("buildIntentPrompt", () => {
  it("bounds the conversation it sends and trims long assistant answers", () => {
    const prompt = buildIntentPrompt("next", [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a".repeat(5000) },
      { role: "user", content: "q2" }
    ]);
    expect(prompt.length).toBeLessThan(6000);
    expect(prompt).toContain("User: q2");
  });
});

describe("intent output constraints", () => {
  it("the prompt describes fields instead of a copyable template", () => {
    // Live, a 1B model returned "route":"CONVERSATIONAL|GENERAL_KNOWLEDGE|..."
    // — the template's own placeholder — on every turn.
    const prompt = buildIntentPrompt("kaise ho tum?", []);
    expect(prompt).not.toContain("CONVERSATIONAL|GENERAL_KNOWLEDGE");
    expect(prompt).not.toContain('"standalone_query":"..."');
  });

  it("the schema is strict-mode compatible: every property required, no extras", () => {
    const schema = INTENT_RESPONSE_SCHEMA as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  });

  it("a provider without structured output is retried without response_format", () => {
    const body = { model: "m", messages: [], response_format: { type: "json_schema" } };
    expect(
      adjustChatCompletionBodyForUnsupportedParamError(body, { error: { param: "response_format", code: "unsupported_parameter" } })
    ).toEqual({ model: "m", messages: [] });
  });
});

describe("fallbackChatIntent (LLM unavailable)", () => {
  it.each(["kaise ho tum?", "namaste", "aaur batao kya chal rha hai?", "shukriya", "नमस्ते", "आप कैसे हैं?"])(
    "treats %s as small talk",
    (text) => {
      expect(fallbackChatIntent(`[user] ${text}`, [], "test").route).toBe("CONVERSATIONAL");
    }
  );

  it("still routes a real question as a question", () => {
    expect(fallbackChatIntent("[user] namaste, mera loan status kya hai?", [], "test").route).not.toBe("CONVERSATIONAL");
  });
});
