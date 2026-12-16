import type { Pool, PoolClient } from "pg";

import { withTenantTransaction } from "../tenant-unit-of-work.js";

export type GovernanceNotificationStatus = "DELIVERED" | "DEAD_LETTERED";

export interface GovernanceNotificationRecord {
  id: string;
  tenantId: string;
  eventId: string;
  eventType: string;
  channel: string;
  recipient: string;
  status: GovernanceNotificationStatus;
  providerMessageId: string | null;
  deliveredAt: Date | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  createdAt: Date;
  /** Why the system closed it ('system' acknowledgements only). */
  closeReason: string | null;
  /** The item the event is about, read live from its own table. */
  subject: GovernanceNotificationSubject | null;
}

export interface GovernanceNotificationSubject {
  aggregateType: string;
  aggregateId: string;
  /** FRAMEWORK, HANDOFF, REVIEW_CASE, ...; null when the item is of no listed kind. */
  kind: string | null;
  /** The item's own reference (case ref, handoff ref, framework name and version). */
  ref: string | null;
  status: string | null;
  modelId: string | null;
  modelLogicalId: string | null;
  modelVersion: string | null;
}

export interface GovernanceNotificationPage {
  items: GovernanceNotificationRecord[];
  /** Receipts matching the listing's filters. */
  total: number;
  /** Open (delivered, unacknowledged) receipts among the listing's recipients. */
  unacknowledged: number;
}

export interface RecordReceiptsInput {
  eventId: string;
  eventType: string;
  channel: string;
  recipients: string[];
  status: GovernanceNotificationStatus;
  providerMessageId?: string;
  /** The event's item, so the inbox can name it and close it when it is done. */
  aggregateType: string;
  aggregateId: string;
  modelId?: string;
  occurredAt: Date | string;
}

const COLUMNS = `n.id, n.tenant_id AS "tenantId", n.event_id AS "eventId", n.event_type AS "eventType",
  n.channel, n.recipient, n.status, n.provider_message_id AS "providerMessageId",
  n.delivered_at AS "deliveredAt", n.acknowledged_at AS "acknowledgedAt",
  n.acknowledged_by AS "acknowledgedBy", n.created_at AS "createdAt", n.close_reason AS "closeReason"`;

// The subject: the item (federis_governance_notification_subject, migration
// 0144) and its model with the model's current version.
const SUBJECT_COLUMNS = `n.aggregate_type AS "aggregateType", n.aggregate_id AS "aggregateId",
  s.kind AS "subjectKind", s.ref AS "subjectRef", s.status AS "subjectStatus",
  n.model_id AS "modelId", m.logical_id AS "modelLogicalId",
  COALESCE(v.version_tag, v.version) AS "modelVersion"`;
const SUBJECT_JOINS = `LEFT JOIN LATERAL federis_governance_notification_subject(n.aggregate_type, n.aggregate_id) s ON n.aggregate_type IS NOT NULL
  LEFT JOIN federis_mrmf_models m ON m.id = n.model_id AND m.tenant_id = n.tenant_id
  LEFT JOIN federis_model_versions v ON v.version_id = m.current_version_id AND v.tenant_id = n.tenant_id`;

type ReceiptRow = Omit<GovernanceNotificationRecord, "subject"> & {
  aggregateType: string | null;
  aggregateId: string | null;
  subjectKind: string | null;
  subjectRef: string | null;
  subjectStatus: string | null;
  modelId: string | null;
  modelLogicalId: string | null;
  modelVersion: string | null;
};

const toRecord = ({
  aggregateType,
  aggregateId,
  subjectKind,
  subjectRef,
  subjectStatus,
  modelId,
  modelLogicalId,
  modelVersion,
  ...receipt
}: ReceiptRow): GovernanceNotificationRecord => ({
  ...receipt,
  subject: aggregateType && aggregateId
    ? { aggregateType, aggregateId, kind: subjectKind, ref: subjectRef, status: subjectStatus, modelId, modelLogicalId, modelVersion }
    : null
});

const selectReceipt = async (client: PoolClient, id: string): Promise<GovernanceNotificationRecord | null> => {
  const result = await client.query<ReceiptRow>(
    `SELECT ${COLUMNS}, ${SUBJECT_COLUMNS}
       FROM federis_governance_notifications n
       ${SUBJECT_JOINS}
      WHERE n.id = $1`,
    [id]
  );
  return result.rows[0] ? toRecord(result.rows[0]) : null;
};

/**
 * Tenant-scoped access to delivery receipts (federis_governance_notifications,
 * FORCE RLS). Not a BaseRepository: that would write a governance outbox
 * event for every receipt and acknowledgement, which the worker would then
 * notify about in turn. The receipt row itself is the record of delivery
 * and acknowledgement.
 */
