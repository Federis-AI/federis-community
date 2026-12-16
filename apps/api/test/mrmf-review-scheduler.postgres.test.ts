import { randomUUID } from "node:crypto";

import {
  ModelMrmfMetadataSchema,
  type ApprovedModelRecord
} from "@federis/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";

import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";
import { MrmfReviewScheduler } from "../src/infrastructure/mrmf-review-scheduler.js";
import { TierReviewRepository } from "../src/infrastructure/repositories/tier-review-repository.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";
import {
  createMrmfPgContext,
  describeIfPg,
  type MrmfPgContext
} from "./helpers/mrmf-pg.js";

// RBI MRMF §§19-20, 33 (F12): the review scheduler opens each due tier
// review exactly once — periodic, after a severe breach or a material
// change, or from the catalog — in its own tenant, as the restricted app role.

const silent = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};
const DAY_MS = 86_400_000;

describeIfPg("MRMF tier review scheduler (PostgreSQL)", () => {
  let context: MrmfPgContext;
  let other: MrmfPgContext;
  let catalog: ApprovedModelRecord[];
  let scheduler: MrmfReviewScheduler;
  const now = new Date();

  const reviews = (tenant: MrmfPgContext) =>
    withTenantTransaction(
      tenant.appPool,
      tenant.tenantId,
      async (client) =>
        (
          await client.query<{
            model_id: string;
            trigger: string;
            case_type: string;
            priority: string;
          }>(
            `SELECT model_id, review_data->>'trigger' AS trigger, case_type, priority FROM federis_review_cases
            WHERE tenant_id = $1 AND case_type = 'TIER_CONFIRMATION' ORDER BY created_at`,
            [tenant.tenantId]
          )
        ).rows
    );

  /** A model with a confirmed assessment whose next review is `dueInDays` away, assessed a day ago. */
  const assessedModel = async (dueInDays: number) => {
    const model = await context.seedMrmfModel({
      ownerUserId: "owner-1",
      developerUserId: "dev-1",
      lifecycleState: "ACTIVE"
    });
    const framework = randomUUID();
    await context.adminPool.query(
      `INSERT INTO federis_mrmf_framework_versions (id, tenant_id, version_number, name, effective_from, review_due_at, created_by, publication_status)
       VALUES ($1, $2, (SELECT COALESCE(MAX(version_number), 0) + 1 FROM federis_mrmf_framework_versions WHERE tenant_id = $2), 'Review test framework', NOW(), NOW() + INTERVAL '1 year', 'maker', 'DRAFT')`,
      [framework, context.tenantId]
    );
    await context.adminPool.query(
      `INSERT INTO federis_risk_assessments
         (tenant_id, model_id, assessment_number, policy_version_id, calculated_tier, confirmed_tier, confirmed_by_id, confirmed_at,
          anti_dilution_applied, next_review_due, assessed_at, assessed_by_id)
       VALUES ($1, $2, 1, $3, 'TIER_2_HIGH', 'TIER_2_HIGH', 'checker', NOW() - INTERVAL '1 day', FALSE, $4, NOW() - INTERVAL '1 day', 'maker')`,
      [
        context.tenantId,
        model.modelId,
        framework,
        new Date(now.getTime() + dueInDays * DAY_MS)
      ]
    );
    return model;
  };

  beforeAll(async () => {
    context = createMrmfPgContext("review-sched-a");
    other = createMrmfPgContext("review-sched-b");
    catalog = [];
    scheduler = new MrmfReviewScheduler({
      adminRegistry: {
        getModelCatalog: async () => ({
          catalogVersion: "t",
          updatedAt: now.toISOString(),
          models: catalog
        }),
        upsertModel: async (record) => {
          catalog = catalog.map((model) =>
            model.id === record.id ? (record as ApprovedModelRecord) : model
          );
          return {
            catalogVersion: "t",
            updatedAt: now.toISOString(),
            models: catalog
          };
        }
      },
      repository: new TierReviewRepository(context.appPool, "private-cloud"),
      listTenants: async () => [context.tenantId],
      profileFor: () => BASELINE_CONTROL_PROFILE,
      governanceTenantOf: () => context.tenantId,
      actorId: "system:mrmf-evaluation",
      logger: silent
    });
  });

  afterAll(async () => {
    await context?.close();
    await other?.close();
  });

  it("opens a periodic review within the lead days, once, and none for one not yet due", async () => {
    const due = await assessedModel(
      BASELINE_CONTROL_PROFILE.tierReview.leadDays - 1
    );
    const notDue = await assessedModel(
      BASELINE_CONTROL_PROFILE.tierReview.leadDays + 30
    );

    const first = await scheduler.runOnce(now);
    const second = await scheduler.runOnce(now);

    expect(first.opened.map((review) => review.modelId)).toContain(due.modelId);
    expect(second.opened.map((review) => review.modelId)).not.toContain(
      due.modelId
    );
    const opened = (await reviews(context)).filter(
      (review) => review.model_id === due.modelId
    );
    expect(opened).toEqual([
      {
        model_id: due.modelId,
        trigger: "SCHEDULED",
        case_type: "TIER_CONFIRMATION",
        priority: "HIGH"
      }
    ]);
    expect(
      (await reviews(context)).some(
        (review) => review.model_id === notDue.modelId
      )
    ).toBe(false);
  });

  it("opens an early review after a severe breach or a material change request since the assessment", async () => {
    const breached = await assessedModel(365);
    const changed = await assessedModel(365);
    await context.adminPool.query(
      `INSERT INTO federis_monitoring_breaches
         (tenant_id, breach_ref, model_id, breach_type, breach_category, severity, threshold_violated, detection_method, created_by)
       VALUES ($1, $2, $3, 'SEVERE_DRIFT', 'MODEL_PERFORMANCE', 'HIGH', 'psi', 'AUTOMATED', 'monitor')`,
      [context.tenantId, `BR-${randomUUID()}`, breached.modelId]
    );
    await context.adminPool.query(
      `INSERT INTO federis_change_requests
         (tenant_id, change_ref, model_id, change_type, change_category, title, description, rationale, requested_by_id, created_by)
       VALUES ($1, $2, $3, 'RETRAINING', 'MATERIAL', 'Retrain', 'Retrained on new data', 'Data refresh', 'dev-1', 'dev-1')`,
      [context.tenantId, `CR-${randomUUID()}`, changed.modelId]
    );

    await scheduler.runOnce(now);
    await scheduler.runOnce(now);
    const opened = await reviews(context);
    expect(
      opened
        .filter((review) => review.model_id === breached.modelId)
        .map((review) => review.trigger)
    ).toEqual(["MONITORING_BREACH"]);
    expect(
      opened
        .filter((review) => review.model_id === changed.modelId)
        .map((review) => review.trigger)
    ).toEqual(["MATERIAL_CHANGE"]);
  });

  it("opens the catalog's annual review for the model it governs", async () => {
    const seeded = await context.seedMrmfModel({
      ownerUserId: "owner-1",
      developerUserId: "dev-1",
      lifecycleState: "ACTIVE"
    });
    catalog.push({
      id: seeded.logicalId,
      mrmf: ModelMrmfMetadataSchema.parse({
        riskTier: "MEDIUM",
        lifecycleState: "ACTIVE",
        annualReviewDueAt: new Date(now.getTime() + DAY_MS).toISOString()
      })
    } as ApprovedModelRecord);

    await scheduler.runOnce(now);
    await scheduler.runOnce(now);
    expect(
      (await reviews(context)).filter(
        (review) => review.model_id === seeded.modelId
      )
    ).toEqual([
      {
        model_id: seeded.modelId,
        trigger: "CATALOG_ANNUAL_REVIEW",
        case_type: "TIER_CONFIRMATION",
        priority: "MEDIUM"
      }
    ]);
  });

  it("records a §33 breach on a catalog model whose report was never acknowledged", async () => {
    catalog.push({
      id: `sla-${randomUUID()}`,
      mrmf: ModelMrmfMetadataSchema.parse({
        riskTier: "HIGH",
        validationReportFinalizedAt: new Date(
          now.getTime() - 400 * DAY_MS
        ).toISOString()
      })
    } as ApprovedModelRecord);
    const outcome = await scheduler.runOnce(now);
    expect(outcome.slaBreachesRecorded).toBeGreaterThanOrEqual(1);
    expect(catalog.at(-1)!.mrmf!.oversightSubmissionSlaBreached).toBe(true);
  });

  it("never opens reviews in another tenant", async () => {
    expect(await reviews(other)).toEqual([]);
  });
});
