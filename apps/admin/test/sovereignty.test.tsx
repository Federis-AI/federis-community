import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { barHeights, controlsTone, geofenceProblem, permitLabel, permitTone, policySwitches, REGULATION_FRAMEWORKS, regionsInUse, ROUTING_REFRESH_MS, ROUTING_WINDOWS, share } from "../src/lib/sovereignty.js";

// Sovereignty Enforcement: how the overview reads, and that the page holds no stand-in data.

const region = (name: string, users: number, tenants: number, requests: number) => ({ region: name, users, tenants, requests, denied: 0, sovereigntyDenied: 0, permitted: null });

describe("Reading a region", () => {
  it("words and tones whether the policy permits it", () => {
    expect(permitLabel(true)).toBe("Permitted");
    expect(permitLabel(false)).toBe("Not permitted");
    expect(permitLabel(null)).toBe("No policy");
    expect(permitTone(true)).toBe("success");
    expect(permitTone(false)).toBe("danger");
    expect(permitTone(null)).toBe("neutral");
  });

  it("keeps only regions with a user, a tenant or a request", () => {
    expect(regionsInUse([region("IN", 2, 1, 0), region("EU", 0, 0, 0), region("US", 0, 0, 5)]).map((item) => item.region)).toEqual(["IN", "US"]);
  });

  it("works out a share, and is zero for no requests", () => {
    expect(share(1, 4)).toBe(25);
    expect(share(0, 0)).toBe(0);
  });
});

describe("Reading the enforcement", () => {
  it("tones the sovereign controls state", () => {
    expect(controlsTone("ENABLED")).toBe("success");
    expect(controlsTone("DISABLED")).toBe("danger");
    expect(controlsTone("NOT_CONFIGURED")).toBe("warning");
  });

  it("lists the policy switches, with unconfigured ones as null", () => {
    const rows = policySwitches({ tenantIsolation: true, workspaceEntitlement: false, dataDomainIsolation: null, roleBasedModelAccess: true } as never);
    expect(rows.map((row) => row.on)).toEqual([true, false, null, true]);
  });
});

describe("Sovereignty Enforcement page", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("reads the live overview only, with no stand-in data", () => {
    const page = read("../src/pages/SovereigntyEnforcementPage.tsx");
    expect(page).toContain("fetchSovereigntyOverview");
    expect(page).not.toMatch(/mockData|isLiveMode|MOCK_|last known data/);
    expect(read("../src/components/sovereignty/ViolationsLog.tsx")).toContain("fetchSovereigntyViolations");
  });

  it("is routed from App with a way to open other pages", () => {
    expect(read("../src/App.tsx")).toMatch(/<SovereigntyEnforcementPage[^>]*onNavigate/s);
  });

  it("links to other pages only when the role can open them", () => {
    expect(read("../src/components/sovereignty/EnforcementPanel.tsx")).toContain('canOpen("policies")');
    expect(read("../src/components/sovereignty/RulesPanel.tsx")).toContain('canOpen("policy-lifecycle")');
  });
});

describe("New geofence rule", () => {
  it("needs a name and at least one permitted region", () => {
    expect(geofenceProblem({ name: "  ", regions: ["IN"] })).toMatch(/name/);
    expect(geofenceProblem({ name: "India only", regions: [] })).toMatch(/region/);
    expect(geofenceProblem({ name: "India only", regions: ["IN"] })).toBeUndefined();
  });
});

describe("Live routing", () => {
  it("scales bars to the busiest bucket across regions, and is flat when idle", () => {
    expect(barHeights([0, 2, 4], 4)).toEqual([0, 0.5, 1]);
    expect(barHeights([0, 0], 0)).toEqual([0, 0]);
  });

  it("offers windows up to a day and refreshes every 30 seconds", () => {
    expect(ROUTING_WINDOWS.map((window) => window.minutes)).toEqual([15, 60, 360, 1440]);
    expect(ROUTING_REFRESH_MS).toBe(30_000);
  });
});

describe("Regulatory compliance", () => {
  it("reads the RBI, DPDP and IT Act controls", () => {
    expect(REGULATION_FRAMEWORKS).toEqual(["RBI", "DPDP", "ITACT"]);
  });
});

describe("Sovereignty page parts", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("has a tab each for live routing and regulatory compliance, the latter only for a role that can open Compliance Controls", () => {
    const page = read("../src/pages/SovereigntyEnforcementPage.tsx");
    expect(page).toContain("Live routing");
    expect(page).toMatch(/canOpen\("compliance-controls"\)[^\n]*Regulatory compliance/);
  });

  it("creates a geofence rule as a draft policy, offered only to a role the API allows to create policies", () => {
    const rules = read("../src/components/sovereignty/RulesPanel.tsx");
    expect(rules).toContain("createGeofencePolicy");
    expect(rules).toContain("CREATE_CAPABILITY");
    expect(rules).toContain('canOpen("policy-lifecycle")');
    expect(read("../src/lib/api.ts")).toMatch(/type: "DATA_SOVEREIGNTY", content: \{ regions/);
  });

  it("keeps Add region as a preview that saves nothing and says so", () => {
    const regions = read("../src/components/sovereignty/RegionsTable.tsx");
    expect(regions).toContain("Preview only");
    expect(regions).not.toMatch(/fetch|postJson|createRegion/);
  });
});
