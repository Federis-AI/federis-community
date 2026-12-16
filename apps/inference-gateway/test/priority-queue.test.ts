import { describe, expect, it } from "vitest";
import type { InferenceFabricRequest, InferenceFabricResponse } from "@federis/contracts";

import {
  InMemoryPriorityQueueBackend,
  classifyPriority,
  estimateTokenCount
} from "../src/priority-queue.js";

const makeRequest = (overrides: Record<string, unknown> = {}): InferenceFabricRequest => ({
  requestedModel: "test-model",
  question: "What is the status?",
  user: { id: "u1", displayName: "Test", region: "IN", role: "ANALYST_L2", assignedRegions: ["IN"], clearance: "SECRET", allowedModels: ["test-model"], department: "test", activeSessionId: "s1" },
  retrieval: { documents: [], evidenceScore: 0.5, citations: [], query: "", reasoning: "", sourceFilters: [], excludedDocumentIds: [] },
  ...overrides
} as unknown as InferenceFabricRequest);

describe("classifyPriority", () => {
  it("returns critical for TOP_SECRET clearance", () => {
    const input = makeRequest();
    (input as unknown as { clearance: string }).clearance = "TOP_SECRET";
    expect(classifyPriority(input)).toBe("critical");
  });

  it("returns high for urgent keywords", () => {
    expect(classifyPriority(makeRequest({ question: "urgent: system alert" }))).toBe("high");
  });

  it("returns batch for background keywords", () => {
    expect(classifyPriority(makeRequest({ question: "run batch analysis" }))).toBe("batch");
  });

  it("returns normal by default", () => {
    expect(classifyPriority(makeRequest())).toBe("normal");
  });
});

describe("estimateTokenCount", () => {
  it("estimates based on character length / 4", () => {
    const input = makeRequest({ question: "abcd" });
    expect(estimateTokenCount(input)).toBe(1);
  });

  it("includes document context tokens", () => {
    const input = makeRequest({
      retrieval: { documents: [{ id: "d1", body: "a".repeat(400), metadata: {} }], evidenceScore: 0.5, citations: [], query: "", reasoning: "", sourceFilters: [], excludedDocumentIds: [] }
    });
    expect(estimateTokenCount(input)).toBeGreaterThan(100);
  });
});

describe("InMemoryPriorityQueueBackend", () => {
  it("dequeues highest-priority job first", async () => {
    const queue = new InMemoryPriorityQueueBackend();

    await queue.enqueue({
      jobId: "normal-job",
      input: makeRequest({ question: "regular question" })
    });
    await queue.enqueue({
      jobId: "urgent-job",
      input: makeRequest({ question: "urgent emergency situation" })
    });

    const reserved = await queue.reserveJob(1);
    expect(reserved?.jobId).toBe("urgent-job");
  });

  it("serves older items first within same priority tier", async () => {
    const queue = new InMemoryPriorityQueueBackend();

    await queue.enqueue({ jobId: "first", input: makeRequest({ question: "question one" }) });
    await queue.enqueue({ jobId: "second", input: makeRequest({ question: "question two" }) });

    const reserved = await queue.reserveJob(1);
    expect(reserved?.jobId).toBe("first");
  });

  it("preserves routedInstanceUrl through enqueue/dequeue", async () => {
    const queue = new InMemoryPriorityQueueBackend();

    await queue.enqueue({
      jobId: "routed-job",
      input: makeRequest(),
      routedInstanceUrl: "http://vllm-2:8000"
    });

    const reserved = await queue.reserveJob(1);
    expect(reserved?.routedInstanceUrl).toBe("http://vllm-2:8000");
  });

  it("reports depth correctly", async () => {
    const queue = new InMemoryPriorityQueueBackend();
    expect(await queue.getDepth()).toBe(0);

    await queue.enqueue({ jobId: "j1", input: makeRequest() });
    await queue.enqueue({ jobId: "j2", input: makeRequest() });
    expect(await queue.getDepth()).toBe(2);
  });

  it("reports depth by tier", async () => {
    const queue = new InMemoryPriorityQueueBackend();
    await queue.enqueue({ jobId: "j1", input: makeRequest({ question: "urgent request" }) });
    await queue.enqueue({ jobId: "j2", input: makeRequest({ question: "normal question" }) });
    await queue.enqueue({ jobId: "j3", input: makeRequest({ question: "batch processing job" }) });

    const tiers = await queue.getDepthByTier();
    expect(tiers.high).toBe(1);
    expect(tiers.normal).toBe(1);
    expect(tiers.batch).toBe(1);
  });

  it("stores and retrieves results", async () => {
    const queue = new InMemoryPriorityQueueBackend();
    const mockResult = {
      provider: "test",
      model: "test-model",
      answer: "the answer",
      confidence: 0.9,
      citations: [],
      notes: [],
      latencyMs: 100,
      degraded: false
    } as unknown as InferenceFabricResponse;

    await queue.storeResult("j1", mockResult);
    const result = await queue.awaitResult("j1", 1000, 10);
    expect(result?.answer).toBe("the answer");
  });

  it("returns null when no result within timeout", async () => {
    const queue = new InMemoryPriorityQueueBackend();
    const result = await queue.awaitResult("nonexistent", 50, 10);
    expect(result).toBeNull();
  });
});
