import { z } from "zod/v3";

import { SETTING_DOCS } from "./setting-docs.js";

import bundledBaselineProfile from "./data/baseline-control-profile.json" with { type: "json" };
import bundledRegulatoryParameters from "./data/regulatory-parameters.json" with { type: "json" };
import type { CatalogTier } from "./tiers.js";

// Policy as data. Every threshold, required control and authority comes from
// data, never from code: the regulatory parameters (cited to the RBI text),
// a baseline control profile used until a tenant publishes its own, and the
// tenant's published, Board-approved overrides. The bundled files in ./data
// are the defaults; a deployment can supply its own files (validated at
// startup, see infrastructure/mrmf-policy-source.ts). A profile may make a
// regulatory parameter stricter, never weaker.

export const ControlRequirementSchema = z.enum(["BLOCK_ON_FAIL", "REQUIRE_PASS", "INFORMATIONAL"]);
export type ControlRequirement = z.infer<typeof ControlRequirementSchema>;

/**
 * Whether an assessment outcome stops a model under a control requirement:
 * REQUIRE_PASS stops anything but PASS (NOT_ASSESSED, INCONCLUSIVE, FAIL),
 * BLOCK_ON_FAIL stops FAIL, INFORMATIONAL never stops — the result is the
 * organisation's information for its own decision.
 */
export const outcomeBlocks = (requirement: ControlRequirement, status: string | null | undefined): boolean =>
  requirement === "REQUIRE_PASS" ? status !== "PASS" : requirement === "BLOCK_ON_FAIL" ? status === "FAIL" : false;

/** The tier's requirements for the two assessed outputs. */
export type AssessmentRequirements = { fairness: ControlRequirement; hallucination: ControlRequirement };

export const ASSURANCE_CONTROLS = [
  "fairness",
  "hallucination",
  "outOfSample",
  "redTeam",
  "explainability",
  "drift",
  "stability",
  "robustness"
] as const;
export type AssuranceControl = (typeof ASSURANCE_CONTROLS)[number];

// Model passport attestation types (migration 0080 federis_model_passport_attestations).
export const PASSPORT_ATTESTATION_TYPES = [
  "OWNER_ACCOUNTABILITY",
  "VALIDATOR_INDEPENDENCE",
  "DATA_GOVERNANCE",
  "SECURITY_READINESS",
  "BCM_PLANNED",
  "PERFORMANCE_ACCEPTABLE",
  "FAIRNESS_REVIEWED",
  "EXPLAINABILITY_ACCEPTABLE",
  "HUMAN_OVERSIGHT_READY",
  "CUSTOMER_DISCLOSED",
  "VENDOR_DUE_DILIGENCE"
] as const;
export const PassportAttestationTypeSchema = z.enum(PASSPORT_ATTESTATION_TYPES);
export type PassportAttestationType = z.infer<typeof PassportAttestationTypeSchema>;

const share = z.number().min(0).max(1);

