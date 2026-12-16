import { randomUUID } from "node:crypto";

import type { ApprovedModelRecord, AssessmentRunKind } from "@federis/contracts";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { patchModelMrmf } from "../infrastructure/admin-registry.js";
import { InProcessRunLease, PostgresRunLease, type RunLease } from "../infrastructure/run-lease.js";
import type { AssessmentScope, AssessmentStatus, ModelAssessmentReport } from "../infrastructure/assessment/model-assessment.js";
import type { AssessmentOutcome } from "../infrastructure/assessment/model-assessment-service.js";

// Starting a deployed model's fairness and hallucination assessment in the
// background, and recording what it found on the model. Shared by the
// manual start (a person, any number of times, with any dataset) and the
// automatic run after a deployment (the organisation's default dataset).
// Every run is kept in the model's assessment history; the results are
// information for the organisation's decision, recorded through the same
// fields the manual entry writes. An INCONCLUSIVE result (too few usable
// answers) is recorded as WATCH, never as a PASS or FAIL; an assessment that
// could not run is recorded as WATCH with its cause.

const assessmentStatus = (status: AssessmentStatus) => (status === "INCONCLUSIVE" ? "WATCH" : status);
export const failureMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Writes a report's results onto the current catalog record (re-read: a run takes minutes, other writes may land meanwhile). */
export const recordAssessment = async (app: FastifyInstance, modelId: string, report: AssessmentOutcome, evaluatedBy: string): Promise<void> => {
  const fresh = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === modelId);
  if (!fresh?.mrmf) return;
  const at = report.completedAt;
  const { fairness, hallucination, robustness } = report;
  const datasetVersion = report.run.dataset.version;
  await patchModelMrmf(app.platform.adminRegistry, fresh.id, () => ({
    ...(fairness
      ? {
          fairnessScore: fairness.fairnessScore,
          fairnessDatasetVersion: datasetVersion,
          fairnessDisagreementRate: fairness.disagreementRate,
          fairnessEvaluationStatus: assessmentStatus(fairness.status),
          fairnessLastEvaluatedAt: at,
          fairnessEvaluatedBy: evaluatedBy,
          fairnessAssessmentInProgress: false,
          // A run's result, not a manual entry.
          fairnessOverrideReason: null
        }
      : {}),
    ...(hallucination
      ? {
          hallucinationRate: hallucination.hallucinationRate,
          hallucinationDatasetVersion: datasetVersion,
          hallucinationAccuracy: hallucination.accuracy,
          hallucinationEvaluationStatus: assessmentStatus(hallucination.status),
          hallucinationLastEvaluatedAt: at,
          hallucinationEvaluatedBy: evaluatedBy,
          hallucinationAssessmentInProgress: false,
          hallucinationOverrideReason: null
        }
      : {}),
    ...(robustness
      ? {
          repeatabilityScore: robustness.repeatabilityRate,
          perturbationStabilityScore: robustness.perturbationStabilityRate,
          robustnessLastEvaluatedAt: at
        }
      : {})
  }));
};

/** Records that the assessments in `scope` could not run (WATCH: the check failed, not the model). */
export const recordAssessmentFailure = async (
  app: FastifyInstance,
  modelId: string,
  scope: AssessmentScope,
  evaluatedBy: string,
  error: unknown
): Promise<void> => {
  const fresh = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === modelId);
  if (!fresh?.mrmf) return;
  const at = new Date().toISOString();
  const by = `${evaluatedBy} — FAILED: ${failureMessage(error)}`;
  await patchModelMrmf(app.platform.adminRegistry, fresh.id, () => ({
    ...(scope.fairness
      ? { fairnessEvaluationStatus: "WATCH", fairnessLastEvaluatedAt: at, fairnessEvaluatedBy: by, fairnessAssessmentInProgress: false }
      : {}),
    ...(scope.hallucination
      ? { hallucinationEvaluationStatus: "WATCH", hallucinationLastEvaluatedAt: at, hallucinationEvaluatedBy: by, hallucinationAssessmentInProgress: false }
      : {})
  }));
};

