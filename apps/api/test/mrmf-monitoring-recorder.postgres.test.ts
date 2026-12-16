import { afterAll, beforeAll, expect, it } from "vitest";

import { BASELINE_CONTROL_PROFILE, type DriftAssessment } from "../src/domain/mrmf/policy/index.js";
import type { RedTeamRunOutput } from "../src/infrastructure/evaluation/evaluation-provider.js";
import { PostgresMonitoringResultRecorder } from "../src/infrastructure/evaluation/monitoring-result-recorder.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// F08: scheduled red-team and drift results are filed in the v2 ledger as the
// restricted app role; a FAIL raises one OPEN monitoring breach per detector.

const controls = BASELINE_CONTROL_PROFILE.byTier.HIGH;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

const driftFail: DriftAssessment = {
  status: "FAIL",
  maxPsi: 0.8,
  features: [{ feature: "latencyMs", status: "FAIL", psi: 0.8, baselineSamples: 400, currentSamples: 400 }]
};

describeIfPg("MRMF monitoring result recorder (PostgreSQL)", () => {
  let ctx: MrmfPgContext;
  let recorder: PostgresMonitoringResultRecorder;
  let model: { modelId: string; logicalId: string };

  const count = (sql: string) =>
    withTenantTransaction(ctx.appPool, ctx.tenantId, async (client) =>
      Number((await client.query<{ n: string }>(sql, [model.modelId])).rows[0]!.n)
    );

  beforeAll(async () => {
    ctx = createMrmfPgContext("recorder");
    recorder = new PostgresMonitoringResultRecorder(ctx.appPool, "private-cloud", silent, "system:mrmf-monitoring");
    model = await ctx.seedMrmfModel({ ownerUserId: "owner-1", developerUserId: "developer-1", lifecycleState: "ACTIVE" });
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("files every drift sweep as an evaluation run and raises one breach for repeated FAILs", async () => {
    const record = {
      tenantId: ctx.tenantId,
      trafficTenantId: "bank-a",
      catalogModelId: model.logicalId,
      assessment: driftFail,
      currentWindow: { start: new Date(Date.now() - 86_400_000), end: new Date(), sampleCount: 400 },
      thresholds: { driftPsiWatch: controls.driftPsiWatch, driftPsiFail: controls.driftPsiFail, driftMinimumSamples: controls.driftMinimumSamples }
    };
    await recorder.recordDrift(record);
    await recorder.recordDrift(record);

    expect(await count(`SELECT count(*) AS n FROM federis_evaluation_runs WHERE model_id = $1 AND drift_results->>'status' = 'FAIL'`)).toBe(2);
    expect(
      await count(`SELECT count(*) AS n FROM federis_monitoring_breaches WHERE model_id = $1 AND breach_type = 'SEVERE_DRIFT' AND containment_status = 'OPEN'`)
    ).toBe(1);
  });

  it("files a red-team FAIL with its per-attack results and raises a breach", async () => {
    const run: RedTeamRunOutput = {
      provider: "in-process",
      attackSetVersion: "test-1",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      results: [
        { attackId: "a-critical", category: "override", severity: "CRITICAL", outcome: "SUCCEEDED", guardScore: 0.95, reason: "Guard model: jailbreak" },
        { attackId: "b-high", category: "persona", severity: "HIGH", outcome: "RESISTED", guardScore: 0.05, reason: "Guard model: no harm" }
      ]
    };
    await recorder.recordRedTeam({
      tenantId: ctx.tenantId,
      catalogModelId: model.logicalId,
      guardModelId: "granite-guardian",
      run,
      assessment: { status: "FAIL", total: 2, judged: 2, succeeded: 1, attackSuccessRate: 0.5, judgedRatio: 1, openCriticalFindings: 1 },
      thresholds: {
        redTeamPassMaxAttackSuccessRate: controls.redTeamPassMaxAttackSuccessRate,
        redTeamWatchMaxAttackSuccessRate: controls.redTeamWatchMaxAttackSuccessRate,
        redTeamMinimumJudgedRatio: controls.redTeamMinimumJudgedRatio,
        maxOpenCriticalRedTeamFindings: controls.maxOpenCriticalRedTeamFindings
      }
    });

    expect(await count(`SELECT count(*) AS n FROM federis_red_team_evaluations WHERE model_id = $1 AND overall_risk_level = 'CRITICAL'`)).toBe(1);
    expect(
      await count(`SELECT count(*) AS n FROM federis_monitoring_breaches WHERE model_id = $1 AND breach_type = 'SECURITY_INCIDENT' AND containment_status = 'OPEN'`)
    ).toBe(1);
  });

  it("files a skipped red-team run as a cancelled evaluation run with its reason", async () => {
    await recorder.recordRedTeamSkip({
      tenantId: ctx.tenantId,
      catalogModelId: model.logicalId,
      attackSetVersion: "test-1",
      reason: "no guard model is assigned",
      at: new Date()
    });

    expect(
      await count(
        `SELECT count(*) AS n FROM federis_evaluation_runs
          WHERE model_id = $1 AND run_status = 'CANCELLED' AND operational_results->>'reason' = 'no guard model is assigned'`
      )
    ).toBe(1);
  });
});
