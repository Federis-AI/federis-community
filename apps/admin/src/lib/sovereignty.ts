import type { SovereigntyOverview } from "./api.js";
import type { GovTone } from "../components/governance-ui.js";

// Reading the sovereignty overview: the windows on offer, what a region's
// status means, and the figures the page leads with.

export const WINDOWS = [7, 30, 90] as const;
export const VIOLATIONS_PAGE_SIZE = 10;

export type Region = SovereigntyOverview["regions"][number];

export const permitTone = (permitted: boolean | null): GovTone => (permitted === null ? "neutral" : permitted ? "success" : "danger");
export const permitLabel = (permitted: boolean | null): string => (permitted === null ? "No policy" : permitted ? "Permitted" : "Not permitted");

/** A share of requests as a whole-number percentage; 0 for none. */
export const share = (part: number, total: number): number => (total > 0 ? Math.round((part / total) * 100) : 0);

/** Regions that have a user, a tenant or a request in the window. */
export const regionsInUse = (regions: readonly Region[]): Region[] => regions.filter((region) => region.users + region.tenants + region.requests > 0);

export const controlsTone = (state: SovereigntyOverview["enforcement"]["sovereignControls"]): GovTone =>
  state === "ENABLED" ? "success" : state === "DISABLED" ? "danger" : "warning";

export const controlsLabel: Record<SovereigntyOverview["enforcement"]["sovereignControls"], string> = {
  ENABLED: "Enabled",
  DISABLED: "Disabled",
  NOT_CONFIGURED: "Not configured"
};

/** The sovereign policy's switches as labelled rows. */
export const policySwitches = (enforcement: SovereigntyOverview["enforcement"]): Array<{ label: string; on: boolean | null }> => [
  { label: "Tenant isolation", on: enforcement.tenantIsolation },
  { label: "Workspace entitlement", on: enforcement.workspaceEntitlement },
  { label: "Data domain isolation", on: enforcement.dataDomainIsolation },
  { label: "Role-based model access", on: enforcement.roleBasedModelAccess }
];

export const ROUTING_WINDOWS = [
  { minutes: 15, label: "Last 15 minutes" },
  { minutes: 60, label: "Last hour" },
  { minutes: 360, label: "Last 6 hours" },
  { minutes: 1440, label: "Last 24 hours" }
] as const;
export const ROUTING_REFRESH_MS = 30_000;

/** The regulations the page reads from the compliance controls. */
export const REGULATION_FRAMEWORKS = ["RBI", "DPDP", "ITACT"] as const;

/** A geofence rule's form: ok when it has a name and at least one region. */
export const geofenceProblem = (form: { name: string; regions: readonly string[] }): string | undefined =>
  form.name.trim().length < 3 ? "Give the rule a name of at least 3 characters." : form.regions.length === 0 ? "Choose at least one permitted region." : undefined;

/** Bar heights (0 to 1) for a series, scaled to the busiest bucket of all the regions shown. */
export const barHeights = (series: readonly number[], peak: number): number[] => series.map((count) => (peak > 0 ? count / peak : 0));
