import type { ComponentStatusRecord } from "@federis/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ComponentGroupCard } from "../src/components/system-status/ComponentGroupCard.js";
import { groupByType, isStale, latestCheck, statusPillTone } from "../src/lib/system-status.js";

// System Status: components grouped by type, each with its status and the
// latest check it recorded, and a probe only where there is a live check.

const check = (status: "PASS" | "FAIL" | "SKIPPED", message: string) => ({ checkId: `c-${message}`, checkType: "CONNECTIVITY" as const, status, message, timestamp: "2026-10-26T05:00:00.000Z", durationMs: 12 });
const component = (overrides: Partial<ComponentStatusRecord>): ComponentStatusRecord => ({
  componentId: "comp:opa-sidecar",
  componentType: "POLICY_ENGINE",
  status: "VERIFIED",
  lastCheckedAt: new Date().toISOString(),
  lastVerifiedAt: null,
  checks: [],
  probeable: true,
  ...overrides
});

describe("Reading statuses", () => {
  it("tones a status the way an operator reads it", () => {
    expect(statusPillTone("VERIFIED")).toBe("success");
    expect(statusPillTone("CONNECTED")).toBe("info");
    expect(statusPillTone("DEGRADED")).toBe("warning");
    expect(statusPillTone("UNAVAILABLE")).toBe("danger");
    expect(statusPillTone("DEMO")).toBe("neutral");
    expect(statusPillTone("CONFIGURED")).toBe("neutral");
  });

  it("groups components by type, in the order the types first appear", () => {
    const groups = groupByType([
      component({ componentId: "a", componentType: "POLICY_ENGINE" }),
      component({ componentId: "b", componentType: "CONTROL_PLANE_STORE" }),
      component({ componentId: "c", componentType: "POLICY_ENGINE" })
    ]);
    expect(groups.map((group) => [group.label, group.components.map((c) => c.componentId)])).toEqual([
      ["Policy engine", ["a", "c"]],
      ["Control plane stores", ["b"]]
    ]);
    expect(groupByType([])).toEqual([]);
  });

  it("reads the latest check, and calls a check older than a day not current", () => {
    expect(latestCheck(component({ checks: [check("PASS", "old"), check("FAIL", "new")] }))?.message).toBe("new");
    expect(latestCheck(component({}))).toBeUndefined();
    const now = Date.parse("2026-10-26T12:00:00Z");
    expect(isStale(component({ lastCheckedAt: "2026-10-26T11:00:00Z" }), now)).toBe(false);
    expect(isStale(component({ lastCheckedAt: "2026-10-06T11:00:00Z" }), now)).toBe(true);
    expect(isStale(component({ lastCheckedAt: null }), now)).toBe(true);
  });
});

describe("Component group", () => {
  const render = (components: ComponentStatusRecord[], canProbe: boolean, probing: string[] = []) =>
    renderToStaticMarkup(
      createElement(ComponentGroupCard, { group: groupByType(components)[0]!, canProbe, probing: new Set(probing), onProbe: vi.fn() })
    );

  it("shows the status, the reason, the latest check and its time", () => {
    const html = render([component({ statusReason: "Live policyEngine check passed", checks: [check("PASS", "Live policyEngine check passed.")] })], true);
    expect(html).toContain("comp:opa-sidecar");
    expect(html).toContain("Verified");
    expect(html).toContain("PASS");
    expect(html).toContain("12 ms");
    expect(html).toContain("Probe");
  });

  it("shows a failed check with its cause, and a component never checked as never", () => {
    const html = render([
      component({ componentId: "down", status: "UNAVAILABLE", checks: [check("FAIL", "Timed out after 2000ms")] }),
      component({ componentId: "fresh", status: "DEMO", lastCheckedAt: null })
    ], true);
    expect(html).toContain("Unavailable");
    expect(html).toContain("Timed out after 2000ms");
    expect(html).toContain("Never");
    expect(html).toContain("No check recorded");
  });

  it("offers a probe only for a component with a live check, and says so for the rest", () => {
    const html = render([component({ componentId: "live" }), component({ componentId: "plain", probeable: false })], true);
    expect(html).toContain('aria-label="Probe live"');
    expect(html).not.toContain('aria-label="Probe plain"');
    expect(html).toContain("No live probe");
  });

  it("offers no probe to someone who may not run one", () => {
    const html = render([component({})], false);
    expect(html).not.toContain("Probe comp:opa-sidecar");
    expect(html).not.toContain("No live probe");
  });

  it("disables the probe of a component being probed", () => {
    const html = render([component({})], true, ["comp:opa-sidecar"]);
    expect(html).toContain("Probing…");
    expect(html).toMatch(/<button[^>]*disabled/);
  });
});
