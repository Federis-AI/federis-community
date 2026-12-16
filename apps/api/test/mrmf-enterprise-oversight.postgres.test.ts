import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import {
  enterpriseAppetiteOf,
  evaluateEnterpriseRisk
} from "../src/domain/mrmf/policy/index.js";
import { modelScopeOf, type ModelScope } from "../src/domain/mrmf/model-scope.js";
import { countTiers } from "../src/domain/mrmf/model-scope.js";
import { loadModelTiers } from "../src/infrastructure/mrmf-model-tiers.js";
import { EnterpriseOversightRepository } from "../src/infrastructure/repositories/enterprise-oversight-repository.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";
import {
  createMrmfPgContext,
  describeIfPg,
  type MrmfPgContext
} from "./helpers/mrmf-pg.js";

// RBI MRMF §§11-12, 59-63 (F12): aggregate exposure against the published
// appetite, breaches opened once and resolved, near misses and oversight
// effectiveness — tenant by tenant, as the restricted app role.

describeIfPg("MRMF enterprise risk and oversight (PostgreSQL)", () => {
  let context: MrmfPgContext;
  let other: MrmfPgContext;
  let repository: EnterpriseOversightRepository;
  let scope: ModelScope;
  const now = new Date();

  beforeAll(async () => {
    context = createMrmfPgContext("enterprise-a");
    other = createMrmfPgContext("enterprise-b");
    repository = new EnterpriseOversightRepository(
      context.appPool,
      "private-cloud"
    );
    // Three live models relying on one provider: one confirmed HIGH, one
    // with only its catalog tier (MEDIUM), one with no tier anywhere. And a
    // Model Factory request that was never approved, which is not counted.
    const logicalIds: string[] = [];
    for (const tier of ["TIER_2_HIGH", null, null] as const) {
      const model = await context.seedMrmfModel({
        ownerUserId: "owner-1",
        developerUserId: "dev-1",
        lifecycleState: "ACTIVE"
      });
      await context.adminPool.query(
        `INSERT INTO federis_model_dependencies (tenant_id, source_model_id, target_provider_id, dependency_type, created_by)
         VALUES ($1, $2, 'azure-openai', 'PROVIDER', 'owner-1')`,
        [context.tenantId, model.modelId]
      );
      logicalIds.push(model.logicalId);
      if (tier) {
        const framework = randomUUID();
        await context.adminPool.query(
          `INSERT INTO federis_mrmf_framework_versions (id, tenant_id, version_number, name, effective_from, review_due_at, created_by, publication_status)
           VALUES ($1, $2, 1, 'Framework', NOW(), NOW() + INTERVAL '1 year', 'maker', 'DRAFT')`,
          [framework, context.tenantId]
        );
        await context.adminPool.query(
          `INSERT INTO federis_risk_assessments (tenant_id, model_id, assessment_number, policy_version_id, calculated_tier, confirmed_tier,
             confirmed_by_id, confirmed_at, anti_dilution_applied, next_review_due, assessed_at, assessed_by_id)
           VALUES ($1, $2, 1, $3, $4, $4, 'checker', NOW(), FALSE, NOW() + INTERVAL '1 year', NOW(), 'maker')`,
          [context.tenantId, model.modelId, framework, tier]
        );
      }
    }
    const stub = await context.seedMrmfModel({ ownerUserId: "owner-1", lifecycleState: "PROPOSED" });
    scope = modelScopeOf([
      { id: logicalIds[1], approvedBy: "approver-1", mrmf: { riskTier: "MEDIUM" } },
      { id: stub.logicalId, approvedBy: "PENDING_REQUEST_APPROVAL", mrmf: { riskTier: "LOW" } }
    ] as never);
  });

  afterAll(async () => {
    await context?.close();
    await other?.close();
  });

  const publishAppetite = (
    thresholds: Record<string, unknown>,
    version: number
  ) =>
    context.adminPool.query(
      `INSERT INTO federis_risk_appetite_versions
         (tenant_id, version_number, name, thresholds, approved_by_body, approved_at, approval_evidence_ref, approval_evidence_sha256, effective_from, review_due_at, created_by, publication_status)
       VALUES ($1, $2, 'Board appetite', $3, 'Board', NOW(), 'minutes-2026-09', 'sha256:' || repeat('a', 64), NOW() - INTERVAL '1 day', NOW() + INTERVAL '1 year', 'cro', 'PUBLISHED')`,
      [context.tenantId, version, JSON.stringify(thresholds)]
    );

  it("measures every in-scope model by tier (unconfirmed at its catalog tier, CRITICAL without one) and per provider", async () => {
    const exposure = await repository.exposure(context.tenantId, now, scope);
    expect(exposure.modelsByTier).toEqual({
      LOW: 0,
      MEDIUM: 1,
      HIGH: 1,
      CRITICAL: 1
    });
    expect(exposure.unconfirmedByTier).toEqual({ LOW: 0, MEDIUM: 1, HIGH: 0, CRITICAL: 1 });
    expect(exposure.modelsPerProvider).toEqual([
      { key: "provider:azure-openai", models: 3 }
    ]);
    expect(
      (
        await new EnterpriseOversightRepository(
          other.appPool,
          "private-cloud"
        ).exposure(other.tenantId, now, modelScopeOf([]))
      ).modelsPerProvider
    ).toEqual([]);
  });

  it("opens a breach of the published appetite once, and resolves it when the appetite allows the exposure", async () => {
    expect(
      await repository.appetiteThresholds(context.tenantId, now)
    ).toBeNull();
    await publishAppetite({ maxModelsPerProvider: 2 }, 1);
    // The report names the appetite it measures against, not only its id.
    expect(await repository.appetiteThresholds(context.tenantId, now)).toMatchObject({ name: "Board appetite", versionNumber: 1 });
    const sync = async () => {
      const appetite = await repository.appetiteThresholds(
        context.tenantId,
        now
      );
      return repository.syncBreaches(
        context.tenantId,
        evaluateEnterpriseRisk(
          await repository.exposure(context.tenantId, now, scope),
          enterpriseAppetiteOf(appetite!.thresholds)
        ),
        "system:mrmf-evaluation"
      );
    };
    expect(await sync()).toEqual({ opened: 1, resolved: 0 });
    expect(await sync()).toEqual({ opened: 0, resolved: 0 });
    expect(await repository.openBreaches(context.tenantId)).toEqual([
      expect.objectContaining({
        metric: "MODELS_PER_PROVIDER",
        subjectKey: "provider:azure-openai",
        status: "OPEN"
      })
    ]);
    const outbox = await withTenantTransaction(
      context.appPool,
      context.tenantId,
      (client) =>
        client.query<{ n: string }>(
          `SELECT count(*) AS n FROM federis_governance_outbox WHERE event_type = 'ENTERPRISEOVERSIGHT_MUTATED'`
        )
    );
    expect(Number(outbox.rows[0]!.n)).toBe(1);

    await publishAppetite({ maxModelsPerProvider: 5 }, 2);
    expect(await sync()).toEqual({ opened: 0, resolved: 1 });
    expect(await repository.openBreaches(context.tenantId)).toEqual([]);
  });

  it("records near misses and reports oversight effectiveness for the period", async () => {
    await repository.recordNearMiss(
      context.tenantId,
      {
        category: "INCORRECT_OUTPUT",
        severity: "HIGH",
        description: "Reviewer caught a wrong interest rate before sending."
      },
      "reviewer-1"
    );
    const report = await repository.effectiveness(context.tenantId, 30, now);
    expect(report.nearMisses).toEqual({ total: 1, bySeverity: { HIGH: 1 } });
    expect(report.answerReviews).toMatchObject({
      decided: 0,
      overrideRate: null
    });
    expect(
      (
        await new EnterpriseOversightRepository(
          other.appPool,
          "private-cloud"
        ).effectiveness(other.tenantId, 30, now)
      ).nearMisses.total
    ).toBe(0);
  });

  it("the RMCB tier summary and the enterprise exposure count every model at the same tier, AI models only", async () => {
    // A non-AI ledger record (from before the inventory held AI models only) is in neither.
    await context.seedMrmfModel({ ownerUserId: "owner-1", lifecycleState: "ACTIVE", modelType: "SCORECARD" });
    const exposure = await repository.exposure(context.tenantId, now, scope);
    const summary = await withTenantTransaction(context.appPool, context.tenantId, async (client) =>
      countTiers(await loadModelTiers((sql, values) => client.query(sql, values), context.tenantId, scope))
    );
    const asCatalog: Record<string, string> = { TIER_1_CRITICAL: "CRITICAL", TIER_2_HIGH: "HIGH", TIER_3_MEDIUM: "MEDIUM", TIER_4_LOW: "LOW" };
    const fromSummary = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 } as Record<string, number>;
    const unconfirmed = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 } as Record<string, number>;
    for (const row of summary) {
      fromSummary[asCatalog[row.tier]!] = (fromSummary[asCatalog[row.tier]!] ?? 0) + row.count;
      unconfirmed[asCatalog[row.tier]!] = (unconfirmed[asCatalog[row.tier]!] ?? 0) + row.unconfirmed;
    }
    expect(fromSummary).toEqual(exposure.modelsByTier);
    expect(unconfirmed).toEqual(exposure.unconfirmedByTier);
    expect(exposure.modelsByTier).toEqual({ LOW: 0, MEDIUM: 1, HIGH: 1, CRITICAL: 1 });
  });
});
