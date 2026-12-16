import { describe, expect, it } from "vitest";

import {
  answerCacheId,
  assessmentCheckpoint,
  discardAssessmentCheckpoint,
  InMemoryAnswerRecords,
  type AnswerRecords
} from "../src/infrastructure/assessment/assessment-checkpoint-store.js";

// The answers a deployment gave survive a restart and are reused by later
// runs on it: written in batches of only what is new, read back by the next
// run, never shared across tenants or deployments.

const countingRecords = () => {
  const inner = new InMemoryAnswerRecords();
  const batches: number[] = [];
  const records: AnswerRecords = {
    get: (namespace, tenantId, id) => inner.get(namespace, tenantId, id),
    merge: async (namespace, tenantId, id, answers) => {
      batches.push(Object.keys(answers).length);
      await inner.merge(namespace, tenantId, id, answers);
    },
    delete: (namespace, tenantId, id) => inner.delete(namespace, tenantId, id)
  };
  return { records, batches };
};

const fail = (error: unknown) => {
  throw error;
};

describe("assessment answer cache", () => {
  it("writes only new answers, in batches and on flush, and a later run reads them all back", async () => {
    const { records, batches } = countingRecords();
    const first = assessmentCheckpoint(records, "tenant-a", "deployment-1", fail);
    expect((await first.load()).size).toBe(0);
    for (let i = 0; i < 25; i += 1) first.record(`call-${i}`, `answer-${i}`);
    await first.flush();
    // 10 + 10 + the 5 left at flush: no write repeats what was written.
    expect(batches).toEqual([10, 10, 5]);

    const again = assessmentCheckpoint(records, "tenant-a", "deployment-1", fail);
    const answers = await again.load();
    expect(answers.size).toBe(25);
    expect(answers.get("call-7")).toBe("answer-7");
    again.record("call-25", "answer-25");
    await again.flush();
    expect(batches.at(-1)).toBe(1);
    expect((await again.load()).size).toBe(26);
    // Another tenant never sees them.
    expect((await assessmentCheckpoint(records, "tenant-b", "deployment-1", fail).load()).size).toBe(0);
  });

  it("keeps deployments apart: another artifact, target or configuration is another cache", () => {
    const base = { modelId: "m", artifactIdentity: "sha256:a", target: "https://staging/v1", configHash: "cfg-1" };
    expect(answerCacheId(base)).toBe(answerCacheId({ ...base }));
    expect(answerCacheId({ ...base, artifactIdentity: "sha256:b" })).not.toBe(answerCacheId(base));
    expect(answerCacheId({ ...base, target: "platform:x" })).not.toBe(answerCacheId(base));
    expect(answerCacheId({ ...base, configHash: "cfg-2" })).not.toBe(answerCacheId(base));
  });

  it("forgets a deployment's answers", async () => {
    const { records } = countingRecords();
    const cache = assessmentCheckpoint(records, "tenant-a", "deployment-2", fail);
    cache.record("call-1", "answer");
    await cache.flush();
    expect(await discardAssessmentCheckpoint(records, "tenant-a", "deployment-2")).toBe(true);
    expect((await assessmentCheckpoint(records, "tenant-a", "deployment-2", fail).load()).size).toBe(0);
  });

  it("reports a failed write and carries its answers into the next one", async () => {
    const { records } = countingRecords();
    let down = true;
    const errors: unknown[] = [];
    const flaky: AnswerRecords = {
      ...records,
      merge: (namespace, tenantId, id, answers) => (down ? Promise.reject(new Error("db down")) : records.merge(namespace, tenantId, id, answers))
    };
    const cache = assessmentCheckpoint(flaky, "tenant-a", "deployment-3", (error) => errors.push(error));
    for (let i = 0; i < 10; i += 1) cache.record(`call-${i}`, "a");
    await cache.flush();
    // The batch write failed, and flush's last attempt too: each reported.
    expect(errors).toHaveLength(2);
    down = false;
    cache.record("call-10", "a");
    await cache.flush();
    expect((await assessmentCheckpoint(records, "tenant-a", "deployment-3", fail).load()).size).toBe(11);
  });
});
