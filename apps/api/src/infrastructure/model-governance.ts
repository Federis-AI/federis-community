import { assessmentApplicability } from "./assessment/assessment-applicability.js";
import {
  ApprovedModelCatalogSchema,
  ApprovedModelRecordSchema,
  type ApprovedModelCatalog,
  type ApprovedModelRecord,
  type ApprovedModelRuntimeTarget,
  type ApprovedModelStatus,
  ModelMrmfMetadataSchema,
  type ModelMrmfMetadata,
  type ModelRiskFactorLevel,
  type ModelRiskTier,
  type Classification,
  type AgentWorkflow,
  type DataConnector,
  type WorkflowPromotionRequest
} from "@federis/contracts";

import {
  artifactIdentityOf,
  evaluateOutputStability,
  evaluatePreProductionValidation,
  type TierControls,
  calculateCompositeTier,
  computeRetainUntil,
  effectiveRetentionYears,
  evaluateAssurance,
  evaluateIndependence,
  evaluatePurge,
  isTierAtLeast,
  toCatalogTier,
  type AssuranceException,
  type AssuranceReason,
  type AssuranceResult,
  type AssuranceStatus,
  type ControlProfile,
  type ControlProfileSource,
  effectiveProviderTransparency,
  evaluateCommitteeSubmission,
  isUnconditionalVendorGap,
  type CommitteeSubmissionStatus,
  outcomeBlocks,
  type AssessmentRequirements,
  vendorDueDiligenceGaps
} from "../domain/mrmf/policy/index.js";
import type { AdminRegistry, ApprovedModelUpsertInput } from "./admin-registry.js";
import { ModelNotFoundError } from "./catalog-errors.js";
import { getMrmfRuntimeGate, type MrmfGateMode } from "./mrmf-runtime-gate.js";

// Three independently-readable states, since APPROVED (governance) does not
// imply RUNNING (deployment) does not imply HEALTHY (operational) — a model
// can be governance-approved but have no live pod, or have a live pod that's
// failing its health probe. Previously folded into one opaque `eligible`
// boolean derived from governance alone, which made "why can't this model
// serve traffic" ambiguous between "not approved" and "approved but down."
export type ModelGovernanceState = "APPROVED" | "NOT_APPROVED";
export type ModelDeploymentState = "UNKNOWN" | "RUNNING" | "NOT_RUNNING";
export type ModelOperationalHealthState = "UNKNOWN" | "HEALTHY" | "DEGRADED" | "DOWN";

export type ModelDeploymentEligibility = {
  /** Computed convenience: governanceState === "APPROVED". Every existing
   * call site (getApprovedModelIds, build-model-registry-module.ts, route
   * registration gates) keys off this alone, unchanged. */
  eligible: boolean;
  reasons: string[];
  requiredRiskTier?: string;
  /** Same signal `eligible` is derived from — governance/MRMF gate only. */
  governanceState: ModelGovernanceState;
  /** Whether a live Deployment/pod exists for this model. "UNKNOWN" unless
   * the caller supplies a live k8s read via the `signals` parameter — this
   * function itself does no I/O. */
  deploymentState: ModelDeploymentState;
  /** Output-health-monitoring signal (see routes/*output-health*). "UNKNOWN"
   * unless the caller supplies it via `signals`. */
  operationalHealthState: ModelOperationalHealthState;
  /** Findings that do not change eligibility (e.g. the §33 committee SLA). */
  warnings?: string[];
  /** FEDERIS_MRMF_GATE_MODE=shadow: denials from the MRMF assurance/oversight
   * rules that are logged and reported instead of enforced. */
  shadowDenials?: string[];
  /** Assurance failures waived by an active, unexpired exception. */
  waivedControls?: AssuranceReason[];
  /** The control profile the MRMF rules were evaluated against. */
  controlProfile?: { source: ControlProfileSource; approved: boolean };
};

/**
 * Optional inputs for evaluateModelDeploymentEligibility. Omitted fields come
 * from the process-wide runtime gate (mrmf-runtime-gate.ts), which caches the
 * tenant's published profile and exceptions so this function stays I/O-free.
 */
export type ModelEligibilityContext = {
  tenantId?: string;
  gateMode?: MrmfGateMode;
  /** Explicit governance, used instead of the runtime cache. */
  profile?: ControlProfile;
  exceptions?: readonly AssuranceException[];
  now?: Date;
};

type MlflowTag = {
  key?: unknown;
  value?: unknown;
};

type MlflowModelVersion = {
  name?: unknown;
  version?: unknown;
  current_stage?: unknown;
  source?: unknown;
  last_updated_timestamp?: unknown;
  tags?: unknown;
};

type MlflowSearchResponse = {
  model_versions?: unknown;
};

export interface ModelGovernanceProvider {
  getModelCatalog(): Promise<ApprovedModelCatalog>;
  upsertModel(
    model: ApprovedModelUpsertInput
  ): Promise<ApprovedModelCatalog>;
}

// Tier rules live in the MRMF policy kernel; these exports keep their
// signatures for the existing catalog call sites.
export const calculateMrmfRiskTier = (
  mrmf: Pick<ModelMrmfMetadata, "materiality" | "complexity" | "autonomy"> & {
    reliance?: ModelRiskFactorLevel;
  }
): ModelRiskTier =>
  calculateCompositeTier({
    materiality: mrmf.materiality,
    complexity: mrmf.complexity,
    autonomy: mrmf.autonomy,
    ...(mrmf.reliance === undefined ? {} : { reliance: mrmf.reliance })
  }).tier;

export const isRiskTierAtLeast = (
  actual: ModelRiskTier,
  minimum: ModelRiskTier
): boolean => isTierAtLeast(actual, minimum);

export type SegregationOfDutiesResult = {
  valid: boolean;
  conflicts: string[];
};

export const evaluateSegregationOfDuties = (
  mrmf: ModelMrmfMetadata
): SegregationOfDutiesResult => {
  const conflicts: string[] = [];

  const dev = mrmf.developerId ?? mrmf.modelDeveloper;
  const val = mrmf.validatorId ?? mrmf.independentValidator;
  const app = mrmf.approverId ?? mrmf.approver;

  const isAssigned = (v: string | null | undefined) =>
    v && v !== "Unassigned" && v !== "Unspecified";

  if (isAssigned(dev) && isAssigned(val) && dev === val) {
    conflicts.push(`Model developer (${dev}) cannot be the independent validator.`);
  }

  if (isAssigned(val) && isAssigned(app) && val === app) {
    conflicts.push(`Independent validator (${val}) cannot be the final approver.`);
  }

  if (isAssigned(dev) && isAssigned(app) && dev === app) {
    conflicts.push(`Model developer (${dev}) cannot self-approve the model.`);
  }

  // A model risk validation (fairness/hallucination benchmark) is meant to
  // be independent evidence the RMCB then reviews — an RMCB admin who
  // submitted that evidence and then also signed the oversight approval on
  // the same model is grading their own work, defeating the point of a
  // separate sign-off. Found while auditing role gates on the fairness/
  // hallucination-benchmark endpoints (they previously allowed RMCB_ADMIN
  // to write validation results at all).
  const oversightSigner = mrmf.oversightApprovedBy;
  if (
    isAssigned(oversightSigner) &&
    isAssigned(mrmf.fairnessEvaluatedBy) &&
    oversightSigner === mrmf.fairnessEvaluatedBy
  ) {
    conflicts.push(
      `Oversight approver (${oversightSigner}) cannot be the same person who submitted the fairness evaluation.`
    );
  }
  if (
    isAssigned(oversightSigner) &&
    isAssigned(mrmf.hallucinationEvaluatedBy) &&
    oversightSigner === mrmf.hallucinationEvaluatedBy
  ) {
    conflicts.push(
      `Oversight approver (${oversightSigner}) cannot be the same person who submitted the hallucination benchmark.`
    );
  }

  return {
    valid: conflicts.length === 0,
    conflicts
  };
};

// Explainability has a score but no status. It is PASS/FAIL only against the
// threshold set for this model (PATCH .../explainability-threshold or an
// EXPLAINABILITY_THRESHOLD exception); a score with no threshold is WATCH,
// never PASS, so a profile that requires PASS still blocks it.
const explainabilityStatus = (mrmf: ModelMrmfMetadata): AssuranceStatus => {
  if (mrmf.explainabilityScore === null || mrmf.explainabilityScore === undefined) return "NOT_ASSESSED";
  const threshold = mrmf.explainabilityThresholdOverride;
  if (threshold === null || threshold === undefined) return "WATCH";
  return mrmf.explainabilityScore >= threshold ? "PASS" : "FAIL";
};

/** §36: production scores against those the model was validated with before production. */
const stabilityStatus = (mrmf: ModelMrmfMetadata, controls: TierControls): AssuranceStatus =>
  evaluateOutputStability({
    preProduction: mrmf.preProductionValidation,
    production: {
      fairnessScore: mrmf.fairnessScore,
      fairnessDatasetVersion: mrmf.fairnessDatasetVersion,
      hallucinationRate: mrmf.hallucinationRate,
      hallucinationDatasetVersion: mrmf.hallucinationDatasetVersion
    },
    tolerance: controls.stabilityTolerance
  }).status;