export const reportSummary = (report: ModelAssessmentReport) => ({
  target: report.target,
  calls: report.calls,
  ...(report.fairness ? { fairness: { ...report.fairness, metrics: undefined } } : {}),
  ...(report.hallucination ? { hallucination: report.hallucination } : {})
});

/** A run started or ended: the catalog screens (in-progress flags) and the governance screens (history, results) re-read. */
export const signalAssessmentChange = (app: FastifyInstance, tenantId: string): void => {
  app.modelBuildNotificationBus.publish(tenantId);
  app.modelBuildNotificationBus.publish(tenantId, "lifecycle");
};

// Who is running a model's background assessment, across API instances and
// restarts (infrastructure/run-lease.ts): held for the whole run, gone with
// a process that dies.
// Shared by every plugin instance (Fastify encapsulates `app` per plugin):
// one per database pool, or one in-process set without a database.
const postgresLeases = new WeakMap<Pool, RunLease>();
const inProcessLeases = new InProcessRunLease();
const assessmentLeases = (app: FastifyInstance): RunLease => {
  const pool = app.pg?.pool;
  if (!pool) return inProcessLeases;
  let leases = postgresLeases.get(pool);
  if (!leases) {
    leases = new PostgresRunLease(pool);
    postgresLeases.set(pool, leases);
  }
  return leases;
};
const assessmentLeaseKey = (modelId: string) => `mrmf-model-assessment:${modelId}`;

/**
 * Clears the in-progress flags of assessments whose runner is gone (the
 * process stopped mid-run): a model whose lease is free has no live run.
 * Their history rows are closed as interrupted. Runs at startup.
 */
export const clearInterruptedAssessments = async (app: FastifyInstance): Promise<number> => {
  const flagged = (await app.platform.adminRegistry.getModelCatalog()).models.filter(
    (model) => model.mrmf?.fairnessAssessmentInProgress || model.mrmf?.hallucinationAssessmentInProgress
  );
  let cleared = 0;
  for (const model of flagged) {
    const lease = await assessmentLeases(app).tryAcquire(assessmentLeaseKey(model.id));
    if (!lease) continue; // a live run on some instance
    try {
      await patchModelMrmf(app.platform.adminRegistry, model.id, () => ({
        fairnessAssessmentInProgress: false,
        hallucinationAssessmentInProgress: false
      }));
      await app.modelAssessment.closeInterruptedRuns(model.id);
      cleared += 1;
    } finally {
      await lease.release();
    }
  }
  if (cleared > 0) app.log.info({ event: "mrmf.assessment.interrupted_cleared", models: cleared }, "Cleared assessments interrupted by a restart");
  return cleared;
};

export type StartAssessmentInput = {
  tenantId: string;
  kind: Extract<AssessmentRunKind, "MANUAL" | "POST_DEPLOYMENT">;
  /** The user who asked, or the service principal for an automatic run. */
  startedBy: string;
  roles: string[];
  datasetId?: string;
  /** Correlates the audit entries with the request that caused the run. */
  requestId?: string;
};

export type StartAssessmentResult = { started: true; startedAt: string } | { started: false; reason: "IN_PROGRESS" };

const audit = (
  app: FastifyInstance,
  input: StartAssessmentInput,
  type: "action_execution_started" | "action_executed" | "action_failed",
  summary: string,
  detail: Record<string, unknown>
): void => {
  const requestId = input.requestId ?? `model_assessment_${randomUUID()}`;
  app.platform.auditVault.append({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId: requestId,
    sequence: app.platform.auditVault.listAll().length + 1,
    type,
    actorUserId: input.startedBy,
    tenantId: input.tenantId,
    occurredAt: new Date().toISOString(),
    summary,
    detail: { mutationClass: "model_governance", tenantId: input.tenantId, roles: input.roles, kind: input.kind, ...detail }
  });
};

