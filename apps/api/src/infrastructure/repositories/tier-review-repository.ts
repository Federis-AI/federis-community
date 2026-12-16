import type { Pool } from "pg";

import {
  reviewPriorityForTier,
  type AnyTier,
  type TierReviewPolicy
} from "../../domain/mrmf/policy/index.js";
import { BaseRepository } from "../base-repository.js";

// RBI MRMF §§19-20 (finding F12): tier reviews. Each review is a
// TIER_CONFIRMATION review case on the tenant's tier-review queue, opened
// once per trigger (case_ref TIER-REVIEW-<trigger key>, unique per tenant):
// the periodic review of the latest assessment, a severe monitoring breach
// or a material change request since that assessment, or the catalog
// record's annual review date or material change.

export type TierReviewTrigger =
  | "SCHEDULED"
  | "MONITORING_BREACH"
  | "MATERIAL_CHANGE"
  | "CATALOG_ANNUAL_REVIEW"
  | "CATALOG_MATERIAL_CHANGE";

export type TierReviewCandidate = {
  trigger: TierReviewTrigger;
  /** Unique per trigger occurrence: the case is opened once. */
  key: string;
  /** federis_mrmf_models.id */
  modelId: string;
  dueAt: Date;
  tier: AnyTier | null;
  sourceId: string;
};

export type CatalogReviewTrigger = {
  trigger: Extract<
    TierReviewTrigger,
    "CATALOG_ANNUAL_REVIEW" | "CATALOG_MATERIAL_CHANGE"
  >;
  catalogModelId: string;
  /** When the trigger happened (annual review date, or the change). */
  at: string;
  dueAt: Date;
  tier: AnyTier | null;
};

export type OpenedTierReview = {
  id: string;
  caseRef: string;
  modelId: string;
  reviewData: { trigger: TierReviewTrigger; sourceId: string };
};

const QUEUE_REF = "TIER-REVIEW";

export class TierReviewRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /** Ledger triggers: the latest assessment's review date, and breaches or material changes since it. */
  async ledgerCandidates(
    tenantId: string,
    policy: TierReviewPolicy,
    now: Date
  ): Promise<TierReviewCandidate[]> {
    const result = await this.readQuery<TierReviewCandidate>(
      tenantId,
      `WITH latest AS (
         SELECT DISTINCT ON (a.model_id) a.id, a.model_id, a.next_review_due,
                COALESCE(a.confirmed_tier, a.calculated_tier) AS tier, COALESCE(a.confirmed_at, a.assessed_at) AS assessed_at
           FROM federis_risk_assessments a
          WHERE a.tenant_id = $1
          ORDER BY a.model_id, a.assessment_number DESC
       ), live AS (
         SELECT m.id FROM federis_mrmf_models m
          WHERE m.tenant_id = $1 AND m.lifecycle_state NOT IN ('DECOMMISSIONED', 'REJECTED')
       )
       SELECT 'SCHEDULED' AS trigger, 'SCHEDULED-' || l.id AS key, l.model_id, l.next_review_due AS due_at, l.tier, l.id::text AS source_id
         FROM latest l JOIN live ON live.id = l.model_id
        WHERE l.next_review_due <= $2::timestamptz + make_interval(days => $3)
       UNION ALL
       SELECT 'MONITORING_BREACH', 'BREACH-' || b.id, b.model_id, b.detected_at + make_interval(days => $4), l.tier, b.id::text
         FROM federis_monitoring_breaches b JOIN live ON live.id = b.model_id LEFT JOIN latest l ON l.model_id = b.model_id
        WHERE b.tenant_id = $1 AND b.severity = ANY($5::text[]) AND b.detected_at > COALESCE(l.assessed_at, '-infinity'::timestamptz)
       UNION ALL
       SELECT 'MATERIAL_CHANGE', 'CHANGE-' || c.id, c.model_id, c.request_date + make_interval(days => $4), l.tier, c.id::text
         FROM federis_change_requests c JOIN live ON live.id = c.model_id LEFT JOIN latest l ON l.model_id = c.model_id
        WHERE c.tenant_id = $1 AND c.change_category = ANY($6::text[]) AND c.current_status NOT IN ('REJECTED', 'CANCELLED')
          AND c.request_date > COALESCE(l.assessed_at, '-infinity'::timestamptz)`,
      [
        tenantId,
        now.toISOString(),
        policy.leadDays,
        policy.earlyReviewDueDays,
        policy.earlyReviewBreachSeverities,
        policy.earlyReviewChangeCategories
      ]
    );
    return result.rows;
  }

  /** Catalog triggers, for the models the tenant's ledger holds. */
  async catalogCandidates(
    tenantId: string,
    triggers: readonly CatalogReviewTrigger[]
  ): Promise<TierReviewCandidate[]> {
    if (triggers.length === 0) return [];
    const rows = await this.readQuery<{ id: string; logicalId: string }>(
      tenantId,
      `SELECT id, logical_id FROM federis_mrmf_models
        WHERE tenant_id = $1 AND logical_id = ANY($2::text[]) AND lifecycle_state NOT IN ('DECOMMISSIONED', 'REJECTED')`,
      [tenantId, triggers.map((trigger) => trigger.catalogModelId)]
    );
    const ids = new Map(rows.rows.map((row) => [row.logicalId, row.id]));
    return triggers.flatMap((trigger) => {
      const modelId = ids.get(trigger.catalogModelId);
      if (!modelId) return [];
      const at = new Date(trigger.at).toISOString();
      return [
        {
          trigger: trigger.trigger,
          key: `${trigger.trigger}-${modelId}-${at}`,
          modelId,
          dueAt: trigger.dueAt,
          tier: trigger.tier,
          sourceId: at
        }
      ];
    });
  }

  /** Opens the review for a trigger unless it was opened before; null when it already exists. */
  async open(
    tenantId: string,
    candidate: TierReviewCandidate,
    policy: TierReviewPolicy,
    actorId: string
  ): Promise<OpenedTierReview | null> {
    return this.withTransaction(
      tenantId,
      async (client) => {
        await client.query(
          `INSERT INTO federis_human_review_queues (tenant_id, queue_ref, queue_name, queue_type, review_category, sla_hours, created_by)
           VALUES ($1, $2, 'Model risk tier reviews', 'TIER_CONFIRMATION', 'STANDARD', $3, $4)
           ON CONFLICT (tenant_id, queue_ref) DO NOTHING`,
          [
            tenantId,
            QUEUE_REF,
            Math.max(1, policy.earlyReviewDueDays * 24),
            actorId
          ]
        );
        const result = await client.query<OpenedTierReview>(
          `INSERT INTO federis_review_cases
             (id, tenant_id, case_ref, queue_id, case_type, model_id, priority, submitted_by_id, due_date,
              review_data, decision_required, review_status)
           SELECT $1, $2, $3, q.id, 'TIER_CONFIRMATION', $4, $5, $6, $7, $8, 'CONFIRM_TIER', 'QUEUED'
             FROM federis_human_review_queues q WHERE q.tenant_id = $2 AND q.queue_ref = $9
           ON CONFLICT (tenant_id, case_ref) DO NOTHING
           RETURNING *`,
          [
            this.generateId(),
            tenantId,
            `TIER-REVIEW-${candidate.key}`,
            candidate.modelId,
            reviewPriorityForTier(candidate.tier ?? "CRITICAL"),
            actorId,
            candidate.dueAt,
            JSON.stringify({
              trigger: candidate.trigger,
              sourceId: candidate.sourceId
            }),
            QUEUE_REF
          ]
        );
        return result.rows[0] ?? null;
      },
      actorId
    );
  }
}