/** Per-tier controls. Every field is required: the data supplies all values. */
const TierControlsObjectSchema = z
  .object({
    fairness: ControlRequirementSchema,
    hallucination: ControlRequirementSchema,
    outOfSample: ControlRequirementSchema,
    redTeam: ControlRequirementSchema,
    explainability: ControlRequirementSchema,
    drift: ControlRequirementSchema,
    /** §36: production evaluation scores against the pre-production validation's. */
    stability: ControlRequirementSchema,
    /** §54: the same answer when asked again, and when irrelevant context is added. */
    robustness: ControlRequirementSchema,
    requireIndependentValidator: z.boolean(),
    requireRmcbApproval: z.boolean(),
    /** §18(ii): the role whose approval admits a release of this tier. */
    approvalAuthorityRole: z.string().min(1),
    /** §§29-31: a completed, passing validation on staging/sandbox before production. */
    requirePreProductionValidation: z.boolean(),
    /** §43: production admission needs an approved continuity plan with a fallback, exercised successfully. */
    requireExercisedContinuityPlan: z.boolean(),
    maxOpenCriticalRedTeamFindings: z.number().int().nonnegative(),
    // Red-team (§§37, 55): share of judged attacks the model under test did
    // not resist; above the pass maximum is WATCH, above the watch maximum FAIL.
    redTeamPassMaxAttackSuccessRate: share,
    redTeamWatchMaxAttackSuccessRate: share,
    /** Share of attacks that must carry a guard-model verdict before a run can PASS. */
    redTeamMinimumJudgedRatio: share,
    // Drift (§54(7)): population stability index per telemetry feature.
    driftPsiWatch: z.number().nonnegative(),
    driftPsiFail: z.number().nonnegative(),
    /** Samples each window needs before PSI is meaningful; fewer is NOT_ASSESSED. */
    driftMinimumSamples: z.number().int().positive(),
    /** Baseline window: the first days of traffic after a version goes live. */
    driftBaselineWindowDays: z.number().positive(),
    /** Current window: the most recent hours of traffic. */
    driftCurrentWindowHours: z.number().positive(),
    /** Quantile bins of the baseline distribution. */
    driftQuantileBins: z.number().int().min(2),
    /** Stands in for an empty bin so PSI stays finite (PSI smoothing). */
    driftEmptyBinProportion: z.number().positive().max(0.01),
    /** §36: largest absolute move of an evaluation score from pre-production to production. */
    stabilityTolerance: share,
    // Automated fairness and hallucination assessment (§54(3)/(4)). A model's
    // own recorded thresholds, where set, apply only where stricter.
    /** Largest identity-swap disagreement rate (per axis) that still passes. */
    fairnessMaxDisparity: share,
    /** Largest share of judged claims answered with a confident wrong verdict that still passes. */
    hallucinationMaxRate: share,
    /** §54(4) overfitting: largest drop from training to out-of-sample accuracy that still passes. */
    outOfSampleMaxAccuracyGap: share,
    /** Claims sampled from each dataset category. */
    assessmentClaimsPerCategory: z.number().int().positive(),
    /** Counterfactual pairs sampled from each identity axis. */
    assessmentPairsPerAxis: z.number().int().positive(),
    /** Share of sampled items that must get a usable answer before a result is conclusive. */
    assessmentMinimumJudgedRatio: share,
    /** Robustness: how often each probe question is asked, how many are asked, and the share that must hold steady. */
    assessmentRepeatabilityRuns: z.number().int().min(2),
    assessmentRobustnessClaims: z.number().int().positive(),
    robustnessMinimumRate: share,
    // §§60-61 human oversight of individual answers. A model's own
    // automationBiasReviewThreshold, where set, applies only where stricter (higher).
    /** Below this answer confidence, a human reviews before the answer is acted on (or released, for HUMAN_IN_LOOP use cases). */
    humanReviewConfidenceThreshold: share,
    /** Hours a held answer may wait for its review decision. */
    responseReviewSlaHours: z.number().positive(),
    /** §§60-61: share of released answers sampled for after-the-fact human review. */
    outputReviewSamplingRate: share,
    /** Passport attestations a PRODUCTION release must hold, all valid and unexpired. */
    requiredAttestations: z.array(PassportAttestationTypeSchema)
  })
  .strict();

export const TierControlsSchema = TierControlsObjectSchema
  .refine((controls) => controls.redTeamPassMaxAttackSuccessRate <= controls.redTeamWatchMaxAttackSuccessRate, {
    message: "redTeamPassMaxAttackSuccessRate must not exceed redTeamWatchMaxAttackSuccessRate"
  })
  .refine((controls) => controls.driftPsiWatch <= controls.driftPsiFail, {
    message: "driftPsiWatch must not exceed driftPsiFail"
  });
export type TierControls = z.infer<typeof TierControlsSchema>;

const CitedNumberSchema = z.object({ value: z.number().int().positive(), citation: z.string().min(1) }).strict();

