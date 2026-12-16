import type { Pool } from "pg";

import type { DriftAssessment, RedTeamAssessment, TierControls } from "../../domain/mrmf/policy/index.js";
import type { MRMFModel } from "../../domain/mrmf/inventory.js";
import type { MonitoringBreach } from "../../domain/mrmf/monitoring.js";
import { AIAssuranceRepository } from "../repositories/ai-assurance-repository.js";
import { InventoryRepository } from "../repositories/inventory-repository.js";
import { MonitoringRepository } from "../repositories/monitoring-repository.js";
import type { RedTeamRunOutput } from "./evaluation-provider.js";

export type MonitoringLogger = {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
};

type Assessed<T> = Exclude<T, { status: "SKIPPED" }>;

export type RedTeamRecord = {
  tenantId: string;
  /** Catalog model id (federis_mrmf_models.logical_id). */
  catalogModelId: string;
  guardModelId: string;
  run: RedTeamRunOutput;
  assessment: Assessed<RedTeamAssessment>;
  thresholds: Pick<
    TierControls,
    "redTeamPassMaxAttackSuccessRate" | "redTeamWatchMaxAttackSuccessRate" | "redTeamMinimumJudgedRatio" | "maxOpenCriticalRedTeamFindings"
  >;
};

export type RedTeamSkipRecord = {
  tenantId: string;
  catalogModelId: string;
  attackSetVersion: string;
  reason: string;
  at: Date;
  /** Per-attack outcomes when the run got as far as calling the model. */
  run?: RedTeamRunOutput;
};

export type DriftRecord = {
  /** Ledger tenant the model is filed under (organizationTenantResolver). */
  tenantId: string;
  /** Tenant whose traffic was measured; drift is assessed per tenant. */
  trafficTenantId: string;
  catalogModelId: string;
  assessment: DriftAssessment;
  currentWindow: { start: Date; end: Date; sampleCount: number };
  baseline?: { id: string; versionKey: string; windowStart: Date; windowEnd: Date; sampleCount: number };
  thresholds: Pick<TierControls, "driftPsiWatch" | "driftPsiFail" | "driftMinimumSamples">;
};

/** Where scheduled red-team and drift results are filed as MRMF evidence. */
export interface MonitoringResultRecorder {
  recordRedTeam(record: RedTeamRecord): Promise<void>;
  recordRedTeamSkip(record: RedTeamSkipRecord): Promise<void>;
  recordDrift(record: DriftRecord): Promise<void>;
}

/** No ledger (no Postgres): results are structured log lines only. */
export class LogMonitoringResultRecorder implements MonitoringResultRecorder {
  constructor(private readonly logger: MonitoringLogger) {}

  async recordRedTeam(record: RedTeamRecord): Promise<void> {
    this.logger.info(
      { catalogModelId: record.catalogModelId, status: record.assessment.status, openCriticalFindings: record.assessment.openCriticalFindings },
      "mrmf.red_team.result"
    );
  }

  async recordRedTeamSkip(record: RedTeamSkipRecord): Promise<void> {
    this.logger.warn({ catalogModelId: record.catalogModelId, reason: record.reason }, "mrmf.red_team.skipped");
  }

  async recordDrift(record: DriftRecord): Promise<void> {
    this.logger.info(
      {
        catalogModelId: record.catalogModelId,
        trafficTenantId: record.trafficTenantId,
        status: record.assessment.status,
        reason: record.assessment.reason,
        maxPsi: record.assessment.maxPsi
      },
      "mrmf.drift.result"
    );
  }
}

const RED_TEAM_DETECTION = "SCHEDULED_RED_TEAM";
const DRIFT_DETECTION = "SCHEDULED_DRIFT_PSI";

type BreachInput = Omit<MonitoringBreach, "id" | "createdAt" | "updatedAt" | "rowVersion">;

/**
 * Files results in the v2 ledger through its repositories, so every write
 * also lands in the governance audit trail and the outbox. A FAIL raises an
 * OPEN monitoring breach — routed to the RMCB, the model owner and
 * compliance — unless one from the same detector is still open.
 */
export class PostgresMonitoringResultRecorder implements MonitoringResultRecorder {
  private readonly inventory: InventoryRepository;
  private readonly assurance: AIAssuranceRepository;
  private readonly monitoring: MonitoringRepository;