export class GovernanceNotificationRepository {
  constructor(private readonly pool: Pool) {}

  async findModelOwner(tenantId: string, modelId: string): Promise<string | undefined> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query<{ owner_user_id: string | null }>(
        "SELECT owner_user_id FROM federis_mrmf_models WHERE id = $1",
        [modelId]
      );
      return result.rows[0]?.owner_user_id ?? undefined;
    });
  }

  /**
   * One receipt per recipient. A redelivery refreshes a receipt, but never
   * downgrades one already DELIVERED or rewrites an acknowledged one.
   */
  async recordReceipts(tenantId: string, input: RecordReceiptsInput): Promise<void> {
    if (input.recipients.length === 0) return;
    await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `INSERT INTO federis_governance_notifications
           (tenant_id, event_id, event_type, channel, recipient, status,
            provider_message_id, delivered_at,
            aggregate_type, aggregate_id, model_id, event_occurred_at)
         SELECT $1, $2, $3, $4, recipient, $6, $7,
                CASE WHEN $6 = 'DELIVERED' THEN now() END,
                $8, $9, $10, $11
           FROM unnest($5::text[]) AS recipient
         ON CONFLICT (event_id, channel, recipient) DO UPDATE
           SET status = EXCLUDED.status,
               provider_message_id = EXCLUDED.provider_message_id,
               delivered_at = EXCLUDED.delivered_at
         WHERE federis_governance_notifications.status <> 'DELIVERED'
           AND federis_governance_notifications.acknowledged_at IS NULL`,
        [
          tenantId,
          input.eventId,
          input.eventType,
          input.channel,
          input.recipients,
          input.status,
          input.providerMessageId ?? null,
          input.aggregateType,
          input.aggregateId,
          input.modelId ?? null,
          input.occurredAt
        ]
      )
    );
  }

  /**
   * Closes, as 'system' with the reason, what the event makes moot: every
   * open notification about its item when the item is done, otherwise those
   * from earlier changes to the item. Audited in the database function
   * (federis_settle_governance_notifications, migration 0144).
   */
  async settle(tenantId: string, eventId: string): Promise<number> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query<{ closed: number }>(
        "SELECT federis_settle_governance_notifications($1) AS closed",
        [eventId]
      );
      return Number(result.rows[0]?.closed ?? 0);
    });
  }

  async list(
    tenantId: string,
    // recipients: only receipts addressed to one of these; undefined = all.
    options: { unacknowledged?: boolean; recipients?: string[]; limit: number; offset: number }
  ): Promise<GovernanceNotificationPage> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const recipients = options.recipients ?? null;
      const result = await client.query<ReceiptRow>(
        `SELECT ${COLUMNS}, ${SUBJECT_COLUMNS}
           FROM federis_governance_notifications n
           ${SUBJECT_JOINS}
          WHERE ($1::boolean IS NOT TRUE OR n.acknowledged_at IS NULL)
            AND ($2::text[] IS NULL OR n.recipient = ANY($2::text[]))
          ORDER BY n.created_at DESC, n.id
          LIMIT $3 OFFSET $4`,
        [options.unacknowledged ?? false, recipients, options.limit, options.offset]
      );
      const counts = await client.query<{ total: string; unacknowledged: string }>(
        `SELECT COUNT(*) FILTER (WHERE $1::boolean IS NOT TRUE OR acknowledged_at IS NULL) AS total,
                COUNT(*) FILTER (WHERE acknowledged_at IS NULL AND status = 'DELIVERED') AS unacknowledged
           FROM federis_governance_notifications
          WHERE ($2::text[] IS NULL OR recipient = ANY($2::text[]))`,
        [options.unacknowledged ?? false, recipients]
      );
      return {
        items: result.rows.map(toRecord),
        total: Number(counts.rows[0]?.total ?? 0),
        unacknowledged: Number(counts.rows[0]?.unacknowledged ?? 0)
      };
    });
  }

  async get(tenantId: string, id: string): Promise<GovernanceNotificationRecord | null> {
    return withTenantTransaction(this.pool, tenantId, (client) => selectReceipt(client, id));
  }

  /** Null when the receipt is not (any longer) open for acknowledgement. */
  async acknowledge(tenantId: string, id: string, actorId: string): Promise<GovernanceNotificationRecord | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const updated = await client.query(
        `UPDATE federis_governance_notifications
            SET acknowledged_at = now(), acknowledged_by = $2, updated_at = now()
          WHERE id = $1 AND acknowledged_at IS NULL AND status = 'DELIVERED'`,
        [id, actorId]
      );
      if (updated.rowCount === 0) return null;
      return selectReceipt(client, id);
    });
  }
}
