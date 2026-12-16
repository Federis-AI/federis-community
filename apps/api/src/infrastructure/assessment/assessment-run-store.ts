import type { AssessmentRun } from "@federis/contracts";
import type { Pool } from "pg";

// Every assessment run of a model, kept (tenant-scoped): manual runs,
// the automatic run after a deployment, and pre-production validations.
// The organisation reads the history to decide whether to keep using a
// model; nothing here blocks it.

const NAMESPACE = "mrmf-assessment-runs";
/** Runs returned per model, newest first. */
export const ASSESSMENT_RUNS_LISTED = 50;

export type AssessmentRunStore = {
  save(tenantId: string, run: AssessmentRun): Promise<void>;
  listForModel(tenantId: string, modelId: string, limit?: number): Promise<AssessmentRun[]>;
  /** Marks a model's RUNNING runs FAILED (their runner stopped); returns how many. */
  closeRunning(modelId: string, error: string): Promise<number>;
};

export class PostgresAssessmentRunStore implements AssessmentRunStore {
  constructor(private readonly pool: Pool) {}

  async save(tenantId: string, run: AssessmentRun): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_durable_module_records (namespace, tenant_id, record_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (namespace, tenant_id, record_id)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [NAMESPACE, tenantId, run.id, JSON.stringify(run)]
    );
  }

  async closeRunning(modelId: string, error: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE federis_durable_module_records
          SET payload = payload || jsonb_build_object('status', 'FAILED', 'completedAt', $3::text, 'error', $4::text), updated_at = NOW()
        WHERE namespace = $1 AND payload->>'modelId' = $2 AND payload->>'status' = 'RUNNING'`,
      [NAMESPACE, modelId, new Date().toISOString(), error]
    );
    return result.rowCount ?? 0;
  }

  async listForModel(tenantId: string, modelId: string, limit = ASSESSMENT_RUNS_LISTED): Promise<AssessmentRun[]> {
    const { rows } = await this.pool.query<{ payload: AssessmentRun }>(
      `SELECT payload FROM federis_durable_module_records
        WHERE namespace = $1 AND tenant_id = $2 AND payload->>'modelId' = $3
        ORDER BY created_at DESC LIMIT $4`,
      [NAMESPACE, tenantId, modelId, limit]
    );
    return rows.map((row) => row.payload);
  }
}

/** Runs kept in memory (a stack without PostgreSQL, tests). */
export class InMemoryAssessmentRunStore implements AssessmentRunStore {
  private readonly runs = new Map<string, { tenantId: string; run: AssessmentRun; order: number }>();
  private next = 0;

  async save(tenantId: string, run: AssessmentRun): Promise<void> {
    const existing = this.runs.get(`${tenantId}\u0000${run.id}`);
    this.runs.set(`${tenantId}\u0000${run.id}`, { tenantId, run, order: existing?.order ?? this.next++ });
  }

  async closeRunning(modelId: string, error: string): Promise<number> {
    let closed = 0;
    for (const entry of this.runs.values()) {
      if (entry.run.modelId === modelId && entry.run.status === "RUNNING") {
        entry.run = { ...entry.run, status: "FAILED", completedAt: new Date().toISOString(), error };
        closed += 1;
      }
    }
    return closed;
  }

  async listForModel(tenantId: string, modelId: string, limit = ASSESSMENT_RUNS_LISTED): Promise<AssessmentRun[]> {
    return [...this.runs.values()]
      .filter((entry) => entry.tenantId === tenantId && entry.run.modelId === modelId)
      .sort((a, b) => b.order - a.order)
      .slice(0, limit)
      .map((entry) => entry.run);
  }
}
