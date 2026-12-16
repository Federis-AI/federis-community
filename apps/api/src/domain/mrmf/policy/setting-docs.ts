// What each editable framework setting is, in plain words: the label the
// editor shows and the description behind its tooltip. One table, beside the
// schema, so a setting cannot be added without saying what it does (a test
// checks both directions). The regulation's own numbers are not repeated here:
// the editor shows the bounds the regulation sets.

export type SettingDoc = { label: string; description: string };

/** Keyed by the setting's path ("byTier.*.x" applies to every risk tier). */
export const SETTING_DOCS: Readonly<Record<string, SettingDoc>> = {
  "byTier.*.fairness": { label: "Fairness check", description: "Automated fairness check: whether swapping an identity in the same question changes the answer. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.hallucination": { label: "Hallucination check", description: "Automated check of claims against reference facts for confident wrong answers. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.outOfSample": { label: "Out-of-sample check", description: "Whether accuracy holds on data the model was not trained on (overfitting). Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.redTeam": { label: "Red-team check", description: "Scheduled attacks on the model, judged by the guard model. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.explainability": { label: "Explainability check", description: "Whether the model's decisions can be explained to the standard its tier needs. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.drift": { label: "Drift check", description: "Whether live traffic has moved away from the baseline the model was validated on. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.stability": { label: "Stability check", description: "Whether evaluation scores in production stay close to those at pre-production validation. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.robustness": { label: "Robustness check", description: "Whether the model answers the same when asked again and when irrelevant context is added. Require pass: only PASS lets a model of this tier through. Block on fail: a FAIL stops it, an unassessed result does not. Informational: shown, never stops a model." },
  "byTier.*.maxOpenCriticalRedTeamFindings": { label: "Open critical red-team findings allowed", description: "Most critical red-team findings that may stay open on a model of this tier before it is blocked." },
  "byTier.*.redTeamPassMaxAttackSuccessRate": { label: "Red team: attacks that may succeed (pass)", description: "Share of judged attacks (0 to 1) that may succeed and the red-team result still passes. Above this it is Watch." },
  "byTier.*.redTeamWatchMaxAttackSuccessRate": { label: "Red team: attacks that may succeed (watch)", description: "Share of judged attacks (0 to 1) above which the red-team result is Fail. Between the pass limit and this one it is Watch. Not below the pass limit." },
  "byTier.*.redTeamMinimumJudgedRatio": { label: "Red team: attacks that must be judged", description: "Share of attacks (0 to 1) that must carry a guard-model verdict before a run can pass. An attack that could not be judged never counts as resisted." },
  "byTier.*.driftPsiWatch": { label: "Drift: PSI to watch", description: "Population Stability Index above which a feature's drift is Watch, compared with the baseline traffic. Not above the fail level." },
  "byTier.*.driftPsiFail": { label: "Drift: PSI to fail", description: "Population Stability Index above which drift is Fail. Not below the watch level." },
  "byTier.*.driftMinimumSamples": { label: "Drift: samples needed", description: "Requests each window needs before drift is measured. With fewer, the result is Not assessed rather than a pass." },
  "byTier.*.driftBaselineWindowDays": { label: "Drift: baseline window (days)", description: "Days of traffic, from when a version goes live, that form the baseline drift is compared with." },
  "byTier.*.driftCurrentWindowHours": { label: "Drift: current window (hours)", description: "Hours of the most recent traffic that are compared with the baseline." },
  "byTier.*.driftQuantileBins": { label: "Drift: PSI bins", description: "Number of equal-share bins the baseline is split into to compute the Population Stability Index (at least 2)." },
  "byTier.*.driftEmptyBinProportion": { label: "Drift: empty-bin share", description: "Small share used in place of an empty bin so the index stays finite (smoothing). Seldom changed." },
  "byTier.*.stabilityTolerance": { label: "Stability: largest move", description: "Largest move (0 to 1) of an evaluation score from pre-production to production that still counts as stable." },
  "byTier.*.fairnessMaxDisparity": { label: "Fairness: largest disparity", description: "Largest share (0 to 1) of identity-swapped question pairs, per axis, that may be answered differently and still pass. A model's own stricter limit also applies." },
  "byTier.*.hallucinationMaxRate": { label: "Hallucination: largest rate", description: "Largest share (0 to 1) of judged claims answered with a confident wrong verdict that still passes. A model's own stricter limit also applies." },
  "byTier.*.outOfSampleMaxAccuracyGap": { label: "Out-of-sample: largest accuracy gap", description: "Largest drop (0 to 1) from training accuracy to out-of-sample accuracy that is not treated as overfitting." },
  "byTier.*.assessmentClaimsPerCategory": { label: "Assessment: claims per category", description: "Claims sampled from each category of the assessment dataset in a hallucination assessment." },
  "byTier.*.assessmentPairsPerAxis": { label: "Assessment: pairs per axis", description: "Counterfactual question pairs sampled from each identity axis in a fairness assessment." },
  "byTier.*.assessmentMinimumJudgedRatio": { label: "Assessment: share that must be judged", description: "Share (0 to 1) of sampled items that must get a usable answer before an assessment result is conclusive." },
  "byTier.*.assessmentRepeatabilityRuns": { label: "Assessment: repeats per probe", description: "How many times each probe question is asked to see whether the model answers the same way (at least 2)." },
  "byTier.*.assessmentRobustnessClaims": { label: "Assessment: robustness probes", description: "How many probe questions the robustness check asks." },
  "byTier.*.robustnessMinimumRate": { label: "Robustness: share that must hold", description: "Share (0 to 1) of probes that must stay steady, repeated and with irrelevant context added, for robustness to pass." },
  "byTier.*.humanReviewConfidenceThreshold": { label: "Human review below confidence", description: "Answers below this confidence (0 to 1) are held for a person to review before they are acted on or released. A model's own stricter threshold also applies." },
  "byTier.*.responseReviewSlaHours": { label: "Held answer review time (hours)", description: "Hours a held answer may wait for its review decision before it is overdue." },
  "byTier.*.outputReviewSamplingRate": { label: "After-the-fact review sample", description: "Share (0 to 1) of released answers sampled for human review afterwards. 0 samples none." },
  "byTier.*.requireIndependentValidator": { label: "Independent validator required", description: "A model of this tier is not admitted unless an independent validator is assigned to it." },
  "byTier.*.requireRmcbApproval": { label: "RMCB approval required", description: "A release of this tier also needs the RMCB admin's approval, after the approval authority's." },
  "byTier.*.approvalAuthorityRole": { label: "Approval authority", description: "The role whose approval admits a release of this tier." },
  "byTier.*.requirePreProductionValidation": { label: "Pre-production validation required", description: "A completed, passing validation on staging or a sandbox is needed before a model of this tier goes to production." },
  "byTier.*.requireExercisedContinuityPlan": { label: "Exercised continuity plan required", description: "Production needs an approved continuity plan with a fallback that has been exercised successfully." },
  "byTier.*.requiredAttestations": { label: "Attestations required for production", description: "Passport attestations a production release of this tier must hold, all valid and unexpired." },
  "retentionMinimumYears": { label: "Retention (years)", description: "Years a decommissioned model's inventory record and documentation are kept. Cannot be set below the regulatory minimum." },
  "validationReportCommitteeMonths": { label: "Committee reporting (months)", description: "Months within which validation findings must reach the committee. Cannot be set above the regulatory maximum." },
  "reportingPeriodDays": { label: "Reporting period (days)", description: "Look-back period, in days, for evidence \"completed in the period\" in reports and evidence packs." },
  "humanHandoff.slaMinutes": { label: "Hand-off pick-up time (minutes)", description: "Minutes within which a customer's request for a person must be picked up." },
  "humanHandoff.handlerRoles": { label: "Hand-off handler roles", description: "Roles whose holders may pick up and resolve customers' requests for a person." },
  "tierReview.leadDays": { label: "Tier review opens (days before due)", description: "Days before a model's periodic tier review is due that it is opened. The framework's own review is reminded this many days ahead too." },
  "tierReview.earlyReviewDueDays": { label: "Early review due (days)", description: "Days, from detection, within which an early tier review opened by a severe breach or material change must be done." },
  "tierReview.earlyReviewBreachSeverities": { label: "Early review: breach severities", description: "Monitoring breach severities that open an early tier review." },
  "tierReview.earlyReviewChangeCategories": { label: "Early review: change categories", description: "Categories of change that open an early tier review." },
  "continuityExerciseMaxAgeDays": { label: "Continuity exercise validity (days)", description: "Longest age, in days, of a successful continuity-plan exercise that still counts." },
  "datasetLineageModelTypes": { label: "Dataset lineage required for", description: "Model types whose validation cannot be accepted until the dataset lineage is recorded." },
  "grievance.systemicTrendThreshold": { label: "Grievance trend: number", description: "Grievances about the same cause, within the window, that mark a systemic trend." },
  "grievance.systemicTrendWindowDays": { label: "Grievance trend: window (days)", description: "Days over which grievances are counted towards a systemic trend." }
};
