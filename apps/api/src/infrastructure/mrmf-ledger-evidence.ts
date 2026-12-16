import type { ApprovedModelRecord } from "@federis/contracts";
import type { Pool } from "pg";

import {
  approvalFactsOf,
  approvalStepsOf,
  evidenceKeys,
  riskAssessmentOf,
  validationFactsOf,
  type EvidenceArea,
  type EvidenceOutcome
} from "../domain/mrmf/ledger-evidence.js";
import { composeRiskAssessment } from "../domain/mrmf/risk-assessment.js";
import { getMrmfRuntimeGate } from "./mrmf-runtime-gate.js";
import { EvidenceNotRecordable, LedgerEvidenceRepository } from "./repositories/ledger-evidence-repository.js";

// The governance evidence Control Posture counts, recorded from the facts
// the console's own flows put on a model's record (RBI MRMF §§17-20, 29-35):
// Model Factory approval → a confirmed risk assessment and an approval
// request; the Final Validation Report → a validation case; the RMCB
// oversight approval → the request's RMCB step. Idempotent, so it runs after
// every save of the record and once over the catalog at start.

export type LedgerEvidenceLogger = {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
};

const skipped = (area: EvidenceArea, reason: string): EvidenceOutcome => ({ area, result: "skipped", reason });

/** One area: its outcome, a refusal by the ledger's rules becoming the reason. */
const attempt = async (area: EvidenceArea, write: () => Promise<EvidenceOutcome>): Promise<EvidenceOutcome> => {
  try {
    return await write();
  } catch (error) {
    if (error instanceof EvidenceNotRecordable) return skipped(area, error.reason);
    throw error;
  }
};

export class LedgerEvidenceRecorder {
  private readonly repository: LedgerEvidenceRepository;

  /** `deploymentProfile` only matters without a tenant; every call here names one. */
  constructor(pool: Pool, deploymentProfile: string) {
    this.repository = new LedgerEvidenceRepository(pool, deploymentProfile);
  }