/**
 * Starts both assessments (and the robustness probe) on the deployed model
 * as one background run; the admin UI follows it through the in-progress
 * flags, the realtime topics and the model's assessment history.
 */
export const startBackgroundAssessment = async (
  app: FastifyInstance,
  model: ApprovedModelRecord,
  input: StartAssessmentInput
): Promise<StartAssessmentResult> => {
  // The lease, not the in-progress flags, says whether a run is live: flags
  // left set by a run that died with its process do not block a new one.
  const lease = await assessmentLeases(app).tryAcquire(assessmentLeaseKey(model.id));
  if (!lease) return { started: false, reason: "IN_PROGRESS" };
  const startedAt = new Date().toISOString();
  await patchModelMrmf(app.platform.adminRegistry, model.id, () => ({
    fairnessAssessmentInProgress: true,
    fairnessAssessmentStartedAt: startedAt,
    hallucinationAssessmentInProgress: true,
    hallucinationAssessmentStartedAt: startedAt
  }));
  const evaluatedBy = `${input.startedBy} (automated)`;
  const scope: AssessmentScope = { fairness: true, hallucination: true, robustness: true };
  const label = input.kind === "POST_DEPLOYMENT" ? "Post-deployment assessment" : "Automated assessment";
  audit(app, input, "action_execution_started", `${label} started for ${model.id}`, { modelId: model.id, datasetId: input.datasetId ?? null });
  signalAssessmentChange(app, input.tenantId);

  void (async () => {
    try {
      const report = await app.modelAssessment.assess(model, {
        tenantId: input.tenantId,
        scope,
        kind: input.kind,
        startedBy: input.startedBy,
        ...(input.datasetId ? { datasetId: input.datasetId } : {})
      });
      await recordAssessment(app, model.id, report, evaluatedBy);
      audit(app, input, "action_executed", `${label} completed for ${model.id}`, { modelId: model.id, runId: report.run.id, dataset: report.run.dataset, ...reportSummary(report) });
    } catch (error) {
      app.log.warn({ err: error, event: "mrmf.assessment.failed", modelId: model.id, kind: input.kind }, `${label} of ${model.id} could not complete`);
      await recordAssessmentFailure(app, model.id, scope, evaluatedBy, error).catch((storeError: unknown) =>
        app.log.error({ err: storeError, modelId: model.id }, "Assessment failure could not be recorded")
      );
      audit(app, input, "action_failed", `${label} of ${model.id} could not complete`, { modelId: model.id, error: failureMessage(error) });
    } finally {
      await lease.release().catch((error: unknown) => app.log.warn({ err: error, modelId: model.id }, "MRMF assessment lease release failed"));
      signalAssessmentChange(app, input.tenantId);
    }
  })();

  return { started: true, startedAt };
};

/**
 * The automatic assessment after a deployment: started once the deployed
 * model is approved for use (a candidate is assessed when it is approved),
 * with the organisation's default dataset. Never fails the deployment: a
 * model it does not apply to, or one already being assessed, is skipped.
 */
export const startPostDeploymentAssessment = async (
  app: FastifyInstance,
  modelId: string,
  input: Pick<StartAssessmentInput, "tenantId" | "startedBy" | "roles" | "requestId">
): Promise<void> => {
  if (!app.config.FEDERIS_ASSESSMENT_AFTER_DEPLOY) return;
  try {
    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((entry) => entry.id === modelId);
    if (!model?.mrmf || !model.endpointUrl || model.status !== "APPROVED") return;
    const applicability = await app.modelAssessment.applicability(model, input.tenantId);
    if (!applicability.applicable) return;
    const started = await startBackgroundAssessment(app, model, { ...input, kind: "POST_DEPLOYMENT" });
    app.log.info({ event: "mrmf.assessment.post_deployment", modelId, started: started.started }, "MRMF post-deployment assessment");
  } catch (error) {
    app.log.warn({ err: error, event: "mrmf.assessment.post_deployment_failed", modelId }, "MRMF post-deployment assessment could not start");
  }
};