/** §54 robustness: both probe rates at or above the tier's minimum; unmeasured is NOT_ASSESSED. */
const robustnessStatus = (mrmf: ModelMrmfMetadata, controls: TierControls): AssuranceStatus => {
  const rates = [mrmf.repeatabilityScore, mrmf.perturbationStabilityScore];
  if (rates.some((rate) => rate === null || rate === undefined)) return "NOT_ASSESSED";
  return rates.every((rate) => rate! >= controls.robustnessMinimumRate) ? "PASS" : "FAIL";
};

const assuranceResults = (mrmf: ModelMrmfMetadata, controls: TierControls): AssuranceResult[] => [
  { control: "fairness", status: mrmf.fairnessEvaluationStatus },
  { control: "hallucination", status: mrmf.hallucinationEvaluationStatus },
  { control: "outOfSample", status: mrmf.oosEvaluationStatus },
  { control: "redTeam", status: mrmf.redTeamStatus, openCriticalFindings: mrmf.redTeamFindingsCritical },
  { control: "explainability", status: explainabilityStatus(mrmf) },
  { control: "drift", status: mrmf.driftStatus },
  { control: "stability", status: stabilityStatus(mrmf, controls) },
  { control: "robustness", status: robustnessStatus(mrmf, controls) }
];

type MrmfRuleOutcome = { denials: string[]; waived: AssuranceReason[] };

const TEXT_ASSESSMENT_CONTROLS = ["fairness", "hallucination", "stability", "robustness"] as const;



/**
 * The MRMF rules this plan added to runtime eligibility (F06): RMCB oversight
 * and an assigned validator for HIGH/CRITICAL, and assurance results per the
 * tier's control profile. They run under FEDERIS_MRMF_GATE_MODE.
 */
const evaluateMrmfRuntimeRules = (
  model: ApprovedModelRecord,
  mrmf: ModelMrmfMetadata,
  profile: ControlProfile,
  exceptions: readonly AssuranceException[],
  now: Date
): MrmfRuleOutcome => {
  const denials: string[] = [];
  const tier = toCatalogTier(mrmf.riskTier);
  const controls = profile.byTier[tier];

  if (isTierAtLeast(tier, "HIGH")) {
    // Statuses other than APPROVED/NOT_REQUIRED already block below; this
    // closes NOT_REQUIRED, the default every record starts with.
    if (controls.requireRmcbApproval && mrmf.oversightApprovalStatus === "NOT_REQUIRED") {
      denials.push(
        `RBI MRMF §12: ${tier} model requires RMCB oversight approval; oversightApprovalStatus is NOT_REQUIRED.`
      );
    }
    const independence = evaluateIndependence({
      validatorId: mrmf.validatorId ?? mrmf.independentValidator,
      ownerId: mrmf.businessOwner,
      developerIds: [mrmf.developerId ?? mrmf.modelDeveloper]
    });
    if (controls.requireIndependentValidator && independence.unassigned.includes("validator")) {
      denials.push(`RBI MRMF §§29-32: ${tier} model has no independent validator assigned.`);
    }
  }

  // Fairness and hallucination (and §36 stability, which compares their
  // scores) only measure models that answer in text; pre-production
  // validation here is that assessment run on staging, so it applies to the
  // same models (assessment/assessment-applicability.ts).
  const assessable = assessmentApplicability(model).applicable;

  // §§29-31: independently validated on staging/sandbox, bound to this artifact.
  denials.push(
    ...evaluatePreProductionValidation({
      required: controls.requirePreProductionValidation && assessable,
      validation: mrmf.preProductionValidation,
      currentArtifactIdentity: artifactIdentityOf(model),
      requirements: { fairness: controls.fairness, hallucination: controls.hallucination }
    }).map((reason) => `RBI MRMF §§29-31: ${reason}.`)
  );

  // §§47-48: the review must be current and the supervisor able to audit.
  denials.push(
    ...vendorDueDiligenceGaps(mrmf, profile.vendorDueDiligence, now)
      .filter((gap) => !isUnconditionalVendorGap(gap))
      .map((gap) => `RBI MRMF §§47-48: ${gap.message}.`)
  );

  // §51: a provider that discloses too little cannot have explainability relaxed.
  const transparency = effectiveProviderTransparency(mrmf, profile.vendorDueDiligence);
  const assurance = evaluateAssurance({
    tier,
    profile,
    results: assuranceResults(mrmf, controls),
    activeExceptions: exceptions,
    now,
    ...(assessable ? {} : { notApplicable: TEXT_ASSESSMENT_CONTROLS }),
    ...(transparency === "ADEQUATE"
      ? {}
      : { floors: { explainability: profile.vendorDueDiligence.explainabilityFloorByTransparency[transparency] } })
  });
  denials.push(...assurance.blocking.map((reason) => `RBI MRMF §§49-56: ${reason.message}.`));
  return { denials, waived: assurance.waived };
};

