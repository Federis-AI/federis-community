import { createHash } from "node:crypto";

import type { Pool } from "pg";

import type { AssessmentCheckpoint } from "./model-assessment.js";

// The answers a model gave to assessment questions, kept per tenant, model,
// artifact, target and serving configuration. A later run on the same
// deployment asks only what it has not asked before — a re-run on the same
// dataset makes no model calls, and an interrupted run (an API restart, a
// deploy) resumes. Each answer's key already names the question and how it
// was asked (prompt, schema, budget, reasoning effort, occurrence), so an
// answer is only reused for the very same call.
// Writes carry only the answers not yet written, in batches, merged into the
// stored set: the cost of a write does not grow with the cache.

export type AnswerRecords = {
  get(namespace: string, tenantId: string, id: string): Promise<Record<string, string> | undefined>;
  /** Adds `answers` to the stored set (creating it). */
  merge(namespace: string, tenantId: string, id: string, answers: Record<string, string>): Promise<void>;
  delete(namespace: string, tenantId: string, id: string): Promise<boolean>;
};

const NAMESPACE = "mrmf-assessment-answers";
/** Answers per write: a restart loses at most this many. */
const BATCH_SIZE = 10;

/** The cache a deployment's answers live in: same model, artifact, target and configuration, same cache. */
export const answerCacheId = (input: { modelId: string; artifactIdentity: string; target: string; configHash?: string | null }): string =>
  createHash("sha256")
    .update(JSON.stringify([input.modelId, input.artifactIdentity, input.target, input.configHash ?? null]))
    .digest("hex")
    .slice(0, 32);

export const assessmentCheckpoint = (
  records: AnswerRecords,
  tenantId: string,
  cacheId: string,
  onWriteError: (error: unknown) => void
): AssessmentCheckpoint => {
  let unsaved: Record<string, string> = {};
  let unsavedCount = 0;
  let writing: Promise<void> = Promise.resolve();

  const write = () => {
    const batch = unsaved;
    unsaved = {};
    unsavedCount = 0;
    // One write at a time, in order; a failed batch is reported and goes
    // back in front of the next one.
    writing = writing
      .then(() => records.merge(NAMESPACE, tenantId, cacheId, batch))
      .catch((error: unknown) => {
        unsaved = { ...batch, ...unsaved };
        unsavedCount = Object.keys(unsaved).length;
        onWriteError(error);
      });
    return writing;
  };

  return {
    async load() {
      return new Map(Object.entries((await records.get(NAMESPACE, tenantId, cacheId)) ?? {}));
    },
    record(key, text) {
      if (!(key in unsaved)) unsavedCount += 1;
      unsaved[key] = text;
      if (unsavedCount >= BATCH_SIZE) void write();
    },
    async flush() {
      await writing;
      if (unsavedCount > 0) await write();
    }
  };
};

/** Forgets a deployment's answers (its model was retired or replaced). */
export const discardAssessmentCheckpoint = (records: AnswerRecords, tenantId: string, cacheId: string): Promise<boolean> =>
  records.delete(NAMESPACE, tenantId, cacheId);

export class PostgresAnswerRecords implements AnswerRecords {
  constructor(private readonly pool: Pool) {}

  async get(namespace: string, tenantId: string, id: string): Promise<Record<string, string> | undefined> {
    const { rows } = await this.pool.query<{ answers: Record<string, string> | null }>(
      `SELECT payload->'answers' AS answers FROM federis_durable_module_records WHERE namespace = $1 AND tenant_id = $2 AND record_id = $3`,
      [namespace, tenantId, id]
    );
    return rows[0]?.answers ?? undefined;
  }

  async merge(namespace: string, tenantId: string, id: string, answers: Record<string, string>): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_durable_module_records AS existing (namespace, tenant_id, record_id, payload)
       VALUES ($1, $2, $3, jsonb_build_object('answers', $4::jsonb))
       ON CONFLICT (namespace, tenant_id, record_id)
       DO UPDATE SET payload = jsonb_build_object('answers', COALESCE(existing.payload->'answers', '{}'::jsonb) || $4::jsonb),
                     updated_at = NOW()`,
      [namespace, tenantId, id, JSON.stringify(answers)]
    );
  }

  async delete(namespace: string, tenantId: string, id: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM federis_durable_module_records WHERE namespace = $1 AND tenant_id = $2 AND record_id = $3`,
      [namespace, tenantId, id]
    );
    return (result.rowCount ?? 0) > 0;
  }
}

/** Answers kept in memory: a stack without PostgreSQL keeps them until it restarts. */
export class InMemoryAnswerRecords implements AnswerRecords {
  private readonly rows = new Map<string, Record<string, string>>();

  async get(namespace: string, tenantId: string, id: string) {
    const row = this.rows.get(`${namespace}\u0000${tenantId}\u0000${id}`);
    return row ? { ...row } : undefined;
  }

  async merge(namespace: string, tenantId: string, id: string, answers: Record<string, string>) {
    const key = `${namespace}\u0000${tenantId}\u0000${id}`;
    this.rows.set(key, { ...this.rows.get(key), ...answers });
  }

  async delete(namespace: string, tenantId: string, id: string) {
    return this.rows.delete(`${namespace}\u0000${tenantId}\u0000${id}`);
  }
}
