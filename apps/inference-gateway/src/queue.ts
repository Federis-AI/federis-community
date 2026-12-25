import type { InferenceFabricRequest, InferenceFabricResponse } from "@federis/contracts";
import { createClient } from "redis";

export type InferenceJob = {
  jobId: string;
  input: InferenceFabricRequest;
  routedInstanceUrl?: string | undefined;
};

export interface InferenceQueueBackend {
  enqueue(job: InferenceJob): Promise<void>;
  awaitResult(
    jobId: string,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<InferenceFabricResponse | null>;
  storeResult(
    jobId: string,
    result: InferenceFabricResponse,
    ttlSeconds: number
  ): Promise<void>;
  reserveJob(blockSeconds: number): Promise<InferenceJob | null>;
  getDepth(): Promise<number>;
  close(): Promise<void>;
}

const sleep = async (durationMs: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, durationMs));

const resultKey = (queueName: string, jobId: string): string =>
  `${queueName}:result:${jobId}`;

export class InMemoryInferenceQueueBackend implements InferenceQueueBackend {
  private readonly jobs: InferenceJob[] = [];
  private readonly results = new Map<string, InferenceFabricResponse>();

  async enqueue(job: InferenceJob): Promise<void> {
    this.jobs.push(job);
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
    result: InferenceFabricResponse,
    ttlSeconds = 300
  ): Promise<void> {
    this.results.set(jobId, result);
    if (ttlSeconds > 0) {
      setTimeout(() => {
        this.results.delete(jobId);
      }, ttlSeconds * 1000).unref();
    }
  }

  async reserveJob(blockSeconds: number): Promise<InferenceJob | null> {
    const deadline = Date.now() + blockSeconds * 1_000;

    while (Date.now() < deadline) {
      const job = this.jobs.shift();
      if (job) {
        return job;
      }

      await sleep(25);
    }

    return this.jobs.shift() ?? null;
  }

  async getDepth(): Promise<number> {
    return this.jobs.length;
  }

  async close(): Promise<void> {}
}

export class RedisInferenceQueueBackend implements InferenceQueueBackend {
  private readonly client;
  private readonly blockingClient;
  private connectPromise: Promise<void> | null = null;
  private blockingConnectPromise: Promise<void> | null = null;

  constructor(private readonly queueName: string, url: string) {
    this.client = createClient({
      url
    });
    this.blockingClient = this.client.duplicate();

    // Redis reconnects automatically after a transient network reset. Register
    // an error listener so the event does not terminate the inference worker.
    this.client.on("error", (err) => {
      console.error("[inference-gateway][redis] client error:", err instanceof Error ? err.message : err);
    });
    this.blockingClient.on("error", (err) => {
      console.error("[inference-gateway][redis] blocking client error:", err instanceof Error ? err.message : err);
    });
  }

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

  private async connectBlockingIfNeeded(): Promise<void> {
    if (this.blockingClient.isOpen) return;
    if (!this.blockingConnectPromise) {
      this.blockingConnectPromise = this.blockingClient
        .connect()
        .then(() => undefined)
        .finally(() => {
          this.blockingConnectPromise = null;
        });
    }
    await this.blockingConnectPromise;
  }

  async enqueue(job: InferenceJob): Promise<void> {
    await this.connectIfNeeded();
    await this.client.rPush(this.queueName, JSON.stringify(job));
  }

  async awaitResult(
    jobId: string,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<InferenceFabricResponse | null> {
    await this.connectIfNeeded();
    const deadline = Date.now() + timeoutMs;
    const key = resultKey(this.queueName, jobId);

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
    await this.client.set(
      resultKey(this.queueName, jobId),
      JSON.stringify(result),
      {
        EX: ttlSeconds
      }
    );
  }

  async reserveJob(blockSeconds: number): Promise<InferenceJob | null> {
    await this.connectBlockingIfNeeded();
    const response = await this.blockingClient.blPop(this.queueName, blockSeconds);
    if (!response?.element) {
      return null;
    }

    return JSON.parse(response.element) as InferenceJob;
  }

  async getDepth(): Promise<number> {
    await this.connectIfNeeded();
    return await this.client.lLen(this.queueName);
  }

  async close(): Promise<void> {
    await Promise.all([
      this.client.isOpen ? this.client.quit() : Promise.resolve(),
      this.blockingClient.isOpen ? this.blockingClient.quit() : Promise.resolve()
    ]);
  }
}