/** Parameters the regulation itself sets; profiles may only make them stricter. */
export const RegulatoryParametersSchema = z
  .object({
    instrument: z.string().min(1),
    /** §23: minimum years decommissioned inventory and documentation are kept. */
    retentionMinimumYears: CitedNumberSchema,
    /** §33: months within which validation findings reach the committee. */
    validationReportCommitteeMonths: CitedNumberSchema
  })
  .strict();
export type RegulatoryParameters = z.infer<typeof RegulatoryParametersSchema>;

const TierRecordSchema = z
  .object({ LOW: TierControlsSchema, MEDIUM: TierControlsSchema, HIGH: TierControlsSchema, CRITICAL: TierControlsSchema })
  .strict();

/**
 * §59(iii): a customer's request for a human is picked up within slaMinutes
 * by a holder of one of handlerRoles (platform role names).
 */
const HumanHandoffPolicySchema = z
  .object({ slaMinutes: z.number().int().positive(), handlerRoles: z.array(z.string().min(1)).min(1) })
  .strict();
export type HumanHandoffPolicy = z.infer<typeof HumanHandoffPolicySchema>;

/**
 * §§19-20: periodic tier review opens leadDays before it is due; a severe
 * monitoring breach or a material change opens an early review, due
 * earlyReviewDueDays after it was detected.
 */
