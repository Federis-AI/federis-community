import type {
  Pool,
  PoolClient,
  QueryResult,
  QueryResultRow
} from "pg";
import { withTenantTransaction, requireTenantId } from "../infrastructure/tenant-unit-of-work.js";

const camelCaseKey = (key: string): string =>
  key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

const mapDatabaseRow = <T>(value: T): T => {
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => mapDatabaseRow(item)) as T;

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [camelCaseKey(key), entry])
  ) as T;
};

// Record fields the notification router needs (infrastructure/notifications/
// routing.ts). Only enumerated codes are copied — a value must look like an
// enum constant — so no free text or personal data reaches the outbox,
// webhooks or logs.
const OUTBOX_STATE_KEYS = [
  "admissionDecision",
  "decision",
  "status",
  "publicationStatus",
  "currentState",
  "lifecycleState",
  "requestType",
  "reportStatus",
  "containmentStatus",
  "severity",
  "escalationType",
  "escalationStatus",
  "reviewStatus",
  "caseType"
] as const;
const ENUM_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Outbox payload for a mutated record: the audit link plus routing state. */
export const buildOutboxPayload = (
  auditEventId: string,
  record: Record<string, unknown>
): { auditEventId: string; modelId?: string; state: Record<string, string> } => {
  const state: Record<string, string> = {};
  for (const key of OUTBOX_STATE_KEYS) {
    const value = record[key];
    if (typeof value === "string" && ENUM_CODE.test(value)) state[key] = value;
  }
  const modelId = typeof record.modelId === "string" && UUID.test(record.modelId)
    ? record.modelId
    : undefined;
  return { auditEventId, ...(modelId ? { modelId } : {}), state };
};

export abstract class BaseRepository {
  constructor(
    protected pool: Pool,
    protected deploymentProfile: string
  ) {}

  protected async withTransaction<T>(
    tenantId: string | undefined,
    operation: (client: PoolClient) => Promise<T>,
    mutationActorId?: string,
    /** Extra fields recorded in the audit event payload (e.g. a reason). */
    auditDetails?: Record<string, unknown>
  ): Promise<T> {
    const resolvedTenantId = requireTenantId(tenantId, this.deploymentProfile);
    return withTenantTransaction(this.pool, resolvedTenantId, async (client) => {
      const rawResult = await operation(client);
      const result = mapDatabaseRow(rawResult);
      const record = this.extractMutationRecord(result);

      if (record) {
        const aggregateType = this.constructor.name.replace(/Repository$/, "");
        const eventType = `${aggregateType.toUpperCase()}_MUTATED`;
        const auditId = this.generateId();
        const outboxId = this.generateId();
        const actorId = mutationActorId ?? this.extractString(record, [
          "approvedById",
          "confirmedById",
          "decidedById",
          "decisionById",
          "updatedBy",
          "createdBy",
          "submittedById",
          "requestedById"
        ]) ?? "system";
        const aggregateVersion = this.extractNumber(record, "rowVersion") ?? 1;

        await client.query(
          `INSERT INTO federis_governance_audit_events (
             id, tenant_id, event_type, aggregate_type, aggregate_id,
             aggregate_version, actor_id, event_payload
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            auditId,
            resolvedTenantId,
            eventType,
            aggregateType,
            record.id,
            aggregateVersion,
            actorId,
            JSON.stringify({ ...auditDetails, repository: this.constructor.name })
          ]
        );
        await client.query(
          `INSERT INTO federis_governance_outbox (
             id, tenant_id, event_type, schema_version, aggregate_type,
             aggregate_id, aggregate_version, payload, actor_id
           ) VALUES ($1, $2, $3, '1.0', $4, $5, $6, $7, $8)`,
          [
            outboxId,
            resolvedTenantId,
            eventType,
            aggregateType,
            record.id,
            aggregateVersion,
            JSON.stringify(buildOutboxPayload(auditId, record)),
            actorId
          ]
        );
      }

      return result;
    });
  }

  protected async readQuery<T extends QueryResultRow = QueryResultRow>(
    tenantId: string | undefined,
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<T>> {
    const resolvedTenantId = requireTenantId(tenantId, this.deploymentProfile);
    return withTenantTransaction(this.pool, resolvedTenantId, async (client) => {
      const result = await client.query<T>(text, values);
      return { ...result, rows: result.rows.map((row) => mapDatabaseRow(row)) };
    });
  }

  private extractMutationRecord(value: unknown): { id: string; [key: string]: unknown } | null {
    const candidate = Array.isArray(value) ? value[0] : value;
    if (!candidate || typeof candidate !== "object") return null;
    const record = candidate as Record<string, unknown>;
    return typeof record.id === "string"
      ? (record as { id: string; [key: string]: unknown })
      : null;
  }

  private extractString(record: Record<string, unknown>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
    return undefined;
  }

  private extractNumber(record: Record<string, unknown>, key: string): number | undefined {
    const value = record[key];
    return typeof value === "number" ? value : undefined;
  }

  protected generateId(): string {
    return crypto.randomUUID();
  }

  protected now(): Date {
    return new Date();
  }
}

export interface PaginationOptions {
  limit?: number;
  offset?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}
