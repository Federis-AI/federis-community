import type { Pool } from "pg";

import { BaseRepository } from "../base-repository.js";

// RBI MRMF §59(iii) (finding F12): a customer's request for a human, queued
// for the tenant's handlers (federis_human_escalations, type
// CUSTOMER_HANDOFF, migration 0127). Every mutation writes its audit event
// and outbox notification in the same transaction (BaseRepository).

export type HumanHandoff = {
  id: string;
  tenantId: string;
  escalationRef: string;
  escalationType: "CUSTOMER_HANDOFF";
  escalationStatus: "PENDING" | "IN_PROGRESS" | "RESOLVED";
  escalatedFromId: string;
  escalationReason: string;
  escalationContext: {
    conversationId: string;
    messageId: string;
    catalogModelId: string | null;
  };
  modelId: string | null;
  createdAt: Date;
  slaDueAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedById: string | null;
  resolvedAt: Date | null;
  resolutionById: string | null;
  resolutionNotes: string | null;
};

export type HandoffRequest = {
  conversationId: string;
  messageId: string;
  requesterId: string;
  reason: string;
  /** The catalog model that wrote the answer, when known. */
  catalogModelId: string | null;
  slaMinutes: number;
};

const OPEN_STATUSES = ["PENDING", "IN_PROGRESS"] as const;

