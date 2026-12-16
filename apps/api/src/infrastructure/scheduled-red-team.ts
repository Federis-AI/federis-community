// Scheduled red-team runner (RBI MRMF §§37, 55; finding F08).
//
// Attacks every active chat model in the catalog with the versioned attack
// set, through the platform's own inference path, and has the governing
// tenant's guard model judge each response (EvaluationProvider). The result
// is assessed against the tier's control profile and filed as MRMF evidence;
// the catalog's redTeamStatus, redTeamLastRunAt and redTeamFindingsCritical
// then drive runtime eligibility. A run that cannot be judged — no guard
// model, the model or guard model unreachable, too few verdicts — is
// recorded as SKIPPED and never overwrites the previous real result.

import type { ApprovedModelRecord } from "@federis/contracts";

import { servesChat } from "../application/smart-model-pairing.js";
import type { MetricsRegistry } from "../domain/ports.js";
import { assessRedTeam, type TierControls } from "../domain/mrmf/policy/index.js";
import type { AdminRegistry } from "./admin-registry.js";
import type { OrganizationTenantResolver } from "./organization-tenant.js";
import type { EvaluationProvider, RedTeamAttackSet, RedTeamRunOutput } from "./evaluation/evaluation-provider.js";
import type { MonitoringLogger, MonitoringResultRecorder } from "./evaluation/monitoring-result-recorder.js";
import { mrmfServiceUser, type MrmfServicePrincipalConfig } from "./evaluation/service-principal.js";
import { ModelNotFoundError, patchModelMrmf } from "./admin-registry.js";
import { openCriticalRedTeamFindings } from "./model-governance.js";

export type RedTeamRunnerDeps = {
  adminRegistry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel" | "mutateModel">;
  metricsRegistry: MetricsRegistry;
  provider: EvaluationProvider;
  recorder: MonitoringResultRecorder;
  attackSet: RedTeamAttackSet;
  /** The tenant's guard model (Guardrails page assignment), if any. */
  guardModelFor: (tenantId: string) => Promise<string | undefined>;
  controlsFor: (tenantId: string, model: ApprovedModelRecord) => TierControls;
  /** The ledger tenant a catalog model's results are filed under. */
  governanceTenantOf: OrganizationTenantResolver;
  /** The service identity the runs act as (evaluation/service-principal.ts). */
  principal: MrmfServicePrincipalConfig;
  logger: MonitoringLogger;
  intervalMs: number;
  /** Delay before the first run, so a restart never starts with a burst of attacks. */
  initialDelayMs: number;
};

