import type { Pool } from "pg";

import { reviewPriorityForTier, type CatalogTier, type UseCaseOversight } from "../../domain/mrmf/policy/index.js";
import { BaseRepository } from "../base-repository.js";

// RBI MRMF §§60-61 (finding F12): answers held for a human reviewer. A held
// answer is a RESPONSE_RELEASE review case on its use case's RESPONSE_REVIEW
// queue (migration 0127); reviewers assign and decide it through the
// existing maker-checker review routes, and the requester receives the
// answer only once it is approved.

export type ModelOversight = { modelId: string; useCases: UseCaseOversight[] };

export type HoldInput = {
  /** federis_mrmf_models.id */
  modelId: string;
  catalogModelId: string;
  useCase: UseCaseOversight;
  tier: CatalogTier;
  requestId: string;
  requesterId: string;
  answer: string;
  confidence: number;
  reason: string;
  slaHours: number;
};

/** An answer released to its requester and sampled for after-the-fact review (§§60-61). */
export type SampleInput = Omit<HoldInput, "useCase" | "reason"> & { reason: string };

export type HeldAnswerCase = {
  id: string;
  reviewStatus: string;
  decision: string | null;
  dueDate: Date;
  submittedById: string;
  reviewData: {
    requestId: string;
    catalogModelId: string;
    answer: string;
    confidence: number;
    reason: string;
  };
};

/** A held answer is released only by these decisions. */
export type OpenReviewCase = {
  id: string;
  caseRef: string;
  caseType: "RESPONSE_RELEASE" | "OUTPUT_SAMPLE";
  priority: string;
  reviewStatus: string;
  submittedById: string;
  assignedToId: string | null;
  createdAt: Date;
  dueDate: Date;
  reviewData: { requestId?: string; catalogModelId?: string; answer?: string; confidence?: number; reason?: string };
  rowVersion: number;
  modelLogicalId: string;
};

export const RELEASING_DECISIONS: readonly string[] = [
  "APPROVED",
  "CONDITIONALLY_APPROVED"
];

