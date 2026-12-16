// RBI MRMF §25 (finding F12): an AI-related grievance is investigated, a
// remedy is applied and recorded, and only then is it resolved and closed;
// grievances that repeat for one model and category are a systemic trend.

export type GrievanceStatus =
  | "OPEN"
  | "UNDER_REVIEW"
  | "INVESTIGATING"
  | "REMEDY_APPLIED"
  | "RESOLVED"
  | "ESCALATED"
  | "CLOSED";

const NEXT: Record<GrievanceStatus, readonly GrievanceStatus[]> = {
  OPEN: ["UNDER_REVIEW", "ESCALATED"],
  UNDER_REVIEW: ["INVESTIGATING", "RESOLVED", "ESCALATED"],
  INVESTIGATING: ["REMEDY_APPLIED", "RESOLVED", "ESCALATED"],
  REMEDY_APPLIED: ["RESOLVED", "ESCALATED"],
  ESCALATED: ["INVESTIGATING", "REMEDY_APPLIED", "RESOLVED"],
  RESOLVED: ["CLOSED", "INVESTIGATING"],
  CLOSED: []
};

/** Why a grievance may not move from `from` to `to` with this remedy and resolution; empty when it may. */
export const evaluateGrievanceTransition = (
  from: GrievanceStatus,
  to: GrievanceStatus,
  record: {
    remedy?: string | null | undefined;
    resolution?: string | null | undefined;
  }
): string[] => {
  if (from === to) return [];
  const errors: string[] = [];
  if (!NEXT[from].includes(to))
    errors.push(`a ${from} grievance cannot move to ${to}`);
  if (to === "REMEDY_APPLIED" && !record.remedy?.trim())
    errors.push("record the remedy applied");
  if ((to === "RESOLVED" || to === "CLOSED") && !record.resolution?.trim())
    errors.push("record the resolution");
  return errors;
};

export type SystemicTrendPolicy = {
  systemicTrendThreshold: number;
  systemicTrendWindowDays: number;
};

/** A model and category with this many grievances in the window form a systemic trend. */
export const isSystemicTrend = (
  grievancesInWindow: number,
  policy: SystemicTrendPolicy
): boolean => grievancesInWindow >= policy.systemicTrendThreshold;
