import { describe, expect, it } from "vitest";

import { BASELINE_CONTROL_PROFILE, evaluateAssurance, evaluateIndependence } from "../src/domain/mrmf/policy/index.js";
import { holdsNamedRole, holdsRequiredRole } from "../src/routes/access-control.js";

describe("MRMF policy kernel hardening", () => {
  it("the bundled control profile cannot be changed in place, at any depth", () => {
    expect(Object.isFrozen(BASELINE_CONTROL_PROFILE.byTier.HIGH)).toBe(true);
    expect(Object.isFrozen(BASELINE_CONTROL_PROFILE.byTier.HIGH.requiredAttestations)).toBe(true);
    expect(() => {
      (BASELINE_CONTROL_PROFILE.byTier.HIGH as { fairnessMaxDisparity: number }).fairnessMaxDisparity = 1;
    }).toThrow(TypeError);
  });

  it("reports one informational reason per control and status", () => {
    const outcome = evaluateAssurance({
      tier: "LOW",
      profile: BASELINE_CONTROL_PROFILE,
      results: [
        { control: "robustness", status: "WATCH" },
        { control: "robustness", status: "WATCH" }
      ],
      activeExceptions: [],
      now: new Date("2026-10-19T00:00:00Z")
    });
    expect(outcome.informational.filter((reason) => reason.code.endsWith(":robustness"))).toHaveLength(1);
  });

  it("checks a requester or approver only when one is passed (null = required but unrecorded)", () => {
    const parties = { validatorId: "val-1", ownerId: "own-1", developerIds: ["dev-1"] };
    expect(evaluateIndependence({ ...parties, requesterId: undefined }).unassigned).toEqual([]);
    expect(evaluateIndependence({ ...parties, requesterId: null }).unassigned).toEqual(["requester"]);
  });

  it("the RMCB admin role also answers to its former name, RMCB member", () => {
    expect(holdsRequiredRole(["RMCB_MEMBER"], ["RMCB_ADMIN"])).toBe(true);
    expect(holdsNamedRole(["RMCB_ADMIN"], "RMCB_MEMBER")).toBe(true);
    expect(holdsRequiredRole(["PLATFORM_ADMIN"], ["RMCB_ADMIN"])).toBe(false);
  });
});
