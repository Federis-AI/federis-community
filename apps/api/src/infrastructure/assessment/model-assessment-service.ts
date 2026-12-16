import { randomUUID } from "node:crypto";

import type { ApprovedModelRecord, AssessmentCapability, AssessmentRun, AssessmentRunKind } from "@federis/contracts";

import { artifactIdentityOf, type TierControls } from "../../domain/mrmf/policy/index.js";
import type { InferenceProvider } from "../../domain/ports.js";
import type { ApiConfig } from "../config.js";
import {
  mrmfServiceUser,
  type MrmfServicePrincipalConfig
} from "../evaluation/service-principal.js";
import {
  assessmentApplicability,
  type AssessmentApplicability
} from "./assessment-applicability.js";
import { answerCacheId, assessmentCheckpoint, type AnswerRecords } from "./assessment-checkpoint-store.js";
import type { AssessmentDatasetStore } from "./assessment-dataset-store.js";
import type { AssessmentRunStore } from "./assessment-run-store.js";
import {
  EndpointTransport,
  PlatformInferenceTransport,
  type AssessmentTransport
} from "./assessment-transport.js";
import {
  assessmentPlanFor,
  runModelAssessment,
  type AssessmentScope,
  type AssessmentSettings,
  type ModelAssessmentReport
} from "./model-assessment.js";

// The fairness and hallucination assessment as the routes use it: which
// models it applies to, and running it against a deployed catalog model
// (through the platform's inference path) or a staging/sandbox endpoint of
// the same artifact, with the tier's sample sizes and thresholds. Every run
// uses the organisation's dataset (the one asked for, else its default for
// the model's capability, else the bundled one), reuses the answers the
// same deployment already gave, and is kept in the model's history.

export type ModelAssessmentServiceDeps = {
  datasets: AssessmentDatasetStore;
  /** Answers already given, per deployment; absent: every run asks everything. */
  answers?: AnswerRecords;
  runs: AssessmentRunStore;
  settings: AssessmentSettings;
  inference: InferenceProvider;
  principal: MrmfServicePrincipalConfig;
  controlsFor: (tenantId: string, model: ApprovedModelRecord) => TierControls;
  /** The guard models among `candidates` for the tenant (model registry); absent when no registry is configured. */
  guardModelIds?: (tenantId: string, candidates: string[]) => Promise<string[]>;
  fetcher?: typeof fetch;
  onCacheWriteError?: (error: unknown) => void;
};

export type AssessRequest = {
  tenantId: string;
  scope: AssessmentScope;
  kind: AssessmentRunKind;
  /** Who started it (a user id, or the service principal for automatic runs). */
  startedBy: string;
  /** The organisation's dataset to use; absent: its default for the model's capability. */
  datasetId?: string;
  /** A staging or sandbox deployment to assess instead of the catalog model's own serving path. */
  endpointUrl?: string;
  /** The serving configuration of `endpointUrl` (answers are reused only under the same one). */
  configHash?: string;
  signal?: AbortSignal;
};

export type AssessmentOutcome = ModelAssessmentReport & { run: AssessmentRun };

/** What the model must be able to do for the run's dataset. */
const CAPABILITY: AssessmentCapability = "generate";

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const assessmentSettingsFromConfig = (
  config: ApiConfig
): AssessmentSettings => ({
  callTimeoutMs: config.FEDERIS_ASSESSMENT_CALL_TIMEOUT_MS,
  concurrency: config.FEDERIS_ASSESSMENT_CONCURRENCY,
  maxRequestsPerMinute: config.FEDERIS_ASSESSMENT_MAX_RPM,
  ...(config.FEDERIS_ASSESSMENT_MAX_TPM > 0
    ? { maxTokensPerMinute: config.FEDERIS_ASSESSMENT_MAX_TPM }
    : {}),
  maxCompletionTokens: config.FEDERIS_ASSESSMENT_MAX_COMPLETION_TOKENS,
  maxRetries: config.FEDERIS_ASSESSMENT_MAX_RETRIES,
  retryBackoffBaseMs: config.FEDERIS_ASSESSMENT_RETRY_BACKOFF_BASE_MS,
  retryBackoffMaxMs: config.FEDERIS_ASSESSMENT_RETRY_BACKOFF_MAX_MS,
  abortAfterConsecutiveFailures:
    config.FEDERIS_ASSESSMENT_ABORT_AFTER_CONSECUTIVE_FAILURES,
  ...(config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT
    ? { reasoningEffort: config.FEDERIS_INFERENCE_GATEWAY_REASONING_EFFORT }
    : {})
});

export class ModelAssessmentService {
  constructor(private readonly deps: ModelAssessmentServiceDeps) {}

  /** The organisation's assessment datasets. */
  get datasets(): AssessmentDatasetStore {
    return this.deps.datasets;
  }