  async record(tenantId: string, model: ApprovedModelRecord): Promise<EvidenceOutcome[]> {
    const ledgerModel = await this.repository.ledgerModel(tenantId, model.id);
    if (!ledgerModel || !model.mrmf) {
      return (["risk", "validation", "approval"] as const).map((area) => skipped(area, "the model has no inventory record"));
    }
    const gate = getMrmfRuntimeGate();
    const profile = gate.viewsFor(tenantId)[0]!.profile;
    const approval = approvalFactsOf(model);
    const validation = validationFactsOf(model);
    const keys = evidenceKeys(model.id, "skip" in approval ? null : approval.approvedAt, "skip" in validation ? null : validation.finalizedAt);
    const outcomes: EvidenceOutcome[] = [];

    let riskAssessmentId: string | null = null;
    if ("skip" in approval) {
      outcomes.push(skipped("risk", approval.skip));
    } else {
      outcomes.push(
        await attempt("risk", async () => {
          const { factors, confirmedTier } = riskAssessmentOf(model, approval);
          const result = await this.repository.recordRiskAssessment(tenantId, {
            model: ledgerModel,
            sourceKey: keys.risk!,
            composed: composeRiskAssessment(factors),
            confirmedTier,
            requesterId: approval.requesterId,
            requestedAt: approval.requestedAt,
            approverId: approval.approverId,
            approvedAt: approval.approvedAt,
            policyVersionId: await this.repository.frameworkInForceAt(tenantId, approval.approvedAt),
            // Model Factory approval always sets the annual review date.
            nextReviewDue: new Date(model.mrmf!.annualReviewDueAt ?? approval.approvedAt)
          });
          riskAssessmentId = result.id;
          if (!result.confirmed) return skipped("risk", `recorded but not confirmed: ${result.unconfirmedReason ?? "the tier floor refused the approved tier"}`);
          return { area: "risk", result: result.created ? "recorded" : "exists" };
        })
      );
    }

    let validationCaseId: string | null = null;
    if ("skip" in validation) {
      outcomes.push(skipped("validation", validation.skip));
    } else {
      outcomes.push(
        await attempt("validation", async () => {
          const result = await this.repository.recordValidationCase(tenantId, {
            model: ledgerModel,
            caseRef: keys.validation!,
            facts: validation,
            requesterId: model.requestedBy?.trim() || null,
            trainedModelTypes: profile.datasetLineageModelTypes
          });
          validationCaseId = result.id;
          return { area: "validation", result: result.created ? "recorded" : "exists" };
        })
      );
    }

    if ("skip" in approval) {
      outcomes.push(skipped("approval", approval.skip));
    } else {
      outcomes.push(
        await attempt("approval", async () => {
          const controls = gate.tierControlsFor(tenantId, model.mrmf!.riskTier);
          const steps = approvalStepsOf(model, approval, controls.requireRmcbApproval);
          const result = await this.repository.recordApprovalRequest(tenantId, {
            model: ledgerModel,
            requestRef: keys.approval!,
            requesterId: approval.requesterId,
            requestedAt: approval.requestedAt,
            justification: `Model Factory approval of ${model.displayName}${model.notes?.length ? `: ${model.notes[model.notes.length - 1]}` : "."}`,
            // The authority in force when this was recorded, and whose roles decided.
            authoritySnapshot: {
              source: "model-factory-approval",
              tier: model.mrmf!.riskTier,
              approvalAuthority: controls.approvalAuthorityRole,
              requireRmcbApproval: controls.requireRmcbApproval,
              steps: steps.map((step) => step.requiredRole)
            },
            steps,
            // An open RMCB step is due with the committee submission (§33).
            openStepDue: new Date(model.mrmf!.oversightSubmissionDueAt ?? approval.approvedAt),
            riskAssessmentId,
            validationCaseId
          });
          if (result.state === "PENDING_APPROVAL") {
            return skipped("approval", "recorded; the RMCB oversight approval the tier requires is not recorded yet");
          }
          if (result.state === "REJECTED") return skipped("approval", "recorded; the RMCB rejected it");
          return { area: "approval", result: result.created ? "recorded" : result.updated ? "updated" : "exists" };
        })
      );
    }
    return outcomes;
  }
}

/**
 * Records evidence for every catalog model once (at start). Never throws:
 * a failure is logged per model, and each skip reason is logged once.
 */
export const recordLedgerEvidenceForCatalog = async (
  recorder: LedgerEvidenceRecorder,
  models: readonly ApprovedModelRecord[],
  tenantOf: (model: ApprovedModelRecord) => string,
  logger: LedgerEvidenceLogger
): Promise<Record<string, number>> => {
  const summary: Record<string, number> = {};
  const reasons = new Set<string>();
  for (const model of models) {
    try {
      for (const outcome of await recorder.record(tenantOf(model), model)) {
        const key = `${outcome.area}.${outcome.result}`;
        summary[key] = (summary[key] ?? 0) + 1;
        if (outcome.result === "skipped" && !reasons.has(`${outcome.area}:${outcome.reason}`)) {
          reasons.add(`${outcome.area}:${outcome.reason}`);
          logger.info({ event: "mrmf.ledger_evidence.not_recorded", area: outcome.area, reason: outcome.reason, modelId: model.id }, "mrmf.ledger_evidence.not_recorded");
        }
      }
    } catch (error) {
      summary.failed = (summary.failed ?? 0) + 1;
      logger.warn({ err: error, modelId: model.id, event: "mrmf.ledger_evidence.failed" }, "mrmf.ledger_evidence.failed");
    }
  }
  logger.info({ event: "mrmf.ledger_evidence.backfill", models: models.length, ...summary }, "mrmf.ledger_evidence.backfill");
  return summary;
};
