import type { Pool } from "pg";

import type { ModelScope } from "../../domain/mrmf/model-scope.js";
import {
  toCatalogTier,
  type AppetiteUtilisation,
  type CatalogTier,
  type EnterpriseExposure
} from "../../domain/mrmf/policy/index.js";
import { BaseRepository } from "../base-repository.js";
import { loadModelTiers } from "../mrmf-model-tiers.js";

// RBI MRMF §§11-12, 59-63 (finding F12): the tenant's aggregate model risk
// against its published appetite, the breaches of that appetite (opened once,
// notified through the outbox, resolved when they end), near misses caught
// by humans, and how effective human oversight is.

export type EnterpriseExposureReport = EnterpriseExposure & {
  /** Of modelsByTier, the models without a confirmed risk assessment. */
  unconfirmedByTier: Record<CatalogTier, number>;
};

export type EnterpriseRiskBreach = {
  id: string;
  metric: AppetiteUtilisation["metric"];
  subjectKey: string;
  limitValue: string;
  observedValue: string;
  detectedAt: Date;
  status: "OPEN" | "RESOLVED";
};

export type NearMissInput = {
  modelId?: string;
  requestId?: string;
  category:
    | "INCORRECT_OUTPUT"
    | "BIASED_OUTPUT"
    | "POLICY_VIOLATION"
    | "DATA_LEAK"
    | "UNSAFE_ACTION"
    | "OTHER";
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  description: string;
};

export type OversightEffectiveness = {
  periodDays: number;
  reviewers: Array<{
    reviewerId: string;
    openCases: number;
    decidedCases: number;
    meanHoursToDecision: number | null;
  }>;
  /** Decided held or sampled answers, and how many the reviewer did not let stand. */
  answerReviews: {
    decided: number;
    overridden: number;
    overrideRate: number | null;
    sampled: number;
    held: number;
  };
  nearMisses: { total: number; bySeverity: Record<string, number> };
};