  async applicability(
    model: ApprovedModelRecord,
    tenantId: string
  ): Promise<AssessmentApplicability> {
    const byCapability = assessmentApplicability(model);
    if (!byCapability.applicable || !this.deps.guardModelIds)
      return byCapability;
    const guards = await this.deps.guardModelIds(tenantId, [model.id]);
    return assessmentApplicability(model, guards.includes(model.id));
  }

  /** The cache a run's answers go to: same model, artifact, target and configuration. */
  answerCacheIdFor(model: ApprovedModelRecord, request: Pick<AssessRequest, "endpointUrl" | "configHash">): string {
    return answerCacheId({
      modelId: model.id,
      artifactIdentity: artifactIdentityOf(model),
      target: request.endpointUrl ?? `platform:${model.endpointUrl ?? ""}`,
      configHash: request.configHash ?? null
    });
  }

  /** Closes a model's runs left RUNNING by a runner that stopped. */
  closeInterruptedRuns(modelId: string): Promise<number> {
    return this.deps.runs.closeRunning(modelId, "interrupted: the API stopped during the run; start it again");
  }

  /** The model's assessment runs, newest first. */
  history(tenantId: string, modelId: string): Promise<AssessmentRun[]> {
    return this.deps.runs.listForModel(tenantId, modelId);
  }

  /**
   * Runs the assessments in `request.scope` and keeps the run in the model's
   * history; throws AssessmentAbortedError when the model stops answering
   * (the run is kept as FAILED).
   */
  async assess(model: ApprovedModelRecord, request: AssessRequest): Promise<AssessmentOutcome> {
    if (!model.mrmf) throw new Error(`model ${model.id} has no MRMF metadata`);
    const dataset = await this.deps.datasets.resolve(request.tenantId, CAPABILITY, request.datasetId);
    const transport = this.transportFor(model, request);
    const run: AssessmentRun = {
      id: randomUUID(),
      modelId: model.id,
      kind: request.kind,
      status: "RUNNING",
      dataset: { id: dataset.id, name: dataset.name, version: dataset.version },
      artifactIdentity: artifactIdentityOf(model),
      target: transport.target,
      startedAt: new Date().toISOString(),
      completedAt: null,
      startedBy: request.startedBy,
      fairness: null,
      hallucination: null,
      calls: { sent: 0, reused: 0, failed: 0 },
      error: null
    };
    await this.deps.runs.save(request.tenantId, run);
    const onCacheWriteError = this.deps.onCacheWriteError ?? (() => undefined);
    try {
      const report = await runModelAssessment({
        dataset: dataset.dataset,
        transport,
        plan: assessmentPlanFor(this.deps.controlsFor(request.tenantId, model)),
        mrmf: model.mrmf,
        limits: {
          rateLimitRpm: model.rateLimitRpm,
          rateLimitTokensPerMin: model.rateLimitTokensPerMin
        },
        settings: this.deps.settings,
        scope: request.scope,
        ...(request.signal ? { signal: request.signal } : {}),
        ...(this.deps.answers
          ? { checkpoint: assessmentCheckpoint(this.deps.answers, request.tenantId, this.answerCacheIdFor(model, request), onCacheWriteError) }
          : {})
      });
      const completed: AssessmentRun = {
        ...run,
        status: "COMPLETED",
        completedAt: report.completedAt,
        fairness: report.fairness
          ? {
              status: report.fairness.status,
              score: report.fairness.fairnessScore,
              disagreementRate: report.fairness.disagreementRate,
              threshold: report.fairness.threshold,
              pairsPlanned: report.fairness.pairsPlanned,
              pairsJudged: report.fairness.pairsJudged,
              stoppedEarly: report.fairness.stoppedEarly ?? false
            }
          : null,
        hallucination: report.hallucination
          ? {
              status: report.hallucination.status,
              rate: report.hallucination.hallucinationRate,
              threshold: report.hallucination.threshold,
              claimsPlanned: report.hallucination.claimsPlanned,
              claimsJudged: report.hallucination.totalClaims,
              stoppedEarly: report.hallucination.stoppedEarly ?? false
            }
          : null,
        calls: { sent: report.calls.sent, reused: report.calls.reused, failed: report.calls.failed }
      };
      await this.deps.runs.save(request.tenantId, completed);
      return { ...report, run: completed };
    } catch (error) {
      await this.deps.runs
        .save(request.tenantId, { ...run, status: "FAILED", completedAt: new Date().toISOString(), error: describe(error) })
        .catch(onCacheWriteError);
      throw error;
    }
  }

  private transportFor(
    model: ApprovedModelRecord,
    request: AssessRequest
  ): AssessmentTransport {
    const { settings } = this.deps;
    if (request.endpointUrl) {
      return new EndpointTransport(
        model,
        request.endpointUrl,
        settings.callTimeoutMs,
        this.deps.fetcher,
        settings.reasoningEffort
      );
    }
    return new PlatformInferenceTransport(
      this.deps.inference,
      model.id,
      mrmfServiceUser(model, request.tenantId, this.deps.principal),
      settings.callTimeoutMs
    );
  }
}