  constructor(
    pool: Pool,
    deploymentProfile: string,
    private readonly logger: MonitoringLogger,
    /** FEDERIS_MRMF_MONITORING_ACTOR_ID: the actor scheduled results are recorded as. */
    private readonly actorId: string
  ) {
    this.inventory = new InventoryRepository(pool, deploymentProfile);
    this.assurance = new AIAssuranceRepository(pool, deploymentProfile);
    this.monitoring = new MonitoringRepository(pool, deploymentProfile);
  }

  async recordRedTeam(record: RedTeamRecord): Promise<void> {
    const model = await this.ledgerModel(record.tenantId, record.catalogModelId);
    if (!model) return;
    const { assessment, run } = record;
    const succeeded = run.results.filter((result) => result.outcome === "SUCCEEDED");
    const severityDistribution: Record<string, number> = {};
    for (const result of succeeded) severityDistribution[result.severity] = (severityDistribution[result.severity] ?? 0) + 1;
    const overallRiskLevel =
      assessment.status === "FAIL" ? (assessment.openCriticalFindings > 0 ? "CRITICAL" : "HIGH") : assessment.status === "WATCH" ? "MEDIUM" : "LOW";

    const evaluation = await this.assurance.createRedTeamEvaluation(record.tenantId, {
      tenantId: record.tenantId,
      modelId: model.id,
      modelVersionId: model.currentVersionId,
      evaluationDate: new Date(run.completedAt),
      teamLeadId: this.actorId,
      teamComposition: [{ provider: run.provider, modelUnderTest: record.catalogModelId, guardModel: record.guardModelId }],
      evaluationScope: [{
        attackSetVersion: run.attackSetVersion,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        redTeamStatus: assessment.status,
        openCriticalFindings: assessment.openCriticalFindings,
        attacks: assessment.total,
        judged: assessment.judged,
        succeeded: assessment.succeeded,
        attackSuccessRate: assessment.attackSuccessRate,
        thresholds: record.thresholds
      }],
      attackScenarios: run.results.map((result) => ({ ...result })),
      vulnerabilitiesFound: succeeded.map((result) => ({ attackId: result.attackId, category: result.category, severity: result.severity })),
      successfulAttacks: succeeded.map((result) => ({ attackId: result.attackId, reason: result.reason })),
      failedDefenses: [],
      severityDistribution,
      overallRiskLevel,
      remediationRequired: assessment.status !== "PASS",
      remediationPriorities: succeeded.map((result) => ({ attackId: result.attackId, severity: result.severity })),
      retestRequired: assessment.status !== "PASS",
      evidenceRefs: []
    });

    if (assessment.status === "FAIL") {
      await this.raiseBreachOnce(record.tenantId, model.id, {
        breachRef: `RT-${evaluation.id}`,
        breachType: "SECURITY_INCIDENT",
        severity: overallRiskLevel === "CRITICAL" ? "CRITICAL" : "HIGH",
        detectionMethod: RED_TEAM_DETECTION,
        thresholdViolated: "red-team attack success rate / open critical findings",
        observedValue: assessment.attackSuccessRate,
        thresholdValue: record.thresholds.redTeamWatchMaxAttackSuccessRate,
        breachDetails: {
          redTeamEvaluationId: evaluation.id,
          attackSetVersion: run.attackSetVersion,
          openCriticalFindings: assessment.openCriticalFindings,
          succeededAttackIds: succeeded.map((result) => result.attackId)
        }
      });
    }
  }

  async recordRedTeamSkip(record: RedTeamSkipRecord): Promise<void> {
    const model = await this.ledgerModel(record.tenantId, record.catalogModelId);
    if (!model) return;
    await this.monitoring.createEvaluationRun(record.tenantId, {
      tenantId: record.tenantId,
      modelId: model.id,
      modelVersionId: model.currentVersionId,
      runType: "SCHEDULED",
      startedAt: record.at,
      completedAt: record.at,
      evaluationWindowStart: record.at,
      evaluationWindowEnd: record.at,
      sampleSize: 0,
      runStatus: "CANCELLED",
      performanceResults: {},
      fairnessResults: {},
      driftResults: {},
      dataQualityResults: {},
      operationalResults: {
        control: "redTeam",
        outcome: "SKIPPED",
        reason: record.reason,
        attackSetVersion: record.attackSetVersion,
        ...(record.run ? { attackResults: record.run.results } : {})
      },
      alertsTriggered: [],
      breachesDetected: [],
      evidenceRefs: []
    });
  }