export const evaluateModelDeploymentEligibility = (
  model: ApprovedModelRecord,
  signals?: { deploymentState?: ModelDeploymentState; operationalHealthState?: ModelOperationalHealthState },
  context?: ModelEligibilityContext
): ModelDeploymentEligibility => {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const mrmf = model.mrmf;
  const deploymentState = signals?.deploymentState ?? "UNKNOWN";
  const operationalHealthState = signals?.operationalHealthState ?? "UNKNOWN";

  if (model.status !== "APPROVED") {
    reasons.push(`Model catalog status is ${model.status}, not APPROVED.`);
  }

  if (!mrmf) {
    reasons.push("Model is missing RBI MRMF lifecycle metadata.");
    return { eligible: false, reasons, governanceState: "NOT_APPROVED", deploymentState, operationalHealthState };
  }

  if (mrmf.lifecycleState !== "ACTIVE") {
    reasons.push(`Model lifecycle state is ${mrmf.lifecycleState}, not ACTIVE.`);
  }

  if (mrmf.productionSuspended) {
    reasons.push("Model production route is suspended by governance kill switch.");
  }

  // The tier kernel throws on an unknown level; a malformed record is
  // ineligible with a reason, never a crashed request.
  let requiredRiskTier: ModelRiskTier | undefined;
  try {
    requiredRiskTier = calculateMrmfRiskTier(mrmf);
    if (!isRiskTierAtLeast(mrmf.riskTier, requiredRiskTier)) {
      reasons.push(
        `Risk tier ${mrmf.riskTier} is below calculated minimum ${requiredRiskTier}; anti-dilution rule failed.`
      );
    }
  } catch (error) {
    reasons.push(`RBI MRMF risk tier could not be evaluated: ${error instanceof Error ? error.message : String(error)}.`);
  }

  // RBI MRM §29-35: Segregation of duties for HIGH/CRITICAL models
  if (mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL") {
    const sod = evaluateSegregationOfDuties(mrmf);
    if (!sod.valid) {
      reasons.push(...sod.conflicts.map((c) => `RBI MRM §29: ${c}`));
    }
  }

  if (
    (mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL") &&
    mrmf.oversightApprovalStatus !== "APPROVED" &&
    mrmf.oversightApprovalStatus !== "NOT_REQUIRED"
  ) {
    reasons.push(`Oversight committee approval status is ${mrmf.oversightApprovalStatus}.`);
  }

  const gate = getMrmfRuntimeGate();
  const now = context?.now ?? new Date();
  // §§47-48: an accepted vendor due-diligence review, audit rights and an
  // exit strategy have always been required of a third-party model; the
  // review's expiry and the supervisor's audit rights are MRMF rules below.
  const vendorPolicy = (context?.profile ?? gate.baselineProfile()).vendorDueDiligence;
  const vendorGaps = vendorDueDiligenceGaps(mrmf, vendorPolicy, now).filter(isUnconditionalVendorGap);
  if (vendorGaps.length > 0) {
    reasons.push(`RBI MRMF §§47-48: third-party model ${vendorGaps.map((gap) => gap.message).join("; ")}.`);
  }

  if (mrmf.autoUpdateGuardrailStatus === "FAIL") {
    reasons.push("Automatic update guardrail status is FAIL.");
  }

  // P2 §42 — block deployment when a material change is pending re-validation
  if (mrmf.materialChangePendingRevalidation) {
    reasons.push(
      "RBI MRM §42: a material change is pending re-validation and re-approval before this model can be deployed."
    );
  }

  // §33: the committee submission SLA is a timeliness finding for the
  // oversight register, not a runtime control; it warns and never blocks.
  if (mrmf.oversightSubmissionSlaBreached) {
    warnings.push(
      "RBI MRM §33: the validation report was not placed before the oversight committee within the required period."
    );
  }

  // §§12, 29-32, 49-56: the MRMF rules added by F06 (RMCB oversight,
  // validator assignment, and fairness, hallucination, out-of-sample,
  // red-team, explainability and drift results per the tier's control
  // profile). They block in enforce mode and are reported in shadow mode.
  const gateMode = context?.gateMode ?? gate.mode;
  const views =
    context?.profile || context?.exceptions
      ? [{ profile: context.profile ?? gate.baselineProfile(), exceptionsByModel: new Map([[model.id, context.exceptions ?? []]]) }]
      : gate.viewsFor(context?.tenantId);
  const denials = new Set<string>();
  const waivedControls: AssuranceReason[] = [];
  try {
    for (const view of views) {
      const outcome = evaluateMrmfRuntimeRules(model, mrmf, view.profile, view.exceptionsByModel.get(model.id) ?? [], now);
      outcome.denials.forEach((denial) => denials.add(denial));
      waivedControls.push(...outcome.waived);
    }
  } catch (error) {
    // Unparseable governance data is ineligible in both modes: shadow mode
    // only softens rules that could be evaluated.
    reasons.push(
      `RBI MRMF governance data could not be evaluated: ${error instanceof Error ? error.message : String(error)}.`
    );
  }
  const shadowDenials: string[] = [];
  if (gateMode === "enforce") {
    reasons.push(...denials);
  } else {
    shadowDenials.push(...denials);
    if (!context?.gateMode) gate.reportShadowDenial(model.id, shadowDenials);
  }
  // With several governing tenants the strictest profile is the one in force;
  // report it as unapproved when any view is.
  const controlProfile = {
    source: views.find((view) => !view.profile.approved)?.profile.source ?? views[0]!.profile.source,
    approved: views.every((view) => view.profile.approved)
  };

  const eligible = reasons.length === 0;
  return {
    eligible,
    reasons,
    ...(requiredRiskTier ? { requiredRiskTier } : {}),
    governanceState: eligible ? "APPROVED" : "NOT_APPROVED",
    deploymentState,
    operationalHealthState,
    warnings,
    shadowDenials,
    waivedControls,
    controlProfile
  };
};

// ── P2 §23 — 10-year archival retention on decommission ───────────────────
//
// The rules live in the MRMF kernel (domain/mrmf/policy/retention.ts); this
// is the catalog-record adapter. profileMinimumYears defaults to the
// baseline profile until the tenant control-profile provider supplies the
// published one.

/** Retention minimum under the active policy data (bundled or the deployment's). */
const activeRetentionYears = (): number => getMrmfRuntimeGate().baselineProfile().retentionMinimumYears;

export type DecommissionResult = {
  decommissionedAt: string;
  /** null while the model is still retained as a backup/benchmark. */
  archivalRetainUntil: string | null;
  retentionYears: number;
  updatedMrmf: ModelMrmfMetadata;
};

export const catalogRetentionYears = (
  mrmf: ModelMrmfMetadata,
  profileMinimumYears: number = activeRetentionYears()
): number =>
  effectiveRetentionYears({
    profileMinimumYears,
    legalMinimumYears: mrmf.legalRetentionYears,
    modelRetentionYears: mrmf.archivalRetentionYears
  });

/**
 * Recomputes archivalRetainUntil for a decommissioned model from its anchors.
 * Never moves an established date earlier; null means retention has not
 * started (still a backup/benchmark). A legacy record with no decommission
 * date is left unchanged.
 */
export const refreshArchivalRetainUntil = (
  mrmf: ModelMrmfMetadata,
  profileMinimumYears: number = activeRetentionYears()
): ModelMrmfMetadata => {
  if (mrmf.lifecycleState !== "DECOMMISSIONED" || !mrmf.decommissionedAt) return mrmf;
  const computed = computeRetainUntil({
    decommissionedAt: mrmf.decommissionedAt,
    backupReferenceEndedAt: mrmf.backupReferenceEndedAt,
    retainedAsBackupReference: mrmf.retainedAsBackupReference,
    legalMinimumYears: mrmf.legalRetentionYears,
    modelRetentionYears: mrmf.archivalRetentionYears,
    profileMinimumYears
  });
  if (!computed) return { ...mrmf, archivalRetainUntil: null };
  const stored = mrmf.archivalRetainUntil ? new Date(mrmf.archivalRetainUntil) : null;
  const retainUntil = stored && !Number.isNaN(stored.getTime()) && stored > computed ? stored : computed;
  return { ...mrmf, archivalRetainUntil: retainUntil.toISOString() };
};

export const applyDecommission = (
  mrmf: ModelMrmfMetadata,
  asOf: Date = new Date(),
  options: { retainedAsBackupReference?: boolean; profileMinimumYears?: number } = {}
): DecommissionResult => {
  const decommissionedAt = asOf.toISOString();
  const updatedMrmf = refreshArchivalRetainUntil(
    {
      ...mrmf,
      lifecycleState: "DECOMMISSIONED",
      decommissionedAt,
      // Any retain-until already on record is kept: the refresh below only
      // ever moves it later, so a repeat decommission cannot shorten it.
      retainedAsBackupReference: options.retainedAsBackupReference ?? false,
      backupReferenceEndedAt: null,
      productionSuspended: true
    },
    options.profileMinimumYears
  );

  return {
    decommissionedAt,
    archivalRetainUntil: updatedMrmf.archivalRetainUntil,
    retentionYears: catalogRetentionYears(updatedMrmf, options.profileMinimumYears),
    updatedMrmf
  };
};

// Fields only their own governed processes may set: retention (decommission
// and retention endpoints), the pre-production validation (its endpoint) and
// the drift monitor's assessment time. The generic model edit keeps the
// stored values, so it can neither shorten retention, clear a legal hold nor
// fabricate validation evidence.
const GOVERNED_EVIDENCE_FIELDS = [
  "fairnessEvaluationStatus",
  "fairnessScore",
  "fairnessDatasetVersion",
  "fairnessDisagreementRate",
  "fairnessLastEvaluatedAt",
  "fairnessEvaluatedBy",
  "fairnessAssessmentInProgress",
  "fairnessAssessmentStartedAt",
  "hallucinationEvaluationStatus",
  "hallucinationRate",
  "hallucinationDatasetVersion",
  "hallucinationAccuracy",
  "hallucinationLastEvaluatedAt",
  "hallucinationEvaluatedBy",
  "hallucinationAssessmentInProgress",
  "hallucinationAssessmentStartedAt",
  "explainabilityScore",
  "xaiMethods",
  "redTeamStatus",
  "redTeamLastRunAt",
  "redTeamFindingsCritical",
  "driftStatus",
  "oosEvaluationStatus",
  "oosLastEvaluatedAt",
  "oosAccuracyDelta",
  "stressTestLastPerformedAt",
  "stressTestPerformedBy",
  "stressTestOutcome",
  "stressTestHistory",
  "fairnessOverrideReason",
  "hallucinationOverrideReason",
  "redTeamScheduledFindingsCritical",
  "redTeamManualFindings",
  "pendingDecommission",
  "mrmfDataValidated",
  "mrmfDataValidatedBy",
  "mrmfDataValidatedAt",
  "validationReportFinalizedAt",
  "validationReportPassed",
  "validationReportSummary",
  "annualReviewDueAt",
  "oversightApprovalStatus",
  "oversightApprovedBy",
  "oversightApprovedAt",
  "oversightApprovalNote",
  "humanOverrideRatePercent",
  "bcmFallbackModelId",
  "bcmManualProcedureRef",
  "bcmLastTestedAt",
  "explainabilityThresholdOverride",
  "automationBiasReviewThreshold",
  "productionSuspended"
] as const satisfies ReadonlyArray<keyof ModelMrmfMetadata>;

/** The stored values of GOVERNED_EVIDENCE_FIELDS, or the schema's unassessed defaults for a new model. */
const governedEvidence = (stored: ModelMrmfMetadata | undefined): Pick<ModelMrmfMetadata, (typeof GOVERNED_EVIDENCE_FIELDS)[number]> => {
  const source = stored ?? ModelMrmfMetadataSchema.parse({});
  return Object.fromEntries(GOVERNED_EVIDENCE_FIELDS.map((field) => [field, source[field]])) as Pick<
    ModelMrmfMetadata,
    (typeof GOVERNED_EVIDENCE_FIELDS)[number]
  >;
};

export const keepControlledGovernanceFields = (
  stored: ModelMrmfMetadata | undefined,
  incoming: ModelMrmfMetadata,
  profileMinimumYears: number = activeRetentionYears()
): ModelMrmfMetadata => {
  const kept: ModelMrmfMetadata = {
    ...incoming,
    decommissionedAt: stored?.decommissionedAt ?? null,
    archivalRetainUntil: stored?.archivalRetainUntil ?? null,
    retainedAsBackupReference: stored?.retainedAsBackupReference ?? false,
    backupReferenceEndedAt: stored?.backupReferenceEndedAt ?? null,
    legalHold: stored?.legalHold ?? null,
    preProductionValidation: stored?.preProductionValidation ?? null,
    driftLastAssessedAt: stored?.driftLastAssessedAt ?? null,
    // §54 robustness: set only by the automated assessment.
    repeatabilityScore: stored?.repeatabilityScore ?? null,
    perturbationStabilityScore: stored?.perturbationStabilityScore ?? null,
    robustnessLastEvaluatedAt: stored?.robustnessLastEvaluatedAt ?? null,
    // §§33, 41-42: set only by their own endpoints and the review scheduler.
    oversightSubmittedAt: stored?.oversightSubmittedAt ?? null,
    oversightSubmissionAckRef: stored?.oversightSubmissionAckRef ?? null,
    oversightSubmissionAckAt: stored?.oversightSubmissionAckAt ?? null,
    oversightSubmissionSlaBreached: stored?.oversightSubmissionSlaBreached ?? false,
    materialChangePendingRevalidation: stored?.materialChangePendingRevalidation ?? false,
    lastMaterialChangeAt: stored?.lastMaterialChangeAt ?? null,
    // §§47-51: set only by the independent vendor due-diligence review.
    vendorDueDiligenceStatus: stored?.vendorDueDiligenceStatus ?? "NOT_ASSESSED",
    contractualAuditRights: stored?.contractualAuditRights ?? false,
    supervisorAuditRights: stored?.supervisorAuditRights ?? false,
    exitStrategyDocumented: stored?.exitStrategyDocumented ?? false,
    vendorDueDiligenceReviewedBy: stored?.vendorDueDiligenceReviewedBy ?? null,
    vendorDueDiligenceReviewedAt: stored?.vendorDueDiligenceReviewedAt ?? null,
    vendorDueDiligenceExpiresAt: stored?.vendorDueDiligenceExpiresAt ?? null,
    providerTransparency: stored?.providerTransparency ?? null,
    // Validation, monitoring and oversight evidence: recorded only by the
    // governed endpoint or job that measures or decides it (fairness,
    // hallucination, explainability, red team, drift, out-of-sample and
    // stress tests, data validation, validation report, committee approval,
    // board appetite, human-override sampling, BCM plan, kill switch), never
    // asserted through the generic edit. A new model starts unassessed.
    ...governedEvidence(stored)
  };
  // Retention-year settings may still be raised here; recompute so the
  // stored date reflects them.
  return refreshArchivalRetainUntil(kept, profileMinimumYears);
};

export const isWithinArchivalRetention = (
  mrmf: ModelMrmfMetadata,
  asOf: Date = new Date()
): boolean => {
  if (!mrmf.archivalRetainUntil) return false;
  return asOf < new Date(mrmf.archivalRetainUntil);
};

// ── Step 10 — retention purge-guard ───────────────────────────────────────
//
// RBI MRMF 2026 §21–24: a decommissioned model's record and documentation
// stay until retention has elapsed and no legal hold is active. Both the
// purge route and AdminRegistry.deleteModel call this before any deletion.
export type PurgeEligibility = {
  allowed: boolean;
  reason: string | null;
};

export const evaluatePurgeEligibility = (
  mrmf: ModelMrmfMetadata | undefined,
  asOf: Date = new Date(),
  profileMinimumYears: number = activeRetentionYears()
): PurgeEligibility => {
  const decision = evaluatePurge({ mrmf, now: asOf, profileMinimumYears });
  return { allowed: decision.allowed, reason: decision.reason };
};

// ── Oversight committee submission SLA (§33) ─────────────────────────────
// Findings reach the committee within the profile's validationReportCommitteeMonths
// (never more than the regulatory parameter) of the validation report, in
// calendar months, met only by a submission the committee acknowledged in
// time (domain/mrmf/policy/committee-submission.ts).

export type OversightSlaStatus = {
  slaApplicable: boolean;
  status: CommitteeSubmissionStatus;
  slaDeadline: string | null;
  breached: boolean;
  daysOverdue: number | null;
  daysRemaining: number | null;
};

export const evaluateOversightSubmissionSla = (
  mrmf: ModelMrmfMetadata,
  asOf: Date = new Date(),
  committeeMonths: number = getMrmfRuntimeGate().baselineProfile().validationReportCommitteeMonths
): OversightSlaStatus => {
  const assessment = evaluateCommitteeSubmission(
    {
      validationCompletedAt: mrmf.validationReportFinalizedAt,
      submittedAt: mrmf.oversightSubmittedAt,
      acknowledgedAt: mrmf.oversightSubmissionAckAt
    },
    committeeMonths,
    asOf
  );
  return {
    slaApplicable: assessment.status !== "NOT_APPLICABLE",
    status: assessment.status,
    slaDeadline: assessment.deadline?.toISOString() ?? null,
    breached: assessment.breached,
    daysOverdue: assessment.daysOverdue,
    daysRemaining: assessment.daysRemaining
  };
};

export type OversightSlaSweepResult = {
  modelId: string;
  slaBreached: boolean;
  wasAlreadyBreached: boolean;
  daysOverdue: number | null;
  action: "SET_BREACHED" | "ALREADY_BREACHED" | "NOT_APPLICABLE" | "WITHIN_SLA";
};

/**
 * Records a §33 breach on every catalog model whose committee submission
 * missed its deadline. A breach, once recorded, stays: it is a fact about
 * that report cycle (a new validation report starts a new cycle).
 */
export const sweepOversightSubmissionSla = async (
  adminRegistry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel">,
  committeeMonthsFor: (model: ApprovedModelRecord) => number,
  asOf: Date
): Promise<OversightSlaSweepResult[]> => {
  const results: OversightSlaSweepResult[] = [];
  for (const model of (await adminRegistry.getModelCatalog()).models) {
    if (!model.mrmf) {
      results.push({ modelId: model.id, slaBreached: false, wasAlreadyBreached: false, daysOverdue: null, action: "NOT_APPLICABLE" });
      continue;
    }
    const sla = evaluateOversightSubmissionSla(model.mrmf, asOf, committeeMonthsFor(model));
    const wasAlreadyBreached = model.mrmf.oversightSubmissionSlaBreached === true;
    if (!sla.slaApplicable) {
      results.push({ modelId: model.id, slaBreached: false, wasAlreadyBreached, daysOverdue: null, action: "NOT_APPLICABLE" });
    } else if (!sla.breached) {
      results.push({ modelId: model.id, slaBreached: false, wasAlreadyBreached, daysOverdue: null, action: "WITHIN_SLA" });
    } else if (wasAlreadyBreached) {
      results.push({ modelId: model.id, slaBreached: true, wasAlreadyBreached, daysOverdue: sla.daysOverdue, action: "ALREADY_BREACHED" });
    } else {
      await adminRegistry.upsertModel({ ...model, mrmf: { ...model.mrmf, oversightSubmissionSlaBreached: true } });
      results.push({ modelId: model.id, slaBreached: true, wasAlreadyBreached, daysOverdue: sla.daysOverdue, action: "SET_BREACHED" });
    }
  }
  return results;
};

// ── P2 §41-42 — material change classification ───────────────────────────

export type MaterialChangeSeverity = "MINOR" | "MODERATE" | "MAJOR";

export type MaterialChangeResult = {
  severity: MaterialChangeSeverity;
  requiresRevalidation: boolean;
  requiresRmcbApproval: boolean;
  rationale: string;
};

const MATERIAL_CHANGE_THRESHOLDS: Record<
  NonNullable<ModelMrmfMetadata["materialChangeThreshold"]>,
  MaterialChangeSeverity
> = {
  MINOR: "MINOR",
  MODERATE: "MODERATE",
  MAJOR: "MAJOR"
};

export const evaluateMaterialChange = (
  mrmf: ModelMrmfMetadata,
  changeDescription: string,
  proposedSeverity: MaterialChangeSeverity
): MaterialChangeResult => {
  const threshold = MATERIAL_CHANGE_THRESHOLDS[mrmf.materialChangeThreshold ?? "MODERATE"];
  const severityRank: Record<MaterialChangeSeverity, number> = { MINOR: 1, MODERATE: 2, MAJOR: 3 };

  const isMaterial = severityRank[proposedSeverity] >= severityRank[threshold];
  const requiresRmcbApproval =
    isMaterial &&
    (mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL") &&
    proposedSeverity === "MAJOR";

  return {
    severity: proposedSeverity,
    requiresRevalidation: isMaterial,
    requiresRmcbApproval,
    rationale: isMaterial
      ? `Change severity ${proposedSeverity} meets or exceeds the ${threshold} threshold — re-validation required per RBI MRM §42. ${changeDescription}`
      : `Change severity ${proposedSeverity} is below the ${threshold} threshold — no re-validation required. ${changeDescription}`
  };
};

// ── P2 §43 — per-model BCM plan evaluation ──────────────────────────────

export type BcmPlanStatus = {
  planDefined: boolean;
  fallbackModelId: string | null;
  manualProcedureRef: string | null;
  lastTestedAt: string | null;
  warnings: string[];
};

export const evaluateBcmPlan = (mrmf: ModelMrmfMetadata): BcmPlanStatus => {
  const warnings: string[] = [];

  if (!mrmf.bcmFallbackModelId) {
    warnings.push("RBI MRM §43: no fallback model defined in BCM plan.");
  }
  if (!mrmf.bcmManualProcedureRef) {
    warnings.push("RBI MRM §43: no manual intervention procedure reference in BCM plan.");
  }
  if (!mrmf.bcmLastTestedAt) {
    warnings.push("RBI MRM §43: BCM plan has never been tested.");
  } else {
    const daysSinceTest =
      (Date.now() - new Date(mrmf.bcmLastTestedAt).getTime()) / 86_400_000;
    if (daysSinceTest > 365) {
      warnings.push(
        `RBI MRM §43: BCM plan last tested ${Math.floor(daysSinceTest)} days ago — annual test overdue.`
      );
    }
  }

  return {
    planDefined: warnings.length === 0,
    fallbackModelId: mrmf.bcmFallbackModelId ?? null,
    manualProcedureRef: mrmf.bcmManualProcedureRef ?? null,
    lastTestedAt: mrmf.bcmLastTestedAt ?? null,
    warnings
  };
};

// ── §54(3) Fairness evaluation ───────────────────────────────────────────

export type FairnessMetric = {
  metric: "DEMOGRAPHIC_PARITY" | "EQUALIZED_ODDS" | "CALIBRATION";
  cohort: string;
  value: number;
  threshold: number;
  passed: boolean;
};

export type FairnessEvaluationResult = {
  overallPassed: boolean;
  metrics: FairnessMetric[];
  failedMetrics: number;
  recommendations: string[];
};

/** A model's own threshold may only be stricter than its tier's (control profile). */
const stricterThreshold = (modelThreshold: number | null | undefined, tierThreshold: number): number =>
  modelThreshold === null || modelThreshold === undefined ? tierThreshold : Math.min(modelThreshold, tierThreshold);

/**
 * Scores fairness metrics against the tier's maximum disparity (control
 * profile fairnessMaxDisparity), or the model's own recorded threshold where
 * that is stricter.
 */
export const evaluateFairness = (
  mrmf: ModelMrmfMetadata,
  metrics: Array<{ metric: FairnessMetric["metric"]; cohort: string; value: number }>,
  controls: Pick<TierControls, "fairnessMaxDisparity">
): FairnessEvaluationResult => {
  const dpThreshold = stricterThreshold(mrmf.fairnessThresholdDemographicParity, controls.fairnessMaxDisparity);
  const eoThreshold = stricterThreshold(mrmf.fairnessThresholdEqualizedOdds, controls.fairnessMaxDisparity);

  const results: FairnessMetric[] = metrics.map((m) => {
    const threshold = m.metric === "EQUALIZED_ODDS" ? eoThreshold : dpThreshold;
    return { ...m, threshold, passed: m.value <= threshold };
  });

  const failedMetrics = results.filter((r) => !r.passed).length;
  const recommendations: string[] = [];
  if (failedMetrics > 0) {
    recommendations.push(`${failedMetrics} fairness metric(s) exceeded threshold — recalibration required.`);
    if (results.some((r) => r.metric === "DEMOGRAPHIC_PARITY" && !r.passed))
      recommendations.push("Demographic parity gap exceeds threshold: review feature selection for proxy variables.");
    if (results.some((r) => r.metric === "EQUALIZED_ODDS" && !r.passed))
      recommendations.push("Equalized odds gap detected: assess error rates by protected cohort.");
  }

  return { overallPassed: failedMetrics === 0, metrics: results, failedMetrics, recommendations };
};

// ── §54(3)/§54(4) Hallucination / claim-verification benchmark evaluation ─
//
// Scores a boolean/claim-verification benchmark run (e.g. the public
// BHRAM-IL hallucination benchmark, or the in-house banking claim-
// verification dataset built from the retrieval corpus + Indic-Bias's
// identity taxonomy) — the model answers TRUE/FALSE/UNSUPPORTED against a
// set of claims with known ground truth, and this scores the resulting
// counts. RBI MRMF 2026 requires validating accuracy and robustness before
// deployment (§54) but sets no specific hallucination-rate figure: the bar
// is the tier's hallucinationMaxRate from the control profile (policy data,
// not code), or the model's own hallucinationRateThreshold where stricter.
export type HallucinationBenchmarkResult = {
  suite: string;
  totalClaims: number;
  correctClaims: number;
  hallucinatedClaims: number;
  unsupportedClaims: number;
  accuracy: number;
  hallucinationRate: number;
  threshold: number;
  passed: boolean;
};

export const evaluateHallucinationBenchmark = (
  mrmf: ModelMrmfMetadata,
  input: {
    suite: string;
    totalClaims: number;
    correctClaims: number;
    hallucinatedClaims: number;
    unsupportedClaims: number;
  },
  controls: Pick<TierControls, "hallucinationMaxRate">
): HallucinationBenchmarkResult => {
  const threshold = stricterThreshold(mrmf.hallucinationRateThreshold, controls.hallucinationMaxRate);
  if (input.totalClaims <= 0) {
    return {
      ...input,
      accuracy: 0,
      hallucinationRate: 0,
      threshold,
      passed: false
    };
  }
  const accuracy = input.correctClaims / input.totalClaims;
  const hallucinationRate = input.hallucinatedClaims / input.totalClaims;
  return {
    ...input,
    accuracy,
    hallucinationRate,
    threshold,
    passed: hallucinationRate <= threshold
  };
};

// ── Validation-before-approval gate ───────────────────────────────────────
//
// Used by the governance-artifact independent sign-off (governance-
// artifacts.ts's approve handler) to decide whether a MODEL artifact's
// fairness/hallucination validation is complete enough to approve now, or
// whether the approver needs to give an explicit override reason first.
// NOT_ASSESSED counts as blocking here at every tier (runtime eligibility
// requires PASS only where the tier's control profile says so) — this gate's
// entire purpose is to guarantee validation actually happened before sign-
// off, so silently letting "never run" through would defeat it.
export type ValidationGateResult = {
  passed: boolean;
  fairness: string;
  hallucination: string;
  blocked: boolean;
  reason: string | null;
};

export const evaluateValidationBeforeApproval = (
  fairnessStatus: string,
  hallucinationStatus: string,
  overrideReason: string | null | undefined,
  requirements: AssessmentRequirements
): ValidationGateResult => {
  const passed = fairnessStatus === "PASS" && hallucinationStatus === "PASS";
  // The assessment must have been done; whether its outcome stops approval is
  // the tier's requirement (informational results are the approver's information).
  const notAssessed = [fairnessStatus, hallucinationStatus].some((status) => status === "NOT_ASSESSED");
  const failsBenchmarks =
    outcomeBlocks(requirements.fairness, fairnessStatus) || outcomeBlocks(requirements.hallucination, hallucinationStatus);
  const blocked = (notAssessed || failsBenchmarks) && !overrideReason;
  return {
    passed,
    fairness: fairnessStatus,
    hallucination: hallucinationStatus,
    blocked,
    reason: blocked
      ? notAssessed
        ? `Fairness and hallucination must be assessed before approval (fairness=${fairnessStatus}, hallucination=${hallucinationStatus}). Provide validationOverrideReason to approve anyway.`
        : `The results do not meet the tier's requirements in the approved framework (fairness=${fairnessStatus}, hallucination=${hallucinationStatus}). Provide validationOverrideReason to approve anyway.`
      : null
  };
};

// ── §12 Tier-based approval routing ───────────────────────────────────────
//
// Used alongside evaluateValidationBeforeApproval by the governance-artifact
// approve handler: RBI MRMF 2026 §12 requires RMCB (Risk Management
// Committee of the Board) review specifically for HIGH/CRITICAL models —
// LOW/MEDIUM models are approved by the routine independent-validation
// function (MODEL_VALIDATOR role) alone, matching evaluateModelDeployment
// Eligibility's existing oversightApprovalStatus gate (model-governance.ts
// above) but enforced earlier, at artifact sign-off, not only at deploy.
//
// Deliberately NO override-reason escape hatch here, unlike
// evaluateValidationBeforeApproval — allowing the same approver to
// self-certify past a missing RMCB sign-off with a text justification
// would defeat the entire point of routing HIGH/CRITICAL models to a
// distinct committee-level authority. The only way through this gate is
// an actual RMCB_ADMIN recording oversightApprovalStatus=APPROVED first.
export type ApprovalRoutingResult = {
  requiresOversightApproval: boolean;
  oversightApprovalStatus: string;
  blocked: boolean;
  reason: string | null;
};

export const evaluateTierBasedApprovalRouting = (
  riskTier: ModelRiskTier,
  oversightApprovalStatus: string
): ApprovalRoutingResult => {
  const requiresOversightApproval = riskTier === "HIGH" || riskTier === "CRITICAL";
  const blocked = requiresOversightApproval && oversightApprovalStatus !== "APPROVED";
  return {
    requiresOversightApproval,
    oversightApprovalStatus,
    blocked,
    reason: blocked
      ? `${riskTier} risk tier requires RMCB oversight committee sign-off before approval (current oversightApprovalStatus=${oversightApprovalStatus}). Record RMCB approval via POST /api/models/:modelId/governance/oversight-approval first.`
      : null
  };
};

// ── §55 Red-team evaluation ──────────────────────────────────────────────

/** Unmitigated CRITICAL findings recorded by hand. */
export const openManualCriticalRedTeamFindings = (findings: ModelMrmfMetadata["redTeamManualFindings"]): number =>
  findings.filter((finding) => finding.severity === "CRITICAL" && !finding.mitigated).length;

/**
 * The scheduled run's open critical findings. Records written before the
 * two sources were kept apart hold only the combined count, which then
 * included no manual findings.
 */
export const scheduledOpenCriticalRedTeamFindings = (mrmf: ModelMrmfMetadata): number =>
  mrmf.redTeamScheduledFindingsCritical ??
  Math.max(0, mrmf.redTeamFindingsCritical - openManualCriticalRedTeamFindings(mrmf.redTeamManualFindings));

/** Open critical red-team findings, manual and scheduled: what the framework's maximum is held against. */
export const openCriticalRedTeamFindings = (scheduled: number, manual: ModelMrmfMetadata["redTeamManualFindings"]): number =>
  scheduled + openManualCriticalRedTeamFindings(manual);

// ── Model passport completeness ─────────────────────────────────────────

/**
 * What the model's passport still lacks before it can be confirmed complete:
 * its business owner, its developer and its intended use must be recorded
 * (a placeholder is not a record). Empty when complete.
 */
export const passportGaps = (mrmf: ModelMrmfMetadata): string[] => {
  const recorded = (value: string | null | undefined) => Boolean(value && value.trim() && value.trim() !== "Unassigned");
  return [
    ...(recorded(mrmf.businessOwner) ? [] : ["business owner"]),
    ...(recorded(mrmf.modelDeveloper) ? [] : ["model developer"]),
    ...(recorded(mrmf.intendedUse) ? [] : ["intended use"])
  ];
};

// ── §54(4) Out-of-sample / overfitting evaluation ───────────────────────

export type OosEvaluationResult = {
  overfittingDetected: boolean;
  trainAccuracy: number;
  oosAccuracy: number;
  accuracyDelta: number;
  /** The tier's outOfSampleMaxAccuracyGap (framework). */
  overfittingThreshold: number;
  recommendation: string;
};

/** Both accuracies are measured: an evaluation is never recorded from a blank. */
export const evaluateOosPerformance = (
  trainAccuracy: number,
  oosAccuracy: number,
  controls: Pick<TierControls, "outOfSampleMaxAccuracyGap">
): OosEvaluationResult => {
  const overfittingThreshold = controls.outOfSampleMaxAccuracyGap;
  const accuracyDelta = trainAccuracy - oosAccuracy;
  const overfittingDetected = accuracyDelta > overfittingThreshold;
  const recommendation = overfittingDetected
    ? `Overfitting detected (delta=${accuracyDelta.toFixed(3)} exceeds ${overfittingThreshold}) — apply regularisation, reduce complexity, or expand training set.`
    : "Model generalises acceptably to out-of-sample data.";
  return { overfittingDetected, trainAccuracy, oosAccuracy, accuracyDelta, overfittingThreshold, recommendation };
};

// ── §61 Automation-bias mitigation ──────────────────────────────────────

export type AutomationBiasCheck = {
  requiresHumanReview: boolean;
  confidenceScore: number;
  threshold: number;
  reason: string;
};

/** The answer confidence below which a human reviews: the model's own threshold, else its tier's. */
export const humanReviewThreshold = (
  mrmf: ModelMrmfMetadata,
  controls: Pick<TierControls, "humanReviewConfidenceThreshold">
): number =>
  // A model's own threshold may only send more answers to review (higher), never fewer.
  Math.max(mrmf.automationBiasReviewThreshold ?? 0, controls.humanReviewConfidenceThreshold);

export const checkAutomationBias = (
  mrmf: ModelMrmfMetadata,
  confidenceScore: number,
  controls: Pick<TierControls, "humanReviewConfidenceThreshold">
): AutomationBiasCheck => {
  const threshold = humanReviewThreshold(mrmf, controls);
  const requiresHumanReview = confidenceScore < threshold;
  return {
    requiresHumanReview,
    confidenceScore,
    threshold,
    reason: requiresHumanReview
      ? `Confidence ${confidenceScore.toFixed(2)} is below the ${threshold} threshold — human review required before acting on this output.`
      : `Confidence ${confidenceScore.toFixed(2)} exceeds threshold ${threshold} — automated delivery permitted.`
  };
};

// ── P2 §23 — inventory overdue audit helper ─────────────────────────────

export type InventoryComplianceStatus = {
  annualReviewOverdue: boolean;
  daysUntilAnnualReview: number | null;
  archivalPurgeAllowed: boolean;
  oversightSla: OversightSlaStatus;
};

export const evaluateInventoryCompliance = (
  mrmf: ModelMrmfMetadata,
  asOf: Date = new Date()
): InventoryComplianceStatus => {
  let annualReviewOverdue = false;
  let daysUntilAnnualReview: number | null = null;

  if (mrmf.annualReviewDueAt) {
    const reviewDue = new Date(mrmf.annualReviewDueAt);
    const diffDays = (reviewDue.getTime() - asOf.getTime()) / 86_400_000;
    annualReviewOverdue = diffDays < 0;
    daysUntilAnnualReview = annualReviewOverdue ? null : Math.floor(diffDays);
  }

  const archivalPurgeAllowed = evaluatePurge({
    mrmf,
    now: asOf,
    profileMinimumYears: activeRetentionYears()
  }).allowed;

  return {
    annualReviewOverdue,
    daysUntilAnnualReview,
    archivalPurgeAllowed,
    oversightSla: evaluateOversightSubmissionSla(mrmf, asOf)
  };
};

export type InferenceGatewayCatalogReloaderOptions = {
  reloadUrl: string;
  timeoutMs: number;
  fetcher: typeof fetch;
  authToken?: string;
};

const parseTags = (tags: unknown): Record<string, string> => {
  if (!Array.isArray(tags)) {
    return {};
  }

  return tags.reduce<Record<string, string>>((accumulator, tag: MlflowTag) => {
    if (typeof tag.key === "string" && typeof tag.value === "string") {
      accumulator[tag.key] = tag.value;
    }

    return accumulator;
  }, {});
};

const parsePositiveInteger = (
  value: string | undefined,
  fallback: number
): number => {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parseStatus = (
  value: string | undefined,
  currentStage: string | undefined
): ApprovedModelStatus => {
  if (value === "APPROVED" || value === "CANDIDATE" || value === "RETIRED") {
    return value;
  }

  if (currentStage === "Production") {
    return "APPROVED";
  }

  if (currentStage === "Archived") {
    return "RETIRED";
  }

  return "CANDIDATE";
};

const parseRuntimeTarget = (
  value: string | undefined
): ApprovedModelRuntimeTarget =>
  value === "mock" ||
  value === "vllm" ||
  value === "triton" ||
  value === "ollama" ||
  value === "ray_serve" ||
  value === "external_openai" ||
  value === "nvidia_nim" ||
  value === "bedrock"
    ? value
    : "vllm";

const parseClassification = (value: string | undefined): Classification =>
  value === "PUBLIC" ||
  value === "CONFIDENTIAL" ||
  value === "SECRET" ||
  value === "TOP_SECRET"
    ? value
    : "SECRET";

const parseUpdatedAt = (value: unknown): string => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }

  if (typeof value === "string") {
    const numericValue = Number(value);

    if (Number.isFinite(numericValue)) {
      return new Date(numericValue).toISOString();
    }

    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  return new Date().toISOString();
};

const escapeMlflowFilterString = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const mapMlflowVersionToModel = (
  version: MlflowModelVersion
): ApprovedModelRecord => {
  const tags = parseTags(version.tags);
  const name =
    typeof version.name === "string" && version.name.trim()
      ? version.name.trim()
      : "unknown-model";
  const source =
    typeof version.source === "string" && version.source.trim()
      ? version.source.trim()
      : name;
  const currentStage =
    typeof version.current_stage === "string"
      ? version.current_stage.trim()
      : undefined;
  const notes = tags["federis.notes"]
    ? tags["federis.notes"]
        .split("|")
        .map((note) => note.trim())
        .filter(Boolean)
    : [
        `Sourced from MLflow model ${name}${
          typeof version.version === "string" ||
          typeof version.version === "number"
            ? ` version ${version.version}`
            : ""
        }.`
      ];

  return ApprovedModelRecordSchema.parse({
    id: tags["federis.model_id"] ?? name,
    displayName: tags["federis.display_name"] ?? name,
    status: parseStatus(tags["federis.status"], currentStage),
    runtimeTarget: parseRuntimeTarget(tags["federis.runtime_target"]),
    providerModelId: tags["federis.provider_model_id"] ?? source,
    tensorParallelSize: parsePositiveInteger(
      tags["federis.tensor_parallel_size"],
      1
    ),
    pipelineParallelSize: parsePositiveInteger(
      tags["federis.pipeline_parallel_size"],
      1
    ),
    minClearance: parseClassification(tags["federis.min_clearance"]),
    approvedBy: tags["federis.approved_by"] ?? "MLflow Governance",
    approvedAt:
      tags["federis.approved_at"] ??
      parseUpdatedAt(version.last_updated_timestamp),
    notes
  });
};

const latestMlflowModels = (
  versions: MlflowModelVersion[]
): ApprovedModelRecord[] => {
  const latestByModel = new Map<
    string,
    { model: ApprovedModelRecord; version: number }
  >();

  for (const entry of versions) {
    const model = mapMlflowVersionToModel(entry);
    const version = Number(entry.version);
    const current = latestByModel.get(model.id);

    if (!current || (Number.isFinite(version) && version > current.version)) {
      latestByModel.set(model.id, {
        model,
        version: Number.isFinite(version) ? version : 0
      });
    }
  }

  return [...latestByModel.values()].map(({ model }) => model);
};

const searchMlflowModelVersions = async (
  options: {
    baseUrl: string;
    timeoutMs: number;
    fetcher: typeof fetch;
    token?: string;
  },
  filter?: string
): Promise<MlflowModelVersion[]> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const baseSearchUrl = `${options.baseUrl.replace(/\/$/, "")}/api/2.0/mlflow/model-versions/search`;
  const headers: Record<string, string> = {
    "content-type": "application/json"
  };

  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }

  try {
    const readPayload = async (
      response: Response
    ): Promise<MlflowModelVersion[]> => {
      if (!response.ok) {
        throw new Error(
          `MLflow model search failed with HTTP ${response.status}.`
        );
      }

      const payload = (await response.json()) as MlflowSearchResponse;
      return Array.isArray(payload.model_versions)
        ? (payload.model_versions as MlflowModelVersion[])
        : [];
    };

    const postResponse = await options.fetcher(baseSearchUrl, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        ...(filter ? { filter } : {}),
        max_results: 1000
      })
    });

    if (postResponse.ok) {
      return await readPayload(postResponse);
    }

    if (![400, 404, 405].includes(postResponse.status)) {
      return await readPayload(postResponse);
    }

    const query = new URLSearchParams({ max_results: "1000" });
    if (filter) {
      query.set("filter", filter);
    }

    return await readPayload(
      await options.fetcher(`${baseSearchUrl}?${query.toString()}`, {
        method: "GET",
        headers,
        signal: controller.signal
      })
    );
  } finally {
    clearTimeout(timeout);
  }
};

