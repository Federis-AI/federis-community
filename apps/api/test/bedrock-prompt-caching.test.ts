import type { User } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import { BedrockConverseInferenceAdapter } from "../src/infrastructure/inference-provider.js";

// Same fixture shape as inference-provider.test.ts, trimmed to what these
// tests actually need.
const buildRetrieval = (documents: Array<{ title: string; body: string }> = []) => ({
  query: "test question",
  documents: documents.map((doc, index) => ({
    id: `doc_${index}`,
    title: doc.title,
    body: doc.body,
    region: "IN" as const,
    classification: "PUBLIC" as const,
    department: "General",
    sourceType: "INTELLIGENCE_NOTE" as const,
    createdAt: "2026-04-18T06:30:00.000Z",
    tags: [],
    reliabilityScore: 0.9
  })),
  citations: [],
  reasoning: [],
  searchedRegions: ["IN" as const],
  excludedDocumentIds: [],
  evidenceScore: 0.5
});

const buildUser = (): User => ({
  id: "user_1",
  displayName: "Test User",
  role: "POLICY_ADMIN" as const,
  region: "GLOBAL" as const,
  assignedRegions: ["IN"],
  department: "General",
  clearance: "PUBLIC" as const,
  allowedModels: ["federis-secure-mini"]
});

const buildFetcherMock = (responseBody: unknown) =>
  vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => responseBody
  }) as unknown as typeof fetch;

// Minimal shape of the Bedrock Converse request body these tests inspect —
// just enough to assert on cachePoint placement without needing the full
// Bedrock API type.
type BedrockContentBlock = { text: string } | { cachePoint: { type: string } };
type BedrockRequestBody = {
  system: BedrockContentBlock[];
  messages: Array<{ role: string; content: BedrockContentBlock[] }>;
};

const requestBodyFromCall = (fetcher: typeof fetch): BedrockRequestBody => {
  const calls = (fetcher as ReturnType<typeof vi.fn>).mock.calls;
  const init = calls[0]?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? "{}");
};

