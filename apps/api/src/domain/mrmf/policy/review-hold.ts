// RBI MRMF §§60-61 (finding F12): human oversight of individual answers. A
// model's approved use case says how much a human must be involved; when it
// is "human in the loop", an answer is held for a reviewer instead of being
// returned whenever the decision it supports is determinative or the model
// is not confident enough, and every answer is held when the use case
// requires confirmation.

export type HumanOversightMode =
  "HUMAN_IN_LOOP" | "HUMAN_ON_LOOP" | "HUMAN_IN_COMMAND";
export type DecisionType = "ADVISORY" | "INFLUENTIAL" | "DETERMINATIVE";

export type UseCaseOversight = {
  useCaseId: string;
  humanOversightMode: HumanOversightMode;
  decisionType: DecisionType;
  confirmationRequired: boolean;
};

const MODE_RANK: Record<HumanOversightMode, number> = {
  HUMAN_IN_COMMAND: 0,
  HUMAN_ON_LOOP: 1,
  HUMAN_IN_LOOP: 2
};
const DECISION_RANK: Record<DecisionType, number> = {
  ADVISORY: 0,
  INFLUENTIAL: 1,
  DETERMINATIVE: 2
};

/**
 * A model serves several use cases and a request does not say which: the
 * strictest one governs (confirmation, then oversight mode, then decision
 * type). Null when the model has none recorded.
 */
export const strictestOversight = (
  useCases: readonly UseCaseOversight[]
): UseCaseOversight | null =>
  useCases.reduce<UseCaseOversight | null>((strictest, candidate) => {
    if (!strictest) return candidate;
    const score = (useCase: UseCaseOversight) =>
      (useCase.confirmationRequired ? 100 : 0) +
      MODE_RANK[useCase.humanOversightMode] * 10 +
      DECISION_RANK[useCase.decisionType];
    return score(candidate) > score(strictest) ? candidate : strictest;
  }, null);

/** Whether an answer under this oversight might be held: its tokens must not be streamed before the decision. */
export const mayHoldAnswers = (oversight: UseCaseOversight | null): boolean =>
  Boolean(
    oversight &&
    (oversight.confirmationRequired ||
      oversight.humanOversightMode === "HUMAN_IN_LOOP")
  );

/** Why an answer must wait for a reviewer, or null when it may be returned. */
export const reviewHoldReason = (
  oversight: UseCaseOversight | null,
  confidence: number,
  threshold: number
): string | null => {
  if (!oversight) return null;
  if (oversight.confirmationRequired)
    return "the use case requires a reviewer to confirm every answer";
  if (oversight.humanOversightMode !== "HUMAN_IN_LOOP") return null;
  if (oversight.decisionType === "DETERMINATIVE")
    return "the answer supports a determinative decision under human-in-the-loop oversight";
  if (confidence < threshold) {
    return `the answer's confidence ${confidence.toFixed(2)} is below the review threshold ${threshold} under human-in-the-loop oversight`;
  }
  return null;
};