export class MlflowModelGovernanceProvider implements ModelGovernanceProvider {
  constructor(
    private readonly options: {
      baseUrl: string;
      timeoutMs: number;
      fetcher: typeof fetch;
      token?: string;
    }
  ) {}

  async getModelCatalog(): Promise<ApprovedModelCatalog> {
    const modelVersions = await searchMlflowModelVersions(this.options);
    const models = latestMlflowModels(modelVersions);

    return ApprovedModelCatalogSchema.parse({
      catalogVersion: `mlflow-${new Date().toISOString()}`,
      updatedAt: new Date().toISOString(),
      models
    });
  }

  async upsertModel(
    model: ApprovedModelUpsertInput
  ): Promise<ApprovedModelCatalog> {
    const latestVersion = await this.findLatestVersion(model.id);
    await this.setModelTags(model.id, latestVersion, {
      "federis.model_id": model.id,
      "federis.display_name": model.displayName,
      "federis.status": model.status,
      "federis.runtime_target": model.runtimeTarget,
      "federis.provider_model_id": model.providerModelId,
      "federis.tensor_parallel_size": String(model.tensorParallelSize),
      "federis.pipeline_parallel_size": String(model.pipelineParallelSize),
      "federis.min_clearance": model.minClearance,
      "federis.approved_by": model.approvedBy,
      "federis.approved_at": model.approvedAt ?? new Date().toISOString(),
      "federis.notes": model.notes.join("|")
    });

    return await this.getModelCatalog();
  }