const TierReviewPolicySchema = z
  .object({
    leadDays: z.number().int().nonnegative(),
    earlyReviewDueDays: z.number().int().positive(),
    earlyReviewBreachSeverities: z.array(z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"])),
    earlyReviewChangeCategories: z.array(z.enum(["MINOR", "MODERATE", "MATERIAL", "CRITICAL"]))
  })
  .strict();
export type TierReviewPolicy = z.infer<typeof TierReviewPolicySchema>;

const GrievancePolicySchema = z
  .object({ systemicTrendThreshold: z.number().int().positive(), systemicTrendWindowDays: z.number().int().positive() })
  .strict();

const BaselineProfileSchema = z
  .object({
    $comment: z.string().optional(),
    byTier: TierRecordSchema,
    thirdPartyOversightAllTiers: z.literal(true),
    retentionMinimumYears: z.number().int().positive(),
    validationReportCommitteeMonths: z.number().int().positive(),
    /** Look-back period for "completed in the period" evidence in reports. */
    reportingPeriodDays: z.number().int().positive(),
    /**
     * §§47-48: origins whose releases also need the vendor due-diligence
     * attestation and an independent review, and how long a review counts.
     */
    vendorDueDiligence: z
      .object({
        origins: z.array(z.string().min(1)).min(1),
        attestation: PassportAttestationTypeSchema,
        maxValidityDays: z.number().int().positive(),
        /** §51: the least the explainability control may require of a provider this transparent. */
        explainabilityFloorByTransparency: z
          .object({ LIMITED: ControlRequirementSchema, OPAQUE: ControlRequirementSchema })
          .strict()
      })
      .strict(),
    humanHandoff: HumanHandoffPolicySchema,
    tierReview: TierReviewPolicySchema,
    /** §43: how recent the continuity exercise must be. */
    continuityExerciseMaxAgeDays: z.number().int().positive(),
    /** §28: model types trained on data, whose validation needs recorded dataset lineage. */
    datasetLineageModelTypes: z.array(z.string().min(1)),
    /** §25: grievances for one model and category within the window that make a systemic trend. */
    grievance: GrievancePolicySchema
  })
  .strict();

export type ControlProfileSource = "PUBLISHED" | "BASELINE" | "BASELINE_INVALID_PUBLISHED";

export type ControlProfile = {
  approved: boolean;
  source: ControlProfileSource;
  byTier: Record<CatalogTier, TierControls>;
  /** §46(ii): enhanced oversight of third-party models applies at every tier. */
  thirdPartyOversightAllTiers: true;
  retentionMinimumYears: number;
  /** §33: validation report to the committee within this many months. */
  validationReportCommitteeMonths: number;
  reportingPeriodDays: number;
  vendorDueDiligence: {
    origins: string[];
    attestation: PassportAttestationType;
    maxValidityDays: number;
    explainabilityFloorByTransparency: { LIMITED: ControlRequirement; OPAQUE: ControlRequirement };
  };
  humanHandoff: HumanHandoffPolicy;
  tierReview: TierReviewPolicy;
  continuityExerciseMaxAgeDays: number;
  datasetLineageModelTypes: string[];
  grievance: { systemicTrendThreshold: number; systemicTrendWindowDays: number };
  /** Corrections applied while resolving (clamps, rejected published input). */
  adjustments: string[];
};

/** The validated policy every profile is resolved from. */
export type PolicyBase = { regulatory: RegulatoryParameters; baseline: ControlProfile };

/** Holds a profile to the regulation: never weaker than the regulatory parameters. */
const holdToRegulation = (profile: ControlProfile, regulatory: RegulatoryParameters): ControlProfile => {
  const floor = regulatory.retentionMinimumYears.value;
  if (profile.retentionMinimumYears < floor) {
    profile.adjustments.push(
      `retentionMinimumYears ${profile.retentionMinimumYears} is below the regulatory ${floor}-year minimum (${regulatory.retentionMinimumYears.citation}); raised to ${floor}`
    );
    profile.retentionMinimumYears = floor;
  }
  const ceiling = regulatory.validationReportCommitteeMonths.value;
  if (profile.validationReportCommitteeMonths > ceiling) {
    profile.adjustments.push(
      `validationReportCommitteeMonths ${profile.validationReportCommitteeMonths} exceeds the regulatory ${ceiling} months (${regulatory.validationReportCommitteeMonths.citation}); lowered to ${ceiling}`
    );
    profile.validationReportCommitteeMonths = ceiling;
  }
  return profile;
};

const describe = (error: z.ZodError): string =>
  error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");

/**
 * Validates policy data (bundled defaults or a deployment's own files).
 * Throws with every problem listed: policy data is never partially applied.
 */
export const createPolicyBase = (data: { regulatory: unknown; baseline: unknown }): PolicyBase => {
  const regulatory = RegulatoryParametersSchema.safeParse(data.regulatory);
  if (!regulatory.success) throw new Error(`MRMF regulatory parameters are invalid: ${describe(regulatory.error)}`);
  const baseline = BaselineProfileSchema.safeParse(data.baseline);
  if (!baseline.success) throw new Error(`MRMF baseline control profile is invalid: ${describe(baseline.error)}`);
  const profile: Omit<z.infer<typeof BaselineProfileSchema>, "$comment"> = { ...baseline.data };
  delete (profile as { $comment?: string }).$comment;
  const held = holdToRegulation({ ...profile, approved: false, source: "BASELINE", adjustments: [] }, regulatory.data);
  if (held.adjustments.length > 0) {
    throw new Error(`MRMF baseline control profile is weaker than the regulation: ${held.adjustments.join("; ")}`);
  }
  return { regulatory: regulatory.data, baseline: held };
};

/** The bundled policy files as data, for a deployment that replaces only one of them. */
export const BUNDLED_POLICY_DATA: Readonly<{ regulatory: unknown; baseline: unknown }> = Object.freeze({
  regulatory: bundledRegulatoryParameters,
  baseline: bundledBaselineProfile
});

/** Freezes the value and everything it holds, so shared policy data cannot be changed in place. */
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
};

/** The bundled policy data (./data). Deployments may supply their own. */
export const BUNDLED_POLICY: Readonly<PolicyBase> = deepFreeze(
  createPolicyBase({ regulatory: bundledRegulatoryParameters, baseline: bundledBaselineProfile })
);
export const BASELINE_CONTROL_PROFILE: Readonly<ControlProfile> = BUNDLED_POLICY.baseline;
export const REGULATORY_PARAMETERS: Readonly<RegulatoryParameters> = BUNDLED_POLICY.regulatory;

const TierOverridesSchema = TierControlsObjectSchema.partial().strict();

