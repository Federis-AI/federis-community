import { randomUUID } from "node:crypto";
import type { InferenceFabricRequest } from "@federis/contracts";
import { expect, it } from "vitest";

import {
  type InferenceQueueBackend,
  InMemoryInferenceQueueBackend,
  RedisInferenceQueueBackend
} from "../src/queue.js";

const input: InferenceFabricRequest = {
  question: "Hello",
  requestedModel: "test-model",
  user: {
    id: "u1",
    displayName: "Test",
    role: "ANALYST_L2",
    region: "IN",
    assignedRegions: ["IN"],
    department: "Test",
    clearance: "SECRET",
    allowedModels: ["test-model"]
  },
  retrieval: {
    query: "Hello",
    documents: [],
    citations: [],
    reasoning: [],
    searchedRegions: ["IN"],
    excludedDocumentIds: [],
    evidenceScore: 0
  }
};

const expectFifo = async (queue: InferenceQueueBackend) => {
  const jobIds = ["first", "second", "third"];
  try {
    for (const jobId of jobIds) {
      await queue.enqueue({ jobId, input });
    }

    const reserved = [];
    for (let i = 0; i < jobIds.length; i++) {
      reserved.push((await queue.reserveJob(1))?.jobId);
    }
    expect(reserved).toEqual(jobIds);
    expect(await queue.getDepth()).toBe(0);
  } finally {
    await queue.close();
  }
};

it("reserves in-memory jobs in enqueue order", async () => {
  await expectFifo(new InMemoryInferenceQueueBackend());
});

const redisUrl = process.env.FEDERIS_REDIS_TEST_URL;
it.runIf(redisUrl)("reserves Redis jobs in enqueue order", async () => {
  await expectFifo(
    new RedisInferenceQueueBackend(`test-jobs:${randomUUID()}`, redisUrl!)
  );
});
