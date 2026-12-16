// Independence of validation and approval (MRMF §§7(8), 15, 29-32). A role
// that is not really assigned is reported separately: "nobody" is never
// treated as "independent".

export type IndependenceInput = {
  validatorId: string | null | undefined;
  ownerId: string | null | undefined;
  developerIds: ReadonlyArray<string | null | undefined>;
  /** Who asked for the decision; omitted when not part of the decision. */
  requesterId?: string | null;
  /** Who approves; omitted when not part of the decision. */
  approverId?: string | null;
};

export type IndependenceResult = {
  independent: boolean;
  conflicts: string[];
  /** Roles with no real person assigned: validator, owner, developer, approver, requester. */
  unassigned: string[];
};

/** Values that name nobody (the catalog's defaults for an unassigned party), compared lower-cased and trimmed. */
export const IDENTITY_PLACEHOLDERS: readonly string[] = ["", "unassigned", "unspecified"];
const PLACEHOLDERS = new Set(IDENTITY_PLACEHOLDERS);

const normalise = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return PLACEHOLDERS.has(trimmed.toLowerCase()) ? null : trimmed;
};

const same = (left: string | null, right: string | null): boolean =>
  left !== null && right !== null && left.toLowerCase() === right.toLowerCase();

/** False for null, blank and placeholder ids such as "Unassigned" (mirrored by migration 0122). */
export const isRealIdentity = (value: string | null | undefined): boolean => normalise(value) !== null;

/** True when both ids name the same real person (placeholders never match). */
export const sameIdentity = (left: string | null | undefined, right: string | null | undefined): boolean =>
  same(normalise(left), normalise(right));

export const evaluateIndependence = (input: IndependenceInput): IndependenceResult => {
  const validator = normalise(input.validatorId);
  const owner = normalise(input.ownerId);
  const developers = input.developerIds.map(normalise).filter((id): id is string => id !== null);
  // A party passed as null is required but unrecorded; one left undefined is not part of this check.
  const requesterGiven = input.requesterId !== undefined;
  const approverGiven = input.approverId !== undefined;
  const requester = normalise(input.requesterId);
  const approver = normalise(input.approverId);

  const unassigned: string[] = [];
  if (validator === null) unassigned.push("validator");
  if (owner === null) unassigned.push("owner");
  if (developers.length === 0) unassigned.push("developer");
  if (approverGiven && approver === null) unassigned.push("approver");
  if (requesterGiven && requester === null) unassigned.push("requester");

  const conflicts: string[] = [];
  if (same(validator, owner)) conflicts.push(`validator ${validator} is the model owner`);
  if (developers.some((developer) => same(validator, developer))) {
    conflicts.push(`validator ${validator} is a model developer`);
  }
  if (same(validator, requester)) conflicts.push(`validator ${validator} is the requester`);
  if (same(approver, validator)) conflicts.push(`approver ${approver} is the validator`);
  if (same(approver, owner)) conflicts.push(`approver ${approver} is the model owner`);
  if (developers.some((developer) => same(approver, developer))) {
    conflicts.push(`approver ${approver} is a model developer`);
  }
  if (same(approver, requester)) conflicts.push(`approver ${approver} is the requester`);

  return { independent: conflicts.length === 0 && unassigned.length === 0, conflicts, unassigned };
};