export class HumanHandoffRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  private static ref(messageId: string): string {
    return `HANDOFF-${messageId}`;
  }

  private async byRef(
    tenantId: string,
    escalationRef: string
  ): Promise<HumanHandoff | null> {
    const result = await this.readQuery<HumanHandoff>(
      tenantId,
      `SELECT * FROM federis_human_escalations WHERE tenant_id = $1 AND escalation_ref = $2 AND escalation_type = 'CUSTOMER_HANDOFF'`,
      [tenantId, escalationRef]
    );
    return result.rows[0] ?? null;
  }

  /** Queues a handoff for an answer; asking again for the same answer returns the existing case. */
  async request(
    tenantId: string,
    input: HandoffRequest
  ): Promise<{ handoff: HumanHandoff; created: boolean }> {
    const escalationRef = HumanHandoffRepository.ref(input.messageId);
    const existing = await this.byRef(tenantId, escalationRef);
    if (existing) return { handoff: existing, created: false };

    const created = await this.withTransaction(
      tenantId,
      async (client) => {
        const model = input.catalogModelId
          ? await client.query<{ id: string }>(
              `SELECT id FROM federis_mrmf_models WHERE tenant_id = $1 AND logical_id = $2`,
              [tenantId, input.catalogModelId]
            )
          : { rows: [] };
        const result = await client.query<HumanHandoff>(
          `INSERT INTO federis_human_escalations (
             id, tenant_id, escalation_ref, escalation_type, escalation_level, escalated_from_id,
             escalation_reason, escalation_context, model_id, created_at, sla_due_at, escalation_status
           ) VALUES ($1, $2, $3, 'CUSTOMER_HANDOFF', 1, $4, $5, $6, $7, now(), now() + make_interval(mins => $8), 'PENDING')
           ON CONFLICT (tenant_id, escalation_ref) DO NOTHING
           RETURNING *`,
          [
            this.generateId(),
            tenantId,
            escalationRef,
            input.requesterId,
            input.reason,
            JSON.stringify({
              conversationId: input.conversationId,
              messageId: input.messageId,
              catalogModelId: input.catalogModelId
            }),
            model.rows[0]?.id ?? null,
            input.slaMinutes
          ]
        );
        return result.rows[0] ?? null;
      },
      input.requesterId
    );
    if (created) return { handoff: created, created: true };
    // Another request for the same answer won the race.
    return {
      handoff: (await this.byRef(tenantId, escalationRef))!,
      created: false
    };
  }

  /** Open handoffs, most urgent first. */
  async byId(tenantId: string, id: string): Promise<HumanHandoff | null> {
    const result = await this.readQuery<HumanHandoff>(
      tenantId,
      `SELECT * FROM federis_human_escalations WHERE id = $1 AND tenant_id = $2 AND escalation_type = 'CUSTOMER_HANDOFF'`,
      [id, tenantId]
    );
    return result.rows[0] ?? null;
  }

  async listOpen(tenantId: string): Promise<HumanHandoff[]> {
    const result = await this.readQuery<HumanHandoff>(
      tenantId,
      `SELECT * FROM federis_human_escalations
        WHERE tenant_id = $1 AND escalation_type = 'CUSTOMER_HANDOFF' AND escalation_status = ANY($2::text[])
        ORDER BY sla_due_at ASC, created_at ASC`,
      [tenantId, OPEN_STATUSES]
    );
    return result.rows;
  }

  /** One page of resolved handoffs, most recently resolved first, and how many there are in all. */
  async listResolved(tenantId: string, limit: number, offset: number): Promise<{ items: HumanHandoff[]; total: number }> {
    const result = await this.readQuery<HumanHandoff & { totalCount: string }>(
      tenantId,
      `SELECT *, COUNT(*) OVER () AS total_count FROM federis_human_escalations
        WHERE tenant_id = $1 AND escalation_type = 'CUSTOMER_HANDOFF' AND escalation_status = 'RESOLVED'
        ORDER BY resolved_at DESC NULLS LAST, created_at DESC, id
        LIMIT $2 OFFSET $3`,
      [tenantId, limit, offset]
    );
    const total = result.rows[0] ? Number(result.rows[0].totalCount) : offset > 0 ? await this.countResolved(tenantId) : 0;
    const items = result.rows.map((row) => {
      const handoff: Partial<typeof row> = { ...row };
      delete handoff.totalCount;
      return handoff as HumanHandoff;
    });
    return { items, total };
  }

  /** How many handoffs are resolved (for a page past the end). */
  private async countResolved(tenantId: string): Promise<number> {
    const result = await this.readQuery<{ count: string }>(
      tenantId,
      `SELECT COUNT(*)::text AS count FROM federis_human_escalations
        WHERE tenant_id = $1 AND escalation_type = 'CUSTOMER_HANDOFF' AND escalation_status = 'RESOLVED'`,
      [tenantId]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /** Every handoff requested in one conversation (each answer's live status in the chat). */
  async listForConversation(tenantId: string, conversationId: string): Promise<HumanHandoff[]> {
    const result = await this.readQuery<HumanHandoff>(
      tenantId,
      `SELECT * FROM federis_human_escalations
        WHERE tenant_id = $1 AND escalation_type = 'CUSTOMER_HANDOFF' AND escalation_context->>'conversationId' = $2`,
      [tenantId, conversationId]
    );
    return result.rows;
  }

  async getByMessage(
    tenantId: string,
    messageId: string
  ): Promise<HumanHandoff | null> {
    return this.byRef(tenantId, HumanHandoffRepository.ref(messageId));
  }

  /** A handler takes a PENDING handoff; null when it is not PENDING (already taken, or unknown). */
  async claim(
    tenantId: string,
    id: string,
    handlerId: string
  ): Promise<HumanHandoff | null> {
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query<HumanHandoff>(
            `UPDATE federis_human_escalations
                SET escalation_status = 'IN_PROGRESS', acknowledged_at = now(), acknowledged_by_id = $3, escalated_to_id = $3
              WHERE id = $1 AND tenant_id = $2 AND escalation_type = 'CUSTOMER_HANDOFF' AND escalation_status = 'PENDING'
              RETURNING *`,
            [id, tenantId, handlerId]
          )
        ).rows[0] ?? null,
      handlerId
    );
  }

  /** The handler who took a handoff closes it; null when it is not theirs or not in progress. */
  async resolve(
    tenantId: string,
    id: string,
    handlerId: string,
    notes: string
  ): Promise<HumanHandoff | null> {
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query<HumanHandoff>(
            `UPDATE federis_human_escalations
                SET escalation_status = 'RESOLVED', resolved_at = now(), resolution_by_id = $3, resolution_notes = $4
              WHERE id = $1 AND tenant_id = $2 AND escalation_type = 'CUSTOMER_HANDOFF'
                AND escalation_status = 'IN_PROGRESS' AND acknowledged_by_id = $3
              RETURNING *`,
            [id, tenantId, handlerId, notes]
          )
        ).rows[0] ?? null,
      handlerId
    );
  }
}