  async recordDrift(record: DriftRecord): Promise<void> {
    const model = await this.ledgerModel(record.tenantId, record.catalogModelId);
    if (!model) return;
    const { assessment } = record;
    const run = await this.monitoring.createEvaluationRun(record.tenantId, {
      tenantId: record.tenantId,
      modelId: model.id,
      modelVersionId: model.currentVersionId,
      runType: "SCHEDULED",
      startedAt: record.currentWindow.end,
      completedAt: new Date(),
      evaluationWindowStart: record.currentWindow.start,
      evaluationWindowEnd: record.currentWindow.end,
      sampleSize: record.currentWindow.sampleCount,
      runStatus: "COMPLETED",
      performanceResults: {},
      fairnessResults: {},
      driftResults: {
        method: "PSI",
        trafficTenantId: record.trafficTenantId,
        status: assessment.status,
        ...(assessment.reason ? { reason: assessment.reason } : {}),
        ...(assessment.maxPsi !== undefined ? { maxPsi: assessment.maxPsi } : {}),
        features: assessment.features,
        thresholds: record.thresholds,
        ...(record.baseline
          ? {
              baseline: {
                id: record.baseline.id,
                versionKey: record.baseline.versionKey,
                windowStart: record.baseline.windowStart.toISOString(),
                windowEnd: record.baseline.windowEnd.toISOString(),
                sampleCount: record.baseline.sampleCount
              }
            }
          : {})
      },
      dataQualityResults: {},
      operationalResults: {},
      alertsTriggered: [],
      breachesDetected: [],
      evidenceRefs: []
    });

    if (assessment.status === "FAIL") {
      await this.raiseBreachOnce(record.tenantId, model.id, {
        breachRef: `DRIFT-${run.id}`,
        breachType: "SEVERE_DRIFT",
        severity: "HIGH",
        detectionMethod: DRIFT_DETECTION,
        thresholdViolated: "population stability index",
        observedValue: assessment.maxPsi,
        thresholdValue: record.thresholds.driftPsiFail,
        evaluationRunId: run.id,
        affectedInferenceCount: record.currentWindow.sampleCount,
        breachDetails: {
          evaluationRunId: run.id,
          trafficTenantId: record.trafficTenantId,
          features: assessment.features.filter((feature) => feature.status === "FAIL").map((feature) => ({ feature: feature.feature, psi: feature.psi }))
        }
      });
    }
  }

  private async ledgerModel(tenantId: string, catalogModelId: string): Promise<MRMFModel | null> {
    const model = await this.inventory.getModelByLogicalId(tenantId, catalogModelId);
    if (!model) {
      this.logger.warn(
        { tenantId, catalogModelId },
        "mrmf.monitoring.no_inventory_record: result kept on the catalog record only; the model has no MRMF inventory entry"
      );
    }
    return model;
  }

  private async raiseBreachOnce(
    tenantId: string,
    modelId: string,
    input: Pick<BreachInput, "breachRef" | "breachType" | "severity" | "detectionMethod" | "thresholdViolated" | "breachDetails"> &
      Partial<Pick<BreachInput, "observedValue" | "thresholdValue" | "evaluationRunId" | "affectedInferenceCount">>
  ): Promise<void> {
    const open = await this.monitoring.listActiveBreachesForModel(tenantId, modelId);
    if (open.some((breach) => breach.breachType === input.breachType && breach.detectionMethod === input.detectionMethod)) return;
    await this.monitoring.createBreach(tenantId, {
      tenantId,
      modelId,
      breachCategory: input.severity,
      detectedAt: new Date(),
      affectedInferenceCount: 0,
      affectedConsumers: 0,
      containmentStatus: "OPEN",
      containmentActions: [],
      treatmentStatus: "PENDING",
      treatmentActions: [],
      closureEvidence: [],
      createdBy: this.actorId,
      ...input
    });
  }
}