export class EnterpriseOversightRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /**
   * Live models by tier, every in-scope model counted once at the tier the
   * reports use (modelTierOf): confirmed, or unconfirmed at its catalog tier,
   * or CRITICAL without one, as the runtime gate treats it. Also the shared
   * providers and dependencies.
   */
  async exposure(tenantId: string, now: Date, scope: ModelScope): Promise<EnterpriseExposureReport> {
    const tiers = await loadModelTiers((sql, values) => this.readQuery(tenantId, sql, values), tenantId, scope);
    const modelsByTier: Record<CatalogTier, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
    const unconfirmedByTier: Record<CatalogTier, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
    for (const { tier, confirmed } of tiers) {
      modelsByTier[toCatalogTier(tier)] += 1;
      if (!confirmed) unconfirmedByTier[toCatalogTier(tier)] += 1;
    }

    const dependencies = await this.readQuery<{
      kind: "PROVIDER" | "DEPENDENCY";
      key: string;
      models: string;
    }>(
      tenantId,
      `SELECT CASE WHEN d.target_provider_id IS NOT NULL THEN 'PROVIDER' ELSE 'DEPENDENCY' END AS kind,
              COALESCE('provider:' || d.target_provider_id, 'model:' || d.target_model_id::text,
                       'dataset:' || d.target_dataset_id, 'system:' || d.target_system_id) AS key,
              count(DISTINCT d.source_model_id) AS models
         FROM federis_model_dependencies d JOIN federis_mrmf_models m ON m.id = d.source_model_id AND m.tenant_id = d.tenant_id
        WHERE d.tenant_id = $1 AND m.lifecycle_state NOT IN ('DECOMMISSIONED', 'REJECTED')
          AND (d.effective_until IS NULL OR d.effective_until > $2)
        GROUP BY 1, 2
        ORDER BY 3 DESC`,
      [tenantId, now]
    );
    const of = (kind: "PROVIDER" | "DEPENDENCY") =>
      dependencies.rows
        .filter((row) => row.kind === kind)
        .map((row) => ({ key: row.key, models: Number(row.models) }));
    return {
      modelsByTier,
      unconfirmedByTier,
      modelsPerProvider: of("PROVIDER"),
      modelsPerDependency: of("DEPENDENCY")
    };
  }

  /** The thresholds of the risk appetite in force (published, effective now); null when none is published. */
  async appetiteThresholds(
    tenantId: string,
    now: Date
  ): Promise<{ appetiteVersionId: string; name: string; versionNumber: number; thresholds: unknown } | null> {
    const row = (
      await this.readQuery<{ id: string; name: string; versionNumber: number; thresholds: unknown }>(
        tenantId,
        `SELECT id, name, version_number, thresholds FROM federis_risk_appetite_versions
          WHERE tenant_id = $1 AND publication_status = 'PUBLISHED' AND effective_from <= $2
            AND (effective_until IS NULL OR effective_until > $2)
          ORDER BY version_number DESC LIMIT 1`,
        [tenantId, now]
      )
    ).rows[0];
    return row
      ? { appetiteVersionId: row.id, name: row.name, versionNumber: row.versionNumber, thresholds: row.thresholds }
      : null;
  }

  async openBreaches(tenantId: string): Promise<EnterpriseRiskBreach[]> {
    return (
      await this.readQuery<EnterpriseRiskBreach>(
        tenantId,
        `SELECT * FROM federis_enterprise_risk_breaches WHERE tenant_id = $1 AND status = 'OPEN' ORDER BY detected_at`,
        [tenantId]
      )
    ).rows;
  }

  /** Opens a breach for every breached utilisation not already open, and resolves open ones that ended. */
  async syncBreaches(
    tenantId: string,
    utilisation: readonly AppetiteUtilisation[],
    actorId: string
  ): Promise<{ opened: number; resolved: number }> {
    const breached = utilisation.filter(
      (entry) => entry.breached && entry.limit !== null
    );
    let opened = 0;
    for (const entry of breached) {
      const row = await this.withTransaction(
        tenantId,
        async (client) =>
          (
            await client.query<EnterpriseRiskBreach>(
              `INSERT INTO federis_enterprise_risk_breaches (tenant_id, metric, subject_key, limit_value, observed_value)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (tenant_id, metric, subject_key) WHERE status = 'OPEN' DO NOTHING
               RETURNING *`,
              [
                tenantId,
                entry.metric,
                entry.subject,
                entry.limit,
                entry.observed
              ]
            )
          ).rows[0] ?? null,
        actorId
      );
      if (row) opened += 1;
    }
    const still = new Set(
      breached.map((entry) => `${entry.metric}\u0000${entry.subject}`)
    );
    let resolved = 0;
    for (const open of await this.openBreaches(tenantId)) {
      if (still.has(`${open.metric}\u0000${open.subjectKey}`)) continue;
      const row = await this.withTransaction(
        tenantId,
        async (client) =>
          (
            await client.query<EnterpriseRiskBreach>(
              `UPDATE federis_enterprise_risk_breaches SET status = 'RESOLVED', resolved_at = now()
                WHERE id = $1 AND tenant_id = $2 AND status = 'OPEN' RETURNING *`,
              [open.id, tenantId]
            )
          ).rows[0] ?? null,
        actorId
      );
      if (row) resolved += 1;
    }
    return { opened, resolved };
  }

  async recordNearMiss(
    tenantId: string,
    input: NearMissInput,
    caughtById: string
  ) {
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query(
            `INSERT INTO federis_oversight_near_misses (tenant_id, model_id, request_id, category, severity, description, caught_by_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [
              tenantId,
              input.modelId ?? null,
              input.requestId ?? null,
              input.category,
              input.severity,
              input.description,
              caughtById
            ]
          )
        ).rows[0]!,
      caughtById
    );
  }

  async listNearMisses(tenantId: string, since: Date) {
    return (
      await this.readQuery(
        tenantId,
        `SELECT * FROM federis_oversight_near_misses WHERE tenant_id = $1 AND detected_at >= $2 ORDER BY detected_at DESC`,
        [tenantId, since]
      )
    ).rows;
  }

  /** Reviewer workload and outcomes, answer override rate and near misses over the last `periodDays`. */
  async effectiveness(
    tenantId: string,
    periodDays: number,
    now: Date
  ): Promise<OversightEffectiveness> {
    const since = new Date(now.getTime() - periodDays * 86_400_000);
    const reviewers = await this.readQuery<{
      reviewerId: string;
      openCases: string;
      decidedCases: string;
      meanHoursToDecision: string | null;
    }>(
      tenantId,
      `SELECT assigned_to_id AS reviewer_id,
              count(*) FILTER (WHERE review_status IN ('ASSIGNED', 'IN_REVIEW', 'PENDING_INFORMATION', 'ESCALATED')) AS open_cases,
              count(*) FILTER (WHERE review_status = 'DECIDED' AND decided_at >= $2) AS decided_cases,
              avg(EXTRACT(EPOCH FROM (decided_at - submitted_at)) / 3600) FILTER (WHERE review_status = 'DECIDED' AND decided_at >= $2) AS mean_hours_to_decision
         FROM federis_review_cases
        WHERE tenant_id = $1 AND assigned_to_id IS NOT NULL
        GROUP BY assigned_to_id
        ORDER BY 2 DESC`,
      [tenantId, since]
    );
    const answers = (
      await this.readQuery<{
        decided: string;
        overridden: string;
        sampled: string;
        held: string;
      }>(
        tenantId,
        `SELECT count(*) FILTER (WHERE review_status = 'DECIDED') AS decided,
                count(*) FILTER (WHERE review_status = 'DECIDED' AND decision NOT IN ('APPROVED', 'CONDITIONALLY_APPROVED')) AS overridden,
                count(*) FILTER (WHERE case_type = 'OUTPUT_SAMPLE') AS sampled,
                count(*) FILTER (WHERE case_type = 'RESPONSE_RELEASE') AS held
           FROM federis_review_cases
          WHERE tenant_id = $1 AND case_type IN ('RESPONSE_RELEASE', 'OUTPUT_SAMPLE') AND submitted_at >= $2`,
        [tenantId, since]
      )
    ).rows[0]!;
    const nearMisses = await this.readQuery<{ severity: string; n: string }>(
      tenantId,
      `SELECT severity, count(*) AS n FROM federis_oversight_near_misses WHERE tenant_id = $1 AND detected_at >= $2 GROUP BY severity`,
      [tenantId, since]
    );
    const decided = Number(answers.decided);
    const overridden = Number(answers.overridden);
    const bySeverity = Object.fromEntries(
      nearMisses.rows.map((row) => [row.severity, Number(row.n)])
    );
    return {
      periodDays,
      reviewers: reviewers.rows.map((row) => ({
        reviewerId: row.reviewerId,
        openCases: Number(row.openCases),
        decidedCases: Number(row.decidedCases),
        meanHoursToDecision:
          row.meanHoursToDecision === null
            ? null
            : Number(row.meanHoursToDecision)
      })),
      answerReviews: {
        decided,
        overridden,
        overrideRate: decided === 0 ? null : overridden / decided,
        sampled: Number(answers.sampled),
        held: Number(answers.held)
      },
      nearMisses: {
        total: Object.values(bySeverity).reduce((sum, n) => sum + n, 0),
        bySeverity
      }
    };
  }
}
