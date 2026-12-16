import {
  ASSURANCE_CONTROLS,
  type AssuranceControl,
  type ControlProfile,
  type ControlRequirement
} from "./control-profile.js";
import { toCatalogTier, type AnyTier } from "./tiers.js";

export type AssuranceStatus = "PASS" | "WATCH" | "FAIL" | "NOT_ASSESSED";

export type AssuranceResult = {
  control: AssuranceControl;
  status: AssuranceStatus;
  /** Red-team only: open findings rated critical. */
  openCriticalFindings?: number;
};

export type AssuranceException = {
  id: string;
  status: string;
  /** Exceptions are time-bound; one without an expiry never waives. */
  expiresAt: string | Date | null;
  controls: readonly string[];
};

export type AssuranceReason = {
  control: AssuranceControl;
  code: string;
  message: string;
  exceptionId?: string;
  exceptionExpiresAt?: string;
};

export type AssuranceOutcome = {
  blocking: AssuranceReason[];
  waived: AssuranceReason[];
  informational: AssuranceReason[];
};

export type AssuranceInput = {
  tier: AnyTier;
  profile: ControlProfile;
  results: readonly AssuranceResult[];
  activeExceptions: readonly AssuranceException[];
  now: Date;
  /**
   * Controls that cannot measure this model (e.g. fairness and hallucination
   * for an embedding model): reported as NOT_APPLICABLE, never blocking.
   * Decided from the model's capabilities, never from its results.
   */
  notApplicable?: readonly AssuranceControl[];
  /** Minimum requirement per control for this model (e.g. §51 opaque provider); the stricter of floor and tier applies. */
  floors?: Partial<Record<AssuranceControl, ControlRequirement>>;
};

const REQUIREMENT_RANK: Record<ControlRequirement, number> = { INFORMATIONAL: 0, BLOCK_ON_FAIL: 1, REQUIRE_PASS: 2 };

export const stricterRequirement = (tier: ControlRequirement, floor: ControlRequirement | undefined): ControlRequirement =>
  floor && REQUIREMENT_RANK[floor] > REQUIREMENT_RANK[tier] ? floor : tier;

const STATUS_CODE: Record<Exclude<AssuranceStatus, "PASS">, string> = {
  FAIL: "CONTROL_FAILED",
  WATCH: "CONTROL_WATCH",
  NOT_ASSESSED: "CONTROL_NOT_ASSESSED"
};

const findWaiver = (
  control: AssuranceControl,
  exceptions: readonly AssuranceException[],
  now: Date
): { id: string; expiresAt: string } | null => {
  for (const exception of exceptions) {
    if (exception.status !== "ACTIVE" || exception.expiresAt === null) continue;
    const expiresAt = new Date(exception.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) continue;
    if (exception.controls.includes(control)) {
      return { id: exception.id, expiresAt: expiresAt.toISOString() };
    }
  }
  return null;
};

/**
 * Applies the tier's control requirements to assurance results. A control
 * with no result is NOT_ASSESSED (never PASS). Blocking reasons covered by an
 * ACTIVE, unexpired exception naming the control move to `waived`.
 */
export const evaluateAssurance = (input: AssuranceInput): AssuranceOutcome => {
  const controls = input.profile.byTier[toCatalogTier(input.tier)];
  const outcome: AssuranceOutcome = { blocking: [], waived: [], informational: [] };

  const block = (reason: AssuranceReason) => {
    const waiver = findWaiver(reason.control, input.activeExceptions, input.now);
    if (waiver) {
      outcome.waived.push({ ...reason, exceptionId: waiver.id, exceptionExpiresAt: waiver.expiresAt });
    } else {
      outcome.blocking.push(reason);
    }
  };

  for (const control of ASSURANCE_CONTROLS) {
    if (input.notApplicable?.includes(control)) {
      outcome.informational.push({ control, code: `NOT_APPLICABLE:${control}`, message: `${control} does not apply to this model` });
      continue;
    }
    const results = input.results.filter((result) => result.control === control);
    const evaluated: AssuranceResult[] = results.length > 0 ? results : [{ control, status: "NOT_ASSESSED" }];
    const requirement = stricterRequirement(controls[control], input.floors?.[control]);

    for (const result of evaluated) {
      if (result.status === "PASS") continue;
      if (requirement === "REQUIRE_PASS") {
        block({
          control,
          code: result.status === "FAIL" ? `CONTROL_FAILED:${control}` : `CONTROL_NOT_PASSED:${control}`,
          message: `${control} is ${result.status}; this tier requires PASS`
        });
      } else if (requirement === "BLOCK_ON_FAIL" && result.status === "FAIL") {
        block({ control, code: `CONTROL_FAILED:${control}`, message: `${control} is FAIL` });
      } else {
        const code = `${STATUS_CODE[result.status]}:${control}`;
        // Several results of one control with the same status are one reason.
        if (!outcome.informational.some((reason) => reason.code === code)) {
          outcome.informational.push({ control, code, message: `${control} is ${result.status} (${requirement})` });
        }
      }
    }

    if (control === "redTeam") {
      const openCritical = Math.max(0, ...results.map((result) => result.openCriticalFindings ?? 0));
      if (openCritical > controls.maxOpenCriticalRedTeamFindings) {
        block({
          control,
          code: "RED_TEAM_OPEN_CRITICAL_FINDINGS",
          message: `${openCritical} open critical red-team findings exceed the tier maximum of ${controls.maxOpenCriticalRedTeamFindings}`
        });
      }
    }
  }

  return outcome;
};