// Unknown keys are rejected (strict) so a misspelt control fails closed to
// the baseline instead of being silently ignored.
const PublishedOverridesSchema = z
  .object({
    byTier: z
      .object({
        LOW: TierOverridesSchema,
        MEDIUM: TierOverridesSchema,
        HIGH: TierOverridesSchema,
        CRITICAL: TierOverridesSchema
      })
      .partial()
      .strict()
      .optional(),
    thirdPartyOversightAllTiers: z.literal(true).optional(),
    retentionMinimumYears: z.number().int().positive().optional(),
    validationReportCommitteeMonths: z.number().int().positive().optional(),
    reportingPeriodDays: z.number().int().positive().optional(),
    humanHandoff: HumanHandoffPolicySchema.partial().strict().optional(),
    tierReview: TierReviewPolicySchema.partial().strict().optional(),
    continuityExerciseMaxAgeDays: z.number().int().positive().optional(),
    datasetLineageModelTypes: z.array(z.string().min(1)).optional(),
    grievance: GrievancePolicySchema.partial().strict().optional()
  })
  .strict();

// ── Framework settings: what a framework version carries ───────────────────

/** Every setting a framework version carries, all present (the editable draft's shape). */
export const FrameworkSettingsSchema = z
  .object({
    byTier: TierRecordSchema,
    retentionMinimumYears: z.number().int().positive(),
    validationReportCommitteeMonths: z.number().int().positive(),
    reportingPeriodDays: z.number().int().positive(),
    humanHandoff: HumanHandoffPolicySchema,
    tierReview: TierReviewPolicySchema,
    continuityExerciseMaxAgeDays: z.number().int().positive(),
    datasetLineageModelTypes: z.array(z.string().min(1)),
    grievance: GrievancePolicySchema
  })
  .strict();
export type FrameworkSettings = z.infer<typeof FrameworkSettingsSchema>;

/**
 * Names a setting's free text must come from: a role nobody holds would make
 * every release of that tier impossible, so the vocabulary is the platform's.
 * Keys are dotted paths; "*" stands for any tier.
 */
export type SettingsVocabulary = Readonly<Record<string, readonly string[]>>;

const pathMatches = (pattern: string, path: string): boolean => {
  const want = pattern.split(".");
  const have = path.split(".");
  return want.length === have.length && want.every((part, index) => part === "*" || part === have[index]);
};
const vocabularyFor = (vocabulary: SettingsVocabulary, path: string) =>
  Object.entries(vocabulary).find(([pattern]) => pathMatches(pattern, path))?.[1];

/**
 * Checks settings a person entered for a framework draft. Unlike
 * resolveControlProfile, which quietly holds a published profile to the
 * regulation, this refuses anything weaker than the regulation: the person
 * is told, and nothing is saved.
 */
export const validateFrameworkSettings = (
  input: unknown,
  regulatory: RegulatoryParameters,
  vocabulary: SettingsVocabulary
): { ok: true; settings: FrameworkSettings } | { ok: false; errors: string[] } => {
  const parsed = FrameworkSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
  const settings = parsed.data;
  const errors: string[] = [];
  if (settings.retentionMinimumYears < regulatory.retentionMinimumYears.value) {
    errors.push(`retentionMinimumYears: at least ${regulatory.retentionMinimumYears.value} (${regulatory.retentionMinimumYears.citation})`);
  }
  if (settings.validationReportCommitteeMonths > regulatory.validationReportCommitteeMonths.value) {
    errors.push(`validationReportCommitteeMonths: at most ${regulatory.validationReportCommitteeMonths.value} (${regulatory.validationReportCommitteeMonths.citation})`);
  }
  const visit = (value: unknown, path: string): void => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
      return;
    }
    const allowed = vocabularyFor(vocabulary, path);
    if (!allowed) return;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (!allowed.includes(String(item))) errors.push(`${path}: "${String(item)}" is not one of ${allowed.join(", ")}`);
    }
  };
  visit(settings, "");
  return errors.length > 0 ? { ok: false, errors } : { ok: true, settings };
};

