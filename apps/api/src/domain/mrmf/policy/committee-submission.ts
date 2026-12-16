import { addCalendarMonths } from "./calendar.js";

// RBI MRMF §33 (finding F12): validation findings reach the oversight
// committee within the profile's months of the validation report. The
// deadline is met only by a submission the committee acknowledged by then;
// a report merely finalised, or submitted but never acknowledged, is not.

export type CommitteeSubmissionState = {
  validationCompletedAt?: string | null;
  submittedAt?: string | null;
  acknowledgedAt?: string | null;
};

export type CommitteeSubmissionStatus =
  | "NOT_APPLICABLE"
  | "OPEN"
  | "ACKNOWLEDGED_ON_TIME"
  | "ACKNOWLEDGED_LATE"
  | "BREACHED";

export type CommitteeSubmissionAssessment = {
  status: CommitteeSubmissionStatus;
  deadline: Date | null;
  /** Late or overdue: the §33 deadline was not met. */
  breached: boolean;
  daysOverdue: number | null;
  daysRemaining: number | null;
};

const DAY_MS = 86_400_000;

export const evaluateCommitteeSubmission = (
  state: CommitteeSubmissionState,
  committeeMonths: number,
  asOf: Date
): CommitteeSubmissionAssessment => {
  if (!state.validationCompletedAt) {
    return {
      status: "NOT_APPLICABLE",
      deadline: null,
      breached: false,
      daysOverdue: null,
      daysRemaining: null
    };
  }
  const deadline = addCalendarMonths(
    new Date(state.validationCompletedAt),
    committeeMonths
  );
  if (state.submittedAt && state.acknowledgedAt) {
    const late = new Date(state.acknowledgedAt).getTime() - deadline.getTime();
    return late > 0
      ? {
          status: "ACKNOWLEDGED_LATE",
          deadline,
          breached: true,
          daysOverdue: Math.ceil(late / DAY_MS),
          daysRemaining: null
        }
      : {
          status: "ACKNOWLEDGED_ON_TIME",
          deadline,
          breached: false,
          daysOverdue: null,
          daysRemaining: null
        };
  }
  const remaining = deadline.getTime() - asOf.getTime();
  return remaining < 0
    ? {
        status: "BREACHED",
        deadline,
        breached: true,
        daysOverdue: Math.ceil(-remaining / DAY_MS),
        daysRemaining: null
      }
    : {
        status: "OPEN",
        deadline,
        breached: false,
        daysOverdue: null,
        daysRemaining: Math.floor(remaining / DAY_MS)
      };
};

/** Why a submission or acknowledgement cannot be recorded (in order, never in the future, never before the report). */
export const evaluateCommitteeSubmissionRecord = (
  state: CommitteeSubmissionState,
  record: { submittedAt?: string; acknowledgedAt?: string },
  asOf: Date
): string[] => {
  const errors: string[] = [];
  if (!state.validationCompletedAt)
    errors.push("no validation report has been finalised yet");
  const at = (value: string | undefined | null) =>
    value ? new Date(value).getTime() : null;
  const completed = at(state.validationCompletedAt);
  const submitted = at(record.submittedAt ?? state.submittedAt);
  const acknowledged = at(record.acknowledgedAt);
  for (const [name, value] of [
    ["submittedAt", at(record.submittedAt)],
    ["acknowledgedAt", acknowledged]
  ] as const) {
    if (value === null) continue;
    if (Number.isNaN(value)) errors.push(`${name} is not a date`);
    else if (value > asOf.getTime()) errors.push(`${name} is in the future`);
  }
  if (
    record.submittedAt &&
    completed !== null &&
    submitted !== null &&
    submitted < completed
  ) {
    errors.push("the submission cannot precede the validation report");
  }
  if (record.acknowledgedAt) {
    if (submitted === null)
      errors.push("record the submission before its acknowledgement");
    else if (acknowledged !== null && acknowledged < submitted)
      errors.push("the acknowledgement cannot precede the submission");
  }
  return errors;
};