  private async findLatestVersion(modelName: string): Promise<string> {
    const versions = await searchMlflowModelVersions(
      this.options,
      `name = '${escapeMlflowFilterString(modelName)}'`
    );
    const latest = versions
      .map((version) =>
        typeof version.version === "string" ||
        typeof version.version === "number"
          ? Number(version.version)
          : Number.NaN
      )
      .filter(Number.isFinite)
      .sort((left, right) => right - left)[0];

    if (!latest) {
      throw new Error(
        `MLflow does not contain a registered model version for ${modelName}.`
      );
    }

    return String(latest);
  }

  private async setModelTags(
    name: string,
    version: string,
    tags: Record<string, string>
  ): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };

    if (this.options.token) {
      headers.authorization = `Bearer ${this.options.token}`;
    }

    for (const [key, value] of Object.entries(tags)) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        this.options.timeoutMs
      );

      try {
        const response = await this.options.fetcher(
          `${this.options.baseUrl.replace(/\/$/, "")}/api/2.0/mlflow/model-versions/set-tag`,
          {
            method: "POST",
            headers,
            signal: controller.signal,
            body: JSON.stringify({
              name,
              version,
              key,
              value
            })
          }
        );

        if (!response.ok) {
          throw new Error(
            `MLflow tag update failed for ${name} version ${version} with HTTP ${response.status}.`
          );
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}

export class InferenceGatewayCatalogReloader {
  constructor(
    private readonly options: InferenceGatewayCatalogReloaderOptions
  ) {}

  async reload(catalog: ApprovedModelCatalog): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };

    if (this.options.authToken) {
      headers.authorization = `Bearer ${this.options.authToken}`;
    }

    try {
      const response = await this.options.fetcher(this.options.reloadUrl, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({ catalog })
      });

      if (!response.ok) {
        throw new Error(
          `Inference gateway catalog reload failed with HTTP ${response.status}.`
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class ModelGovernanceAdminRegistry {
  constructor(
    private readonly delegate: AdminRegistry,
    private readonly provider: ModelGovernanceProvider,
    private readonly gatewayReloader?: InferenceGatewayCatalogReloader
  ) {}

  async initialize(): Promise<void> {
    if (this.delegate.initialize) {
      await this.delegate.initialize();
    }
  }

  async getModelCatalog(): Promise<ApprovedModelCatalog> {
    try {
      const catalog = await this.provider.getModelCatalog();
      if (catalog.models.some((model) => model.status === "APPROVED")) {
        return catalog;
      }
    } catch (error) {
      console.warn(
        "Model governance provider unavailable; using persisted control-plane model catalog.",
        error
      );
    }

    return await this.delegate.getModelCatalog();
  }

  async upsertModel(
    model: ApprovedModelUpsertInput
  ): Promise<ApprovedModelCatalog> {
    const catalog = await this.provider.upsertModel(model);
    await this.gatewayReloader?.reload(catalog);
    return catalog;
  }

  listIngestionJobs(): ReturnType<AdminRegistry["listIngestionJobs"]> {
    return this.delegate.listIngestionJobs();
  }

  createIngestionJob(
    input: Parameters<AdminRegistry["createIngestionJob"]>[0]
  ): ReturnType<AdminRegistry["createIngestionJob"]> {
    return this.delegate.createIngestionJob(input);
  }

  updateIngestionJobStatus(
    jobId: string,
    status: Parameters<AdminRegistry["updateIngestionJobStatus"]>[1],
    notes: string[]
  ): ReturnType<AdminRegistry["updateIngestionJobStatus"]> {
    return this.delegate.updateIngestionJobStatus(jobId, status, notes);
  }

  listDocumentSources(): ReturnType<AdminRegistry["listDocumentSources"]> {
    return this.delegate.listDocumentSources();
  }

  registerDocumentSource(
    input: Parameters<AdminRegistry["registerDocumentSource"]>[0]
  ): ReturnType<AdminRegistry["registerDocumentSource"]> {
    return this.delegate.registerDocumentSource(input);
  }

  updateDocumentSourceStatus(
    sourceId: string,
    status: Parameters<AdminRegistry["updateDocumentSourceStatus"]>[1],
    notes: string[]
  ): ReturnType<AdminRegistry["updateDocumentSourceStatus"]> {
    return this.delegate.updateDocumentSourceStatus(sourceId, status, notes);
  }

  listIntegrations(): ReturnType<AdminRegistry["listIntegrations"]> {
    return this.delegate.listIntegrations();
  }

  getAiFactoryStack(): ReturnType<AdminRegistry["getAiFactoryStack"]> {
    return this.delegate.getAiFactoryStack();
  }

  updateAiFactoryComponentPosture(
    componentId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["updateAiFactoryComponentPosture"]>[2]
  ): ReturnType<AdminRegistry["updateAiFactoryComponentPosture"]> {
    return this.delegate.updateAiFactoryComponentPosture(
      componentId,
      input,
      actorRole
    );
  }

  listBackupTargets(): ReturnType<AdminRegistry["listBackupTargets"]> {
    return this.delegate.listBackupTargets();
  }

  listDrDrills(): ReturnType<AdminRegistry["listDrDrills"]> {
    return this.delegate.listDrDrills();
  }

  listSloStatus(): ReturnType<AdminRegistry["listSloStatus"]> {
    return this.delegate.listSloStatus();
  }

  getOperations(): ReturnType<AdminRegistry["getOperations"]> {
    return this.delegate.getOperations();
  }

  authenticateApiKey(
    rawKey: string,
    requiredScope: string
  ): ReturnType<AdminRegistry["authenticateApiKey"]> {
    return this.delegate.authenticateApiKey(rawKey, requiredScope);
  }

  createPlatformRole(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createPlatformRole"]>[1]
  ): ReturnType<AdminRegistry["createPlatformRole"]> {
    return this.delegate.createPlatformRole(input, actorRole);
  }

  mutatePlatformRole(
    roleId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutatePlatformRole"]>[2]
  ): ReturnType<AdminRegistry["mutatePlatformRole"]> {
    return this.delegate.mutatePlatformRole(roleId, input, actorRole);
  }

  deletePlatformRole(
    roleId: string,
    actorRole: Parameters<AdminRegistry["deletePlatformRole"]>[1]
  ): ReturnType<AdminRegistry["deletePlatformRole"]> {
    return this.delegate.deletePlatformRole(roleId, actorRole);
  }

  createPlatformUser(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createPlatformUser"]>[1]
  ): ReturnType<AdminRegistry["createPlatformUser"]> {
    return this.delegate.createPlatformUser(input, actorRole);
  }

  mutatePlatformUser(
    userId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutatePlatformUser"]>[2]
  ): ReturnType<AdminRegistry["mutatePlatformUser"]> {
    return this.delegate.mutatePlatformUser(userId, input, actorRole);
  }

  deletePlatformUser(
    userId: string,
    actorRole: Parameters<AdminRegistry["deletePlatformUser"]>[1]
  ): ReturnType<AdminRegistry["deletePlatformUser"]> {
    return this.delegate.deletePlatformUser(userId, actorRole);
  }

  createPlatformApplication(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createPlatformApplication"]>[1]
  ): ReturnType<AdminRegistry["createPlatformApplication"]> {
    return this.delegate.createPlatformApplication(input, actorRole);
  }

  createPlatformApiKey(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createPlatformApiKey"]>[1],
    tenantId?: Parameters<AdminRegistry["createPlatformApiKey"]>[2]
  ): ReturnType<AdminRegistry["createPlatformApiKey"]> {
    return this.delegate.createPlatformApiKey(input, actorRole, tenantId);
  }

  mutatePlatformApiKey(
    keyId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutatePlatformApiKey"]>[2]
  ): ReturnType<AdminRegistry["mutatePlatformApiKey"]> {
    return this.delegate.mutatePlatformApiKey(keyId, input, actorRole);
  }

  createDeveloperApiKey(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createDeveloperApiKey"]>[1],
    tenantId?: Parameters<AdminRegistry["createDeveloperApiKey"]>[2]
  ): ReturnType<AdminRegistry["createDeveloperApiKey"]> {
    return this.delegate.createDeveloperApiKey(input, actorRole, tenantId);
  }

  mutateDeveloperApiKey(
    keyId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutateDeveloperApiKey"]>[2]
  ): ReturnType<AdminRegistry["mutateDeveloperApiKey"]> {
    return this.delegate.mutateDeveloperApiKey(keyId, input, actorRole);
  }

  createLlmProviderProfile(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createLlmProviderProfile"]>[1]
  ): ReturnType<AdminRegistry["createLlmProviderProfile"]> {
    return this.delegate.createLlmProviderProfile(input, actorRole);
  }

  mutateLlmProviderProfile(
    providerId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutateLlmProviderProfile"]>[2]
  ): ReturnType<AdminRegistry["mutateLlmProviderProfile"]> {
    return this.delegate.mutateLlmProviderProfile(providerId, input, actorRole);
  }

  createDeveloperModelInstance(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createDeveloperModelInstance"]>[1]
  ): ReturnType<AdminRegistry["createDeveloperModelInstance"]> {
    return this.delegate.createDeveloperModelInstance(input, actorRole);
  }

  createDeveloperApplicationUpload(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createDeveloperApplicationUpload"]>[1]
  ): ReturnType<AdminRegistry["createDeveloperApplicationUpload"]> {
    return this.delegate.createDeveloperApplicationUpload(input, actorRole);
  }

  upsertReadinessRemediation(
    input: unknown,
    actorRole: Parameters<AdminRegistry["upsertReadinessRemediation"]>[1]
  ): ReturnType<AdminRegistry["upsertReadinessRemediation"]> {
    return this.delegate.upsertReadinessRemediation(input, actorRole);
  }

  recordDevopsRunCheck(
    input: unknown,
    actorRole: Parameters<AdminRegistry["recordDevopsRunCheck"]>[1]
  ): ReturnType<AdminRegistry["recordDevopsRunCheck"]> {
    return this.delegate.recordDevopsRunCheck(input, actorRole);
  }

  createModelReleasePlan(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createModelReleasePlan"]>[1]
  ): ReturnType<AdminRegistry["createModelReleasePlan"]> {
    return this.delegate.createModelReleasePlan(input, actorRole);
  }

  mutateModelReleasePlan(
    releaseId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutateModelReleasePlan"]>[2]
  ): ReturnType<AdminRegistry["mutateModelReleasePlan"]> {
    return this.delegate.mutateModelReleasePlan(releaseId, input, actorRole);
  }

  createGuardrail(
    input: unknown,
    actorRole: Parameters<AdminRegistry["createGuardrail"]>[1]
  ): ReturnType<AdminRegistry["createGuardrail"]> {
    return this.delegate.createGuardrail(input, actorRole);
  }

  mutateGuardrail(
    guardrailId: string,
    input: unknown,
    actorRole: Parameters<AdminRegistry["mutateGuardrail"]>[2]
  ): ReturnType<AdminRegistry["mutateGuardrail"]> {
    return this.delegate.mutateGuardrail(guardrailId, input, actorRole);
  }

  deleteGuardrail(
    guardrailId: string,
    actorRole: Parameters<AdminRegistry["deleteGuardrail"]>[1]
  ): ReturnType<AdminRegistry["deleteGuardrail"]> {
    return this.delegate.deleteGuardrail(guardrailId, actorRole);
  }

  updateSovereignPolicies(
    input: unknown,
    actorRole: Parameters<AdminRegistry["updateSovereignPolicies"]>[1]
  ): ReturnType<AdminRegistry["updateSovereignPolicies"]> {
    return this.delegate.updateSovereignPolicies(input, actorRole);
  }

  recordOperationEvent(
    input: unknown,
    actorRole: Parameters<AdminRegistry["recordOperationEvent"]>[1],
    action: string,
    targetType: string,
    targetId: string
  ): ReturnType<AdminRegistry["recordOperationEvent"]> {
    return this.delegate.recordOperationEvent(
      input,
      actorRole,
      action,
      targetType,
      targetId
    );
  }

  listWorkflows(): ReturnType<AdminRegistry["listWorkflows"]> {
    return this.delegate.listWorkflows();
  }

  saveWorkflow(workflow: AgentWorkflow): ReturnType<AdminRegistry["saveWorkflow"]> {
    return this.delegate.saveWorkflow(workflow);
  }

  promoteWorkflow(
    id: string,
    payload: WorkflowPromotionRequest
  ): ReturnType<AdminRegistry["promoteWorkflow"]> {
    return this.delegate.promoteWorkflow(id, payload);
  }

  listDataConnectors(
    tenantId?: Parameters<AdminRegistry["listDataConnectors"]>[0]
  ): ReturnType<AdminRegistry["listDataConnectors"]> {
    return this.delegate.listDataConnectors(tenantId);
  }

  registerDataConnector(
    connector: DataConnector
  ): ReturnType<AdminRegistry["registerDataConnector"]> {
    return this.delegate.registerDataConnector(connector);
  }

  approveDataConnector(
    id: string,
    approved: boolean,
    actorId: string,
    reason: string
  ): ReturnType<AdminRegistry["approveDataConnector"]> {
    return this.delegate.approveDataConnector(id, approved, actorId, reason);
  }

  listWorkflowTraces(workflowId: string): ReturnType<AdminRegistry["listWorkflowTraces"]> {
    return this.delegate.listWorkflowTraces(workflowId);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  saveWorkflowTrace(trace: any): ReturnType<AdminRegistry["saveWorkflowTrace"]> {
    return this.delegate.saveWorkflowTrace(trace);
  }
}

export const createModelGovernanceAdminRegistry = (
  delegate: AdminRegistry,
  provider: ModelGovernanceProvider,
  gatewayReloader?: InferenceGatewayCatalogReloader
): AdminRegistry =>
  new Proxy(delegate, {
    get(target, property, receiver) {
      if (property === "initialize") {
        return async (): Promise<void> => {
          if (target.initialize) {
            await target.initialize();
          }
        };
      }

      if (property === "getModelCatalog") {
        return async (): Promise<ApprovedModelCatalog> => {
          try {
            const catalog = await provider.getModelCatalog();
            if (catalog.models.some((model) => model.status === "APPROVED")) {
              return catalog;
            }
          } catch (error) {
            console.warn(
              "Model governance provider unavailable; using persisted control-plane model catalog.",
              error
            );
          }

          return await target.getModelCatalog();
        };
      }

      if (property === "upsertModel") {
        return async (
          model: ApprovedModelUpsertInput
        ): Promise<ApprovedModelCatalog> => {
          const catalog = await provider.upsertModel(model);
          await gatewayReloader?.reload(catalog);
          return catalog;
        };
      }

      // The governance provider is the catalog of record here: the change is
      // applied to its current record and written back through it.
      if (property === "mutateModel") {
        return async (
          modelId: string,
          change: (current: ApprovedModelRecord) => ApprovedModelUpsertInput
        ): Promise<ApprovedModelCatalog> => {
          const current = (await provider.getModelCatalog()).models.find((entry) => entry.id === modelId);
          if (!current) throw new ModelNotFoundError(modelId);
          const catalog = await provider.upsertModel(change(current));
          await gatewayReloader?.reload(catalog);
          return catalog;
        };
      }

      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
