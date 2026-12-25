import type { InferenceFabricRequest, InferenceFabricResponse } from "@federis/contracts";
import { createClient } from "redis";
import type { InferenceJob, InferenceQueueBackend } from "./queue.js";

// Redis reconnects by itself after a network reset; the error listener keeps
// that event from ending the process.
export const createPriorityQueueClient = (url: string) =>
  createClient({ url }).on("error", (err) => {
    console.error("[inference-gateway][priority-redis] client error:", err instanceof Error ? err.message : err);
  });

type RedisClient = ReturnType<typeof createPriorityQueueClient>;

export type PriorityTier = "critical" | "high" | "normal" | "batch";

export type PrioritizedJob = InferenceJob & {
  priority: PriorityTier;
  enqueuedAt: number;
  estimatedTokens: number;
};

const PRIORITY_WEIGHTS: Record<PriorityTier, number> = {
  critical: 1000,
  high: 100,
  normal: 10,
  batch: 1
};

const EPOCH_2024 = 1704067200000;

const computeScore = (priority: PriorityTier, estimatedTokens: number, enqueuedAt: number): number => {
  const weight = PRIORITY_WEIGHTS[priority];
  const costPenalty = Math.max(1, estimatedTokens / 1000);
  const priorityComponent = (weight / costPenalty) * 1_000_000;
  const ageComponent = (EPOCH_2024 + 1_000_000_000 - enqueuedAt) / 1000;
  return priorityComponent + ageComponent;
};

export const classifyPriority = (input: InferenceFabricRequest): PriorityTier => {
  const clearance = (input as { clearance?: string }).clearance;
  if (clearance === "TOP_SECRET" || clearance === "CRITICAL") return "critical";

  const question = input.question.toLowerCase();
  if (question.includes("urgent") || question.includes("emergency")) return "high";
  if (question.includes("batch") || question.includes("background")) return "batch";

  return "normal";
};

