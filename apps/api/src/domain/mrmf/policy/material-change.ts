// RBI MRMF §§41-42 (finding F12): after a material change the model is
// revalidated and re-approved before it serves again. The pending flag
// clears only with a revalidation completed after the change and an
// approval given after it — never on the say-so of an edit.

export type MaterialChangeEvidence = {
  changedAt: string | null;
  /** Completion times of passing revalidations (pre-production validation, accepted validation cases). */
  revalidatedAt: ReadonlyArray<string>;
  /** Times of approvals (committee approval, approved v2 approval requests). */
  approvedAt: ReadonlyArray<string>;
};

/** Why the material-change flag may not be cleared yet; empty when it may. */
export const evaluateMaterialChangeClearance = (
  evidence: MaterialChangeEvidence
): string[] => {
  if (!evidence.changedAt) return ["no material change is recorded"];
  const changed = new Date(evidence.changedAt).getTime();
  const after = (times: ReadonlyArray<string>) =>
    times.some((time) => new Date(time).getTime() > changed);
  return [
    ...(after(evidence.revalidatedAt)
      ? []
      : ["no passing revalidation completed after the change"]),
    ...(after(evidence.approvedAt)
      ? []
      : ["no approval given after the change"])
  ];
};