export class ResponseReviewRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /** The model's active (not retired) use cases and the oversight each requires; null when the model has no ledger record. */
  async oversightFor(
    tenantId: string,
    catalogModelId: string
  ): Promise<ModelOversight | null> {
    const result = await this.readQuery<{
      modelId: string;
      useCaseId: string | null;
      humanOversightMode: UseCaseOversight["humanOversightMode"] | null;
      decisionType: UseCaseOversight["decisionType"] | null;
      confirmationRequired: boolean | null;
    }>(
      tenantId,
      `SELECT m.id AS model_id, uc.id AS use_case_id, uc.human_oversight_mode, uc.decision_type, uc.confirmation_required
         FROM federis_mrmf_models m
         LEFT JOIN federis_model_use_cases uc ON uc.model_id = m.id AND uc.tenant_id = m.tenant_id AND uc.retired_at IS NULL
        WHERE m.tenant_id = $1 AND m.logical_id = $2`,
      [tenantId, catalogModelId]
    );
    const first = result.rows[0];
    if (!first) return null;
    return {
      modelId: first.modelId,
      useCases: result.rows
        .filter((row) => row.useCaseId)
        .map((row) => ({
          useCaseId: row.useCaseId!,
          humanOversightMode: row.humanOversightMode!,
          decisionType: row.decisionType!,
          confirmationRequired: Boolean(row.confirmationRequired)
        }))
    };
  }

  /** Holds an answer for review on its use case's queue (created on first use). */
  async hold(tenantId: string, input: HoldInput): Promise<HeldAnswerCase> {
    return this.withTransaction(
      tenantId,
      async (client) => {
        const queueRef = `RESPONSE-REVIEW-${input.useCase.useCaseId}`;
        await client.query(
          `INSERT INTO federis_human_review_queues
             (tenant_id, queue_ref, queue_name, queue_type, review_category, model_id, use_case_id, sla_hours, created_by)
           VALUES ($1, $2, $3, 'RESPONSE_REVIEW', 'STANDARD', $4, $5, $6, 'system:mrmf-review-hold')
           ON CONFLICT (tenant_id, queue_ref) DO NOTHING`,
          [
            tenantId,
            queueRef,
            `Answers held for review (${input.catalogModelId})`,
            input.modelId,
            input.useCase.useCaseId,
            Math.ceil(input.slaHours)
          ]
        );
        const queue = await client.query<{ id: string }>(
          `SELECT id FROM federis_human_review_queues WHERE tenant_id = $1 AND queue_ref = $2`,
          [tenantId, queueRef]
        );
        const result = await client.query<HeldAnswerCase>(
          `INSERT INTO federis_review_cases
             (id, tenant_id, case_ref, queue_id, case_type, model_id, priority, submitted_by_id, due_date,
              review_data, decision_required, review_status)
           VALUES ($1, $2, $3, $4, 'RESPONSE_RELEASE', $5, $6, $7, now() + make_interval(secs => $8), $9, 'RELEASE_ANSWER', 'QUEUED')
           RETURNING *`,
          [
            this.generateId(),
            tenantId,
            `RELEASE-${input.requestId}`,
            queue.rows[0]!.id,
            input.modelId,
            reviewPriorityForTier(input.tier),
            input.requesterId,
            Math.round(input.slaHours * 3600),
            JSON.stringify({
              requestId: input.requestId,
              catalogModelId: input.catalogModelId,
              useCaseId: input.useCase.useCaseId,
              answer: input.answer,
              confidence: input.confidence,
              reason: input.reason
            })
          ]
        );
        return result.rows[0]!;
      },
      input.requesterId
    );
  }

  /** Queues a released answer for after-the-fact review on the model's OUTPUT-SAMPLE queue. */
  async sample(tenantId: string, input: SampleInput): Promise<{ id: string }> {
    return this.withTransaction(
      tenantId,
      async (client) => {
        const queueRef = `OUTPUT-SAMPLE-${input.modelId}`;
        await client.query(
          `INSERT INTO federis_human_review_queues
             (tenant_id, queue_ref, queue_name, queue_type, review_category, model_id, sla_hours, created_by)
           VALUES ($1, $2, $3, 'CONSUMER_IMPACT', 'STANDARD', $4, $5, 'system:mrmf-output-sampling')
           ON CONFLICT (tenant_id, queue_ref) DO NOTHING`,
          [tenantId, queueRef, `Sampled answers (${input.catalogModelId})`, input.modelId, Math.ceil(input.slaHours)]
        );
        const result = await client.query<{ id: string }>(
          `INSERT INTO federis_review_cases
             (id, tenant_id, case_ref, queue_id, case_type, model_id, priority, submitted_by_id, due_date,
              review_data, decision_required, review_status)
           SELECT $1, $2, $3, q.id, 'OUTPUT_SAMPLE', $4, $5, $6, now() + make_interval(secs => $7), $8, 'REVIEW_RELEASED_ANSWER', 'QUEUED'
             FROM federis_human_review_queues q WHERE q.tenant_id = $2 AND q.queue_ref = $9
           ON CONFLICT (tenant_id, case_ref) DO NOTHING
           RETURNING id`,
          [
            this.generateId(),
            tenantId,
            `SAMPLE-${input.requestId}`,
            input.modelId,
            reviewPriorityForTier(input.tier),
            input.requesterId,
            Math.round(input.slaHours * 3600),
            JSON.stringify({
              requestId: input.requestId,
              catalogModelId: input.catalogModelId,
              answer: input.answer,
              confidence: input.confidence,
              reason: input.reason
            }),
            queueRef
          ]
        );
        return result.rows[0] ?? { id: "" };
      },
      input.requesterId
    );
  }

  /**
   * Answers waiting for a reviewer (held before release, or sampled after
   * it), oldest due first, with the model they came from.
   */
  async openForReview(tenantId: string): Promise<OpenReviewCase[]> {
    const result = await this.readQuery<OpenReviewCase>(
      tenantId,
      `SELECT c.id, c.case_ref, c.case_type, c.priority, c.review_status, c.submitted_by_id, c.assigned_to_id,
              c.created_at, c.due_date, c.review_data, c.row_version, m.logical_id AS model_logical_id
         FROM federis_review_cases c
         JOIN federis_mrmf_models m ON m.id = c.model_id AND m.tenant_id = c.tenant_id
        WHERE c.tenant_id = $1 AND c.case_type IN ('RESPONSE_RELEASE', 'OUTPUT_SAMPLE')
          AND c.review_status IN ('QUEUED', 'ASSIGNED', 'IN_REVIEW')
        ORDER BY c.due_date ASC
        LIMIT 200`,
      [tenantId]
    );
    return result.rows;
  }

  /** The requester's own held answer; null for anyone else's or an unknown case. */
  async heldAnswer(
    tenantId: string,
    caseId: string,
    requesterId: string
  ): Promise<HeldAnswerCase | null> {
    const result = await this.readQuery<HeldAnswerCase>(
      tenantId,
      `SELECT * FROM federis_review_cases
        WHERE tenant_id = $1 AND id = $2 AND case_type = 'RESPONSE_RELEASE' AND submitted_by_id = $3`,
      [tenantId, caseId, requesterId]
    );
    return result.rows[0] ?? null;
  }
}
