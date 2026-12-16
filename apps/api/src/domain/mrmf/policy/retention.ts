// RBI MRMF §§23-24 (MRM-036/037/038): inventory and documentation are kept
// for at least ten years after the later of decommissioning and the end of
// any backup/benchmark use, and never purged while a legal hold is active.
// Pure: callers pass the resolved profile minimum (already held to the
// regulatory minimum when the profile was resolved) and the clock.

type DateInput = string | Date | null | undefined;

const toDate = (value: DateInput): Date | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const finiteOrZero = (value: number | null | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export type RetentionYearsInput = {
  /** The resolved control profile's retentionMinimumYears (never below the regulation). */
  profileMinimumYears: number;
  legalMinimumYears?: number | null;
  /** The model's own configured archival retention (archivalRetentionYears). */
  modelRetentionYears?: number | null;
};

/**
 * The longest applicable retention: profile, legal requirement or the
 * model's own. The profile minimum (held to the regulation when resolved)
 * is the floor; without a valid one there is nothing safe to compute, so it
 * throws rather than allow a purge on a zero-year retention.
 */
export const effectiveRetentionYears = (input: RetentionYearsInput): number => {
  if (!Number.isFinite(input.profileMinimumYears) || input.profileMinimumYears <= 0) {
    throw new Error(`retention cannot be computed without a valid profile minimum (got ${input.profileMinimumYears})`);
  }
  return Math.max(
    input.profileMinimumYears,
    finiteOrZero(input.legalMinimumYears),
    finiteOrZero(input.modelRetentionYears)
  );
};

export type RetainUntilInput = RetentionYearsInput & {
  decommissionedAt: DateInput;
  backupReferenceEndedAt: DateInput;
  /** Kept as a backup/benchmark after decommissioning. */
  retainedAsBackupReference?: boolean;
};

/**
 * Retain-until = later of the decommission date and the backup/benchmark end
 * date, plus the effective retention years. Returns null when retention has
 * not started (not decommissioned, or still a backup/benchmark) or an anchor
 * is unparseable; callers treat null as "cannot be purged".
 */
export const computeRetainUntil = (input: RetainUntilInput): Date | null => {
  const decommissionedAt = toDate(input.decommissionedAt);
  if (!decommissionedAt) return null;
  const backupEndedAt = toDate(input.backupReferenceEndedAt);
  if (input.backupReferenceEndedAt != null && !backupEndedAt) return null;
  if (input.retainedAsBackupReference && !backupEndedAt) return null;

  const anchor = backupEndedAt && backupEndedAt > decommissionedAt ? backupEndedAt : decommissionedAt;
  const retainUntil = new Date(anchor.getTime());
  // setUTCFullYear rolls 29 February forward to 1 March, which never
  // shortens the window (a month-end clamp to 28 February would).
  retainUntil.setUTCFullYear(retainUntil.getUTCFullYear() + effectiveRetentionYears(input));
  return retainUntil;
};

export type PurgeLegalHold = { active: boolean; reason: string; setBy?: string; setAt?: string };

/** The retention-relevant slice of a model's MRMF record. */
export type PurgeRecord = {
  lifecycleState: string;
  decommissionedAt: string | null;
  archivalRetainUntil: string | null;
  archivalRetentionYears?: number | null;
  legalRetentionYears?: number | null;
  retainedAsBackupReference?: boolean;
  backupReferenceEndedAt?: string | null;
  legalHold?: PurgeLegalHold | null;
};

export type PurgeBlockCode =
  | "NO_GOVERNANCE_RECORD"
  | "NOT_DECOMMISSIONED"
  | "LEGAL_HOLD"
  | "BACKUP_REFERENCE_IN_USE"
  | "RETAIN_UNTIL_MISSING"
  | "DECOMMISSION_DATE_MISSING"
  | "WITHIN_RETENTION";

export type PurgeDecision = {
  allowed: boolean;
  code: PurgeBlockCode | null;
  reason: string | null;
  /** The retain-until the decision used (ISO), when one could be established. */
  retainUntil: string | null;
};

const blocked = (code: PurgeBlockCode, reason: string, retainUntil: Date | null = null): PurgeDecision => ({
  allowed: false,
  code,
  reason,
  retainUntil: retainUntil ? retainUntil.toISOString() : null
});

/**
 * Whether a model's inventory record and documentation may be purged now.
 * Fails closed: anything that cannot be established blocks. The stored
 * retain-until is only trusted when it is at least as late as the rule
 * requires, so editing it earlier cannot shorten retention.
 */
export const evaluatePurge = (input: {
  mrmf: PurgeRecord | null | undefined;
  now: Date;
  /** The resolved control profile's retentionMinimumYears. */
  profileMinimumYears: number;
}): PurgeDecision => {
  const { mrmf, now } = input;
  if (!mrmf) {
    return blocked(
      "NO_GOVERNANCE_RECORD",
      "Model has no MRMF governance record — decommission/retention status cannot be verified."
    );
  }
  if (mrmf.lifecycleState !== "DECOMMISSIONED") {
    return blocked(
      "NOT_DECOMMISSIONED",
      `Model must be decommissioned before it can be purged (current lifecycleState=${mrmf.lifecycleState}). Use POST /api/admin/models/:modelId/decommission first.`
    );
  }
  if (mrmf.legalHold?.active) {
    return blocked("LEGAL_HOLD", `Model is under legal hold (${mrmf.legalHold.reason}); it cannot be purged until the hold is cleared.`);
  }
  if (mrmf.retainedAsBackupReference && !mrmf.backupReferenceEndedAt) {
    return blocked(
      "BACKUP_REFERENCE_IN_USE",
      "Model is still retained as a backup/benchmark; its retention period starts only when that use is recorded as ended."
    );
  }

  const stored = toDate(mrmf.archivalRetainUntil);
  if (!stored) {
    return blocked(
      "RETAIN_UNTIL_MISSING",
      "Model is decommissioned but has no valid archivalRetainUntil recorded — retention cannot be verified, so purge is blocked."
    );
  }
  const years = effectiveRetentionYears({
    profileMinimumYears: input.profileMinimumYears,
    legalMinimumYears: mrmf.legalRetentionYears ?? null,
    modelRetentionYears: mrmf.archivalRetentionYears ?? null
  });
  // A legacy record without a decommission date cannot show that its
  // stored retain-until meets today's retention rule (it may have been set
  // under a shorter one), so it is not purged until the date is recorded.
  if (!mrmf.decommissionedAt) {
    return blocked(
      "DECOMMISSION_DATE_MISSING",
      "Model has no recorded decommission date — its retention cannot be verified against the current rule, so purge is blocked. Record the decommission (POST /api/admin/models/:modelId/decommission) first."
    );
  }
  const required = computeRetainUntil({
    decommissionedAt: mrmf.decommissionedAt,
    backupReferenceEndedAt: mrmf.backupReferenceEndedAt ?? null,
    retainedAsBackupReference: mrmf.retainedAsBackupReference ?? false,
    profileMinimumYears: years
  });
  if (!required) {
    return blocked(
      "RETAIN_UNTIL_MISSING",
      "Model retention dates cannot be parsed — retention cannot be verified, so purge is blocked."
    );
  }
  const retainUntil = required > stored ? required : stored;
  if (now < retainUntil) {
    return blocked(
      "WITHIN_RETENTION",
      `Model is still within its ${years}-year archival retention window (retain until ${retainUntil.toISOString()}).`,
      retainUntil
    );
  }
  return { allowed: true, code: null, reason: null, retainUntil: retainUntil.toISOString() };
};
