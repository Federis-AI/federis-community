import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import type { QueryTrace } from "@federis/contracts";
import { withTenantTransaction } from "../tenant-unit-of-work.js";

type TraceRow = {
  id: string;
  requestId: string;
  tenantId: string;
  userId: string | null;
  question: string;
  route: string;
  routeConfidence: number | null;
  sourceRequirements: unknown;
  candidateDatabases: unknown;
  selectedDatabaseId: string | null;
  generatedQuery: unknown;
  validationResult: unknown;
  executionDurationMs: number | null;
  rowsReturned: number | null;
  error: string | null;
  createdAt: Date;
};

const toTrace = (row: TraceRow): QueryTrace => ({
  id: row.id,
  requestId: row.requestId,
  tenantId: row.tenantId,
  ...(row.userId ? { userId: row.userId } : {}),
  question: row.question,
  route: row.route as QueryTrace["route"],
  ...(row.routeConfidence !== null ? { routeConfidence: row.routeConfidence } : {}),
  sourceRequirements: (row.sourceRequirements as QueryTrace["sourceRequirements"]) ?? [],
  candidateDatabases: (row.candidateDatabases as QueryTrace["candidateDatabases"]) ?? [],
  ...(row.selectedDatabaseId ? { selectedDatabaseId: row.selectedDatabaseId } : {}),
  ...(row.generatedQuery ? { generatedQuery: row.generatedQuery as QueryTrace["generatedQuery"] } : {}),
  ...(row.validationResult ? { validationResult: row.validationResult as QueryTrace["validationResult"] } : {}),
  ...(row.executionDurationMs !== null ? { executionDurationMs: row.executionDurationMs } : {}),
  ...(row.rowsReturned !== null ? { rowsReturned: row.rowsReturned } : {}),
  ...(row.error ? { error: row.error } : {}),
  createdAt: row.createdAt.toISOString()
});

// Deliberately not a BaseRepository subclass: a query trace is written on
// every single database-routed request (spec section 14's observability
// requirement), so it is not itself a governed aggregate that should emit
// its own audit/outbox event on every insert — the request that produced
// it is already fully audited by QueryService's own audit trail.
export class QueryTraceRepository {
  constructor(private readonly pool: Pool) {}

  async record(trace: Omit<QueryTrace, "id" | "createdAt">): Promise<string> {
    const id = `dbqt_${randomUUID()}`;
    await withTenantTransaction(this.pool, trace.tenantId, async (client) => {
      await client.query(
        `INSERT INTO federis_query_traces (
           id, request_id, tenant_id, user_id, question, route, route_confidence,
           source_requirements, candidate_databases, selected_database_id,
           generated_query, validation_result, execution_duration_ms, rows_returned, error
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          id,
          trace.requestId,
          trace.tenantId,
          trace.userId ?? null,
          trace.question,
          trace.route,
          trace.routeConfidence ?? null,
          JSON.stringify(trace.sourceRequirements ?? []),
          JSON.stringify(trace.candidateDatabases ?? []),
          trace.selectedDatabaseId ?? null,
          trace.generatedQuery ? JSON.stringify(trace.generatedQuery) : null,
          trace.validationResult ? JSON.stringify(trace.validationResult) : null,
          trace.executionDurationMs ?? null,
          trace.rowsReturned ?? null,
          trace.error ?? null
        ]
      );
    });
    return id;
  }

  async getById(tenantId: string, id: string): Promise<QueryTrace | undefined> {
    const row = await withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query<TraceRow>(
        `SELECT id, request_id AS "requestId", tenant_id AS "tenantId", user_id AS "userId",
                question, route, route_confidence AS "routeConfidence",
                source_requirements AS "sourceRequirements", candidate_databases AS "candidateDatabases",
                selected_database_id AS "selectedDatabaseId", generated_query AS "generatedQuery",
                validation_result AS "validationResult", execution_duration_ms AS "executionDurationMs",
                rows_returned AS "rowsReturned", error, created_at AS "createdAt"
           FROM federis_query_traces WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id]
      );
      return result.rows[0];
    });
    return row ? toTrace(row) : undefined;
  }

  async listRecent(tenantId: string, limit = 50): Promise<QueryTrace[]> {
    const rows = await withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query<TraceRow>(
        `SELECT id, request_id AS "requestId", tenant_id AS "tenantId", user_id AS "userId",
                question, route, route_confidence AS "routeConfidence",
                source_requirements AS "sourceRequirements", candidate_databases AS "candidateDatabases",
                selected_database_id AS "selectedDatabaseId", generated_query AS "generatedQuery",
                validation_result AS "validationResult", execution_duration_ms AS "executionDurationMs",
                rows_returned AS "rowsReturned", error, created_at AS "createdAt"
           FROM federis_query_traces WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [tenantId, limit]
      );
      return result.rows;
    });
    return rows.map(toTrace);
  }
}