export const estimateTokenCount = (input: InferenceFabricRequest): number => {
  const questionTokens = Math.ceil(input.question.length / 4);
  const contextTokens = input.retrieval.documents.reduce(
    (sum, doc) => sum + Math.ceil(doc.body.length / 4),
    0
  );
  return questionTokens + contextTokens;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const QUEUE_KEY = "federis:inference:priority-queue";
const RESULT_KEY_PREFIX = "federis:inference:result:";

export class RedisPriorityQueueBackend implements InferenceQueueBackend {
  private connectPromise: Promise<void> | null = null;

  constructor(
    private readonly queueName: string,
    private readonly client: RedisClient
  ) {}

  private async connectIfNeeded(): Promise<void> {
    if (this.client.isOpen) return;
    if (!this.connectPromise) {
      this.connectPromise = this.client
        .connect()
        .then(() => undefined)
        .finally(() => {
          this.connectPromise = null;
        });
    }
    await this.connectPromise;
  }

  async enqueue(job: InferenceJob): Promise<void> {
    await this.connectIfNeeded();
    const priority = classifyPriority(job.input);
    const estimatedTokens = estimateTokenCount(job.input);
    const enqueuedAt = Date.now();
    const score = computeScore(priority, estimatedTokens, enqueuedAt);

    const entry: PrioritizedJob = {
      ...job,
      priority,
      enqueuedAt,
      estimatedTokens
    };

    await this.client.zAdd(`${QUEUE_KEY}:${this.queueName}`, {
      score,
      value: JSON.stringify(entry)
    });
  }

  async reserveJob(blockSeconds: number): Promise<InferenceJob | null> {
    await this.connectIfNeeded();
    const key = `${QUEUE_KEY}:${this.queueName}`;

    const deadline = Date.now() + blockSeconds * 1000;
    let pollMs = 50;
    while (Date.now() < deadline) {
      const results = await this.client.zPopMax(key);
      if (results) {
        const job = JSON.parse(results.value) as PrioritizedJob;
        return { jobId: job.jobId, input: job.input, routedInstanceUrl: job.routedInstanceUrl };
      }
      await sleep(pollMs);
      pollMs = Math.min(pollMs * 2, 500);
    }

    return null;
  }

  async awaitResult(
    jobId: string,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<InferenceFabricResponse | null> {
    await this.connectIfNeeded();
    const key = `${RESULT_KEY_PREFIX}${jobId}`;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const raw = await this.client.get(key);
      if (raw) {
        await this.client.del(key);
        return JSON.parse(raw) as InferenceFabricResponse;
      }
      await sleep(pollIntervalMs);
    }

    return null;
  }

  async storeResult(
    jobId: string,
    result: InferenceFabricResponse,
    ttlSeconds: number
  ): Promise<void> {
    await this.connectIfNeeded();
    const key = `${RESULT_KEY_PREFIX}${jobId}`;
    await this.client.set(key, JSON.stringify(result), { EX: ttlSeconds });
  }

  async getDepth(): Promise<number> {
    await this.connectIfNeeded();
    return await this.client.zCard(`${QUEUE_KEY}:${this.queueName}`);
  }

  async getDepthByTier(): Promise<Record<PriorityTier, number>> {
    await this.connectIfNeeded();
    const key = `${QUEUE_KEY}:${this.queueName}`;
    // Score bands: critical >= 500M (or >= 50M), high >= 5M, normal >= 500k, batch < 500k
    // Using ZCOUNT avoids O(N) full-payload deserialization on every /metrics scrape.
    const [critical, high, normal, batch] = await Promise.all([
      this.client.zCount(key, 50_000_000, "+inf"),
      this.client.zCount(key, 5_000_000, "(50000000"),
      this.client.zCount(key, 500_000, "(5000000"),
      this.client.zCount(key, "-inf", "(500000")
    ]);
    return { critical, high, normal, batch };
  }

  async close(): Promise<void> {
    if (this.client.isOpen) await this.client.quit();
  }
}

export class InMemoryPriorityQueueBackend implements InferenceQueueBackend {
  private readonly jobs: PrioritizedJob[] = [];
  private readonly results = new Map<string, InferenceFabricResponse>();

  async enqueue(job: InferenceJob): Promise<void> {
    const priority = classifyPriority(job.input);
    const estimatedTokens = estimateTokenCount(job.input);
    const entry: PrioritizedJob = {
      ...job,
      priority,
      enqueuedAt: Date.now(),
      estimatedTokens
    };
    this.jobs.push(entry);
    this.jobs.sort((a, b) =>
      computeScore(b.priority, b.estimatedTokens, b.enqueuedAt) -
      computeScore(a.priority, a.estimatedTokens, a.enqueuedAt)
    );
  }

  async reserveJob(blockSeconds: number): Promise<InferenceJob | null> {
    const deadline = Date.now() + blockSeconds * 1000;
    while (Date.now() < deadline) {
      const job = this.jobs.shift();
      if (job) return { jobId: job.jobId, input: job.input, routedInstanceUrl: job.routedInstanceUrl };
      await sleep(25);
    }
    const last = this.jobs.shift();
    return last ? { jobId: last.jobId, input: last.input, routedInstanceUrl: last.routedInstanceUrl } : null;
  }

  async awaitResult(
    jobId: string,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<InferenceFabricResponse | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = this.results.get(jobId);
      if (result) {
        this.results.delete(jobId);
        return result;
      }
      await sleep(pollIntervalMs);
    }
    return null;
  }

  async storeResult(
    jobId: string,
    result: InferenceFabricResponse
  ): Promise<void> {
    this.results.set(jobId, result);
  }

  async getDepth(): Promise<number> {
    return this.jobs.length;
  }

  async getDepthByTier(): Promise<Record<PriorityTier, number>> {
    const counts: Record<PriorityTier, number> = { critical: 0, high: 0, normal: 0, batch: 0 };
    for (const job of this.jobs) counts[job.priority]++;
    return counts;
  }

  async close(): Promise<void> {}
}