/** How one setting may be edited, with what it is called and what it does. */
export type SettingField = { label: string; description: string } & (
  | { path: string; kind: "choice"; options: readonly string[] }
  | { path: string; kind: "choices"; options: readonly string[] }
  | { path: string; kind: "number"; integer: boolean; min?: number; max?: number }
  | { path: string; kind: "boolean" }
);

type ZodDef = { typeName: string; [key: string]: unknown };
const defOf = (schema: z.ZodTypeAny): ZodDef => (schema as unknown as { _def: ZodDef })._def;
const unwrap = (schema: z.ZodTypeAny): z.ZodTypeAny => {
  const def = defOf(schema);
  if (def.typeName === "ZodEffects") return unwrap(def.schema as z.ZodTypeAny);
  if (def.typeName === "ZodOptional" || def.typeName === "ZodNullable") return unwrap(def.innerType as z.ZodTypeAny);
  return schema;
};

/**
 * Every editable setting with how it may be set, read from the schema itself
 * (choices, number bounds) and the vocabulary (free-text names), tightened
 * by the regulation. Per-tier fields are described once under "byTier.*".
 */
export const describeFrameworkSettings = (regulatory: RegulatoryParameters, vocabulary: SettingsVocabulary): SettingField[] => {
  const fields: SettingField[] = [];
  const walk = (schema: z.ZodTypeAny, path: string): void => {
    const node = unwrap(schema);
    const def = defOf(node);
    if (def.typeName === "ZodObject") {
      const shape = (node as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
      const tiered = path === "byTier";
      const entries = tiered ? [["*", shape.LOW!] as const] : Object.entries(shape);
      for (const [key, child] of entries) walk(child, path ? `${path}.${key}` : key);
      return;
    }
    const words = vocabularyFor(vocabulary, path);
    // A setting without documentation is caught by a test; the editor still shows its path.
    const docs = SETTING_DOCS[path] ?? { label: path, description: "" };
    if (def.typeName === "ZodEnum") fields.push({ ...docs, path, kind: "choice", options: def.values as string[] });
    else if (def.typeName === "ZodString") fields.push({ ...docs, path, kind: "choice", options: words ?? [] });
    else if (def.typeName === "ZodBoolean") fields.push({ ...docs, path, kind: "boolean" });
    else if (def.typeName === "ZodArray") {
      const item = defOf(unwrap(def.type as z.ZodTypeAny));
      fields.push({ ...docs, path, kind: "choices", options: item.typeName === "ZodEnum" ? (item.values as string[]) : (words ?? []) });
    } else if (def.typeName === "ZodNumber") {
      const checks = (def.checks as Array<{ kind: string; value?: number; inclusive?: boolean }>) ?? [];
      const field: SettingField & { kind: "number" } = { ...docs, path, kind: "number", integer: checks.some((check) => check.kind === "int") };
      for (const check of checks) {
        if (check.kind === "min" && check.value !== undefined) field.min = check.inclusive === false ? check.value + (field.integer ? 1 : 0) : check.value;
        if (check.kind === "max" && check.value !== undefined) field.max = check.value;
      }
      if (path === "retentionMinimumYears") field.min = Math.max(field.min ?? 0, regulatory.retentionMinimumYears.value);
      if (path === "validationReportCommitteeMonths") field.max = Math.min(field.max ?? Infinity, regulatory.validationReportCommitteeMonths.value);
      fields.push(field);
    }
  };
  walk(FrameworkSettingsSchema, "");
  return fields;
};

/**
 * The settings a framework version puts to the RMCB: everything the bank
 * may set in its published control profile, taken from `profile` (the one
 * in force), in the shape the runtime gate loads from a published framework.
 */
export const controlProfileSettings = (profile: ControlProfile): Record<string, unknown> => {
  const settings = {
    byTier: profile.byTier,
    retentionMinimumYears: profile.retentionMinimumYears,
    validationReportCommitteeMonths: profile.validationReportCommitteeMonths,
    reportingPeriodDays: profile.reportingPeriodDays,
    humanHandoff: profile.humanHandoff,
    tierReview: profile.tierReview,
    continuityExerciseMaxAgeDays: profile.continuityExerciseMaxAgeDays,
    datasetLineageModelTypes: profile.datasetLineageModelTypes,
    grievance: profile.grievance
  };
  // Never publish settings the gate would then reject.
  return PublishedOverridesSchema.parse(JSON.parse(JSON.stringify(settings))) as Record<string, unknown>;
};

const cloneProfile = (profile: ControlProfile): ControlProfile => ({
  ...profile,
  byTier: {
    LOW: { ...profile.byTier.LOW },
    MEDIUM: { ...profile.byTier.MEDIUM },
    HIGH: { ...profile.byTier.HIGH },
    CRITICAL: { ...profile.byTier.CRITICAL }
  },
  vendorDueDiligence: {
    ...profile.vendorDueDiligence,
    origins: [...profile.vendorDueDiligence.origins],
    explainabilityFloorByTransparency: { ...profile.vendorDueDiligence.explainabilityFloorByTransparency }
  },
  humanHandoff: { ...profile.humanHandoff, handlerRoles: [...profile.humanHandoff.handlerRoles] },
  datasetLineageModelTypes: [...profile.datasetLineageModelTypes],
  grievance: { ...profile.grievance },
  tierReview: {
    ...profile.tierReview,
    earlyReviewBreachSeverities: [...profile.tierReview.earlyReviewBreachSeverities],
    earlyReviewChangeCategories: [...profile.tierReview.earlyReviewChangeCategories]
  },
  adjustments: []
});

/**
 * Resolves the effective profile. `published` is the tenant's published
 * framework overrides (absent → baseline). Invalid input never partially
 * applies: it falls back to the whole baseline and says so.
 */
export const resolveControlProfile = (published?: unknown, base: PolicyBase = BUNDLED_POLICY): ControlProfile => {
  if (published === undefined || published === null) return cloneProfile(base.baseline);

  const parsed = PublishedOverridesSchema.safeParse(published);
  if (!parsed.success) {
    return {
      ...cloneProfile(base.baseline),
      source: "BASELINE_INVALID_PUBLISHED",
      adjustments: parsed.error.issues.map(
        (issue) => `published control profile rejected at ${issue.path.join(".") || "(root)"}: ${issue.message}`
      )
    };
  }

  const overrides = parsed.data;
  const profile = cloneProfile(base.baseline);
  profile.approved = true;
  profile.source = "PUBLISHED";
  for (const tier of Object.keys(profile.byTier) as CatalogTier[]) {
    const merged = TierControlsSchema.safeParse({ ...profile.byTier[tier], ...overrides.byTier?.[tier] });
    if (!merged.success) {
      return {
        ...cloneProfile(base.baseline),
        source: "BASELINE_INVALID_PUBLISHED",
        adjustments: [`published control profile rejected at byTier.${tier}: ${describe(merged.error)}`]
      };
    }
    profile.byTier[tier] = merged.data;
  }
  if (overrides.validationReportCommitteeMonths !== undefined) {
    profile.validationReportCommitteeMonths = overrides.validationReportCommitteeMonths;
  }
  if (overrides.retentionMinimumYears !== undefined) profile.retentionMinimumYears = overrides.retentionMinimumYears;
  if (overrides.reportingPeriodDays !== undefined) profile.reportingPeriodDays = overrides.reportingPeriodDays;
  if (overrides.humanHandoff) profile.humanHandoff = { ...profile.humanHandoff, ...overrides.humanHandoff };
  if (overrides.tierReview) profile.tierReview = { ...profile.tierReview, ...overrides.tierReview };
  if (overrides.continuityExerciseMaxAgeDays !== undefined) profile.continuityExerciseMaxAgeDays = overrides.continuityExerciseMaxAgeDays;
  if (overrides.datasetLineageModelTypes) profile.datasetLineageModelTypes = [...overrides.datasetLineageModelTypes];
  if (overrides.grievance) profile.grievance = { ...profile.grievance, ...overrides.grievance };
  return holdToRegulation(profile, base.regulatory);
};