describe("BedrockConverseInferenceAdapter — prompt caching (cachePoint)", () => {
  it("inserts a cachePoint after the platform-context block for Anthropic models", async () => {
    const fetcher = buildFetcherMock({
      output: { message: { content: [{ text: "answer" }] } },
      usage: { inputTokens: 100, outputTokens: 20 }
    });
    const adapter = new BedrockConverseInferenceAdapter(
      ["us.anthropic.claude-haiku-4-5-20251001-v1:0"],
      5000,
      fetcher
    );

    await adapter.generate({
      question: "What guardrails are active?",
      requestedModel: "federis-secure-mini", // maps to an anthropic.* model
      retrieval: buildRetrieval(),
      user: buildUser(),
      platformContext: {
        guardrails: [{ id: "g1", name: "PII redaction" }]
      }
    });

    const body = requestBodyFromCall(fetcher);

    // system: cachePoint present (harmless even below the minimum cacheable
    // size — Bedrock treats an under-threshold cachePoint as a no-op).
    expect(body.system).toEqual([
      expect.objectContaining({ text: expect.any(String) }),
      { cachePoint: { type: "default" } }
    ]);

    // messages[0].content: platform-context text, then a cachePoint marker,
    // then the per-request question text as a separate block — so the
    // stable platform-context prefix is what actually gets marked
    // cacheable, not the ever-changing question.
    const content = body.messages[0]!.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(3);
    expect(content[0]!).toHaveProperty("text");
    expect(String(content[0]!.text)).toContain("LIVE GUARDRAILS");
    expect(content[1]!).toEqual({ cachePoint: { type: "default" } });
    expect(content[2]!).toHaveProperty("text");
    expect(String(content[2]!.text)).toContain("What guardrails are active?");
  });

  it("does not insert any cachePoint for a non-Anthropic Bedrock model", async () => {
    const fetcher = buildFetcherMock({
      output: { message: { content: [{ text: "answer" }] } },
      usage: { inputTokens: 100, outputTokens: 20 }
    });
    // A hypothetical non-Anthropic Bedrock model configured via modelIds —
    // cachePoint is unsupported outside the Anthropic family and could be
    // rejected by the API, so it must never be sent for this model.
    const adapter = new BedrockConverseInferenceAdapter(
      ["meta.llama3-70b-instruct-v1:0"],
      5000,
      fetcher
    );

    await adapter.generate({
      question: "What guardrails are active?",
      requestedModel: "meta.llama3-70b-instruct-v1:0",
      retrieval: buildRetrieval(),
      user: buildUser(),
      platformContext: {
        guardrails: [{ id: "g1", name: "PII redaction" }]
      }
    });

    const body = requestBodyFromCall(fetcher);

    expect(JSON.stringify(body)).not.toContain("cachePoint");
    // The platform-context text must still be present, just folded into a
    // single content block — cache eligibility must never come at the cost
    // of dropping information from the prompt.
    const content = body.messages[0]!.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(1);
    expect(String(content[0]!.text)).toContain("LIVE GUARDRAILS");
    expect(String(content[0]!.text)).toContain("What guardrails are active?");
  });

  it("has no cachePoint at all when there is no platform context (plain Q&A)", async () => {
    const fetcher = buildFetcherMock({
      output: { message: { content: [{ text: "answer" }] } },
      usage: { inputTokens: 50, outputTokens: 10 }
    });
    const adapter = new BedrockConverseInferenceAdapter(
      ["us.anthropic.claude-haiku-4-5-20251001-v1:0"],
      5000,
      fetcher
    );

    await adapter.generate({
      question: "What is the capital of France?",
      requestedModel: "federis-secure-mini",
      retrieval: buildRetrieval(),
      user: buildUser()
      // no platformContext
    });

    const body = requestBodyFromCall(fetcher);

    // Still gets the system-level cachePoint (harmless, model supports it),
    // but no message-content cachePoint since there's no stable block to
    // mark — nothing to cache-break on a single, all-variable question.
    expect(body.system).toEqual([
      expect.objectContaining({ text: expect.any(String) }),
      { cachePoint: { type: "default" } }
    ]);
    const content = body.messages[0]!.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(1);
    expect(String(content[0]!.text)).toContain("What is the capital of France?");
  });

  it("surfaces cacheReadTokens/cacheWriteTokens on the returned usage when Bedrock reports them", async () => {
    const fetcher = buildFetcherMock({
      output: { message: { content: [{ text: "answer" }] } },
      usage: {
        inputTokens: 1200,
        outputTokens: 40,
        cacheReadInputTokens: 1000,
        cacheWriteInputTokens: 0
      }
    });
    const adapter = new BedrockConverseInferenceAdapter(
      ["us.anthropic.claude-haiku-4-5-20251001-v1:0"],
      5000,
      fetcher
    );

    const result = await adapter.generate({
      question: "What guardrails are active?",
      requestedModel: "federis-secure-mini",
      retrieval: buildRetrieval(),
      user: buildUser(),
      platformContext: { guardrails: [{ id: "g1" }] }
    });

    expect(result.usage?.cacheReadTokens).toBe(1000);
    expect(result.usage?.cacheWriteTokens).toBe(0);
    expect(result.notes.some((note) => note.includes("Prompt cache"))).toBe(true);
  });

  it("omits cache token fields when Bedrock doesn't report them (non-caching path)", async () => {
    const fetcher = buildFetcherMock({
      output: { message: { content: [{ text: "answer" }] } },
      usage: { inputTokens: 50, outputTokens: 10 }
    });
    const adapter = new BedrockConverseInferenceAdapter(
      ["us.anthropic.claude-haiku-4-5-20251001-v1:0"],
      5000,
      fetcher
    );

    const result = await adapter.generate({
      question: "What is the capital of France?",
      requestedModel: "federis-secure-mini",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(result.usage?.cacheReadTokens).toBeUndefined();
    expect(result.usage?.cacheWriteTokens).toBeUndefined();
    expect(result.notes.some((note) => note.includes("Prompt cache"))).toBe(false);
  });
});