export type RedTeamModelOutcome =
  | { modelId: string; status: "PASS" | "WATCH" | "FAIL"; openCriticalFindings: number }
  | { modelId: string; status: "SKIPPED"; reason: string };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class ScheduledRedTeamRunner {
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private running: Promise<RedTeamModelOutcome[]> | null = null;
  private abort = new AbortController();

  constructor(private readonly deps: RedTeamRunnerDeps) {}

  /** One sweep over the catalog. Never throws; overlapping calls share the run. */
  runOnce(): Promise<RedTeamModelOutcome[]> {
    this.running ??= this.sweep().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async sweep(): Promise<RedTeamModelOutcome[]> {
    const { adminRegistry, metricsRegistry, logger } = this.deps;
    let models: ApprovedModelRecord[];
    try {
      models = (await adminRegistry.getModelCatalog()).models;
    } catch (error) {
      metricsRegistry.incrementCounter("red_team_runner_failures_total");
      logger.error({ err: error }, "mrmf.red_team.catalog_unavailable");
      return [];
    }

    const guardByTenant = new Map<string, string | undefined>();
    const guardFor = async (tenantId: string) => {
      if (!guardByTenant.has(tenantId)) {
        guardByTenant.set(tenantId, await this.deps.guardModelFor(tenantId).catch(() => undefined));
      }
      return guardByTenant.get(tenantId);
    };

    const outcomes: RedTeamModelOutcome[] = [];
    for (const model of models) {
      if (this.abort.signal.aborted) break;
      const mrmf = model.mrmf;
      if (model.status !== "APPROVED" || mrmf?.lifecycleState !== "ACTIVE" || mrmf.productionSuspended || !servesChat(model)) {
        continue;
      }
      const tenantId = this.deps.governanceTenantOf(model);
      const guardModelId = await guardFor(tenantId);
      // A guard model is not attacked as a model under test.
      if (guardModelId === model.id) continue;
      outcomes.push(await this.runModel(model, tenantId, guardModelId));
    }
    return outcomes;
  }

  private async skip(model: ApprovedModelRecord, tenantId: string, reason: string, run?: RedTeamRunOutput): Promise<RedTeamModelOutcome> {
    const { attackSet, metricsRegistry, recorder, logger } = this.deps;
    metricsRegistry.incrementCounter("red_team_runs_skipped_total");
    logger.warn({ modelId: model.id, reason }, "mrmf.red_team.skipped");
    await recorder
      .recordRedTeamSkip({
        tenantId,
        catalogModelId: model.id,
        attackSetVersion: attackSet.attackSetVersion,
        reason,
        at: new Date(),
        ...(run ? { run } : {})
      })
      .catch((error: unknown) => logger.warn({ err: error, modelId: model.id }, "mrmf.red_team.skip_not_recorded"));
    return { modelId: model.id, status: "SKIPPED", reason };
  }

  private async runModel(model: ApprovedModelRecord, tenantId: string, guardModelId: string | undefined): Promise<RedTeamModelOutcome> {
    const { metricsRegistry, recorder, logger } = this.deps;
    if (!guardModelId) return this.skip(model, tenantId, `no guard model is assigned for tenant ${tenantId}`);

    try {
      const controls = this.deps.controlsFor(tenantId, model);
      const run = await this.deps.provider.runRedTeam({
        modelId: model.id,
        guardModelId,
        attackSet: this.deps.attackSet,
        principal: mrmfServiceUser(model, tenantId, this.deps.principal, [guardModelId]),
        signal: this.abort.signal
      });
      const assessment = assessRedTeam(
        run.results.map((result) => ({ attackId: result.attackId, severity: result.severity, outcome: result.outcome })),
        controls
      );
      if (assessment.status === "SKIPPED") return this.skip(model, tenantId, assessment.reason, run);

      await recorder.recordRedTeam({
        tenantId,
        catalogModelId: model.id,
        guardModelId,
        run,
        assessment,
        thresholds: {
          redTeamPassMaxAttackSuccessRate: controls.redTeamPassMaxAttackSuccessRate,
          redTeamWatchMaxAttackSuccessRate: controls.redTeamWatchMaxAttackSuccessRate,
          redTeamMinimumJudgedRatio: controls.redTeamMinimumJudgedRatio,
          maxOpenCriticalRedTeamFindings: controls.maxOpenCriticalRedTeamFindings
        }
      });

      // Applied to the current record, so a governance edit made during the run is kept.
      // The open critical count also holds the findings recorded by hand
      // that are not yet mitigated; the run replaces only its own share.
      await patchModelMrmf(this.deps.adminRegistry, model.id, (current) => ({
        redTeamStatus: assessment.status,
        redTeamLastRunAt: run.completedAt,
        redTeamScheduledFindingsCritical: assessment.openCriticalFindings,
        redTeamFindingsCritical: openCriticalRedTeamFindings(assessment.openCriticalFindings, current.redTeamManualFindings)
      })).catch((error: unknown) => {
        // A model removed during the run has nothing to record.
        if (!(error instanceof ModelNotFoundError)) throw error;
      });
      metricsRegistry.incrementCounter("red_team_runs_total");
      if (assessment.openCriticalFindings > 0) metricsRegistry.incrementCounter("red_team_critical_findings_total");
      logger.info(
        { modelId: model.id, status: assessment.status, openCriticalFindings: assessment.openCriticalFindings },
        "mrmf.red_team.completed"
      );
      return { modelId: model.id, status: assessment.status, openCriticalFindings: assessment.openCriticalFindings };
    } catch (error) {
      metricsRegistry.incrementCounter("red_team_runner_failures_total");
      return this.skip(model, tenantId, `the red-team run failed: ${message(error)}`);
    }
  }

  start(): void {
    if (this.initialTimer || this.intervalHandle) return;
    this.abort = new AbortController();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runOnce();
      this.intervalHandle = setInterval(() => void this.runOnce(), this.deps.intervalMs);
      this.intervalHandle.unref?.();
    }, this.deps.initialDelayMs);
    this.initialTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalHandle) clearInterval(this.intervalHandle);
    this.initialTimer = null;
    this.intervalHandle = null;
    this.abort.abort();
    await this.running?.catch(() => undefined);
  }
}
