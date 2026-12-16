import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/api.js", () => ({ testConfigTarget: vi.fn() }));

import { PlatformConfigSection } from "../src/components/settings/PlatformConfigSection.js";
import { CONFIG_SECTIONS, configValue, mergeResults, NOT_CONFIGURED, parseSandboxInput, checkTone, egressModeTone } from "../src/lib/settings.js";

// Settings: the deployment's configuration as the API reports it, how a
// check is read, and the Rego sandbox's input box.

describe("Reading the deployment's configuration", () => {
  const config = { FEDERIS_OPA_URL: "http://localhost:8181", FEDERIS_GUARDRAILS_FAIL_CLOSED: true, FEDERIS_QDRANT_URL: "", FEDERIS_AUDIT_VAULT_MODE: null };

  it("shows a value as reported, a yes or no for a switch, and a setting not configured as such", () => {
    expect(configValue(config, "FEDERIS_OPA_URL")).toBe("http://localhost:8181");
    expect(configValue(config, "FEDERIS_GUARDRAILS_FAIL_CLOSED")).toBe("Yes");
    expect(configValue({ x: false }, "x")).toBe("No");
    expect(configValue(config, "FEDERIS_QDRANT_URL")).toBe(NOT_CONFIGURED);
    expect(configValue(config, "FEDERIS_AUDIT_VAULT_MODE")).toBe(NOT_CONFIGURED);
    expect(configValue(config, "FEDERIS_MISSING")).toBe(NOT_CONFIGURED);
  });

  it("covers every part of the deployment once, each with a test", () => {
    expect(CONFIG_SECTIONS.map((section) => section.id)).toEqual(["identity", "telemetry", "policy", "inference"]);
    expect(CONFIG_SECTIONS.find((section) => section.id === "inference")!.targets).toEqual(["inference", "retrieval"]);
    const keys = CONFIG_SECTIONS.flatMap((section) => section.fields.map((field) => field.key));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("Reading a check", () => {
  it("tones a result, and merges several targets into one verdict", () => {
    expect(checkTone("PASS")).toBe("success");
    expect(checkTone("FAIL")).toBe("danger");
    expect(checkTone("SKIPPED")).toBe("neutral");
    const pass = { name: "a", status: "PASS" as const, message: "", durationMs: 1 };
    const fail = { name: "b", status: "FAIL" as const, message: "", durationMs: 1 };
    expect(mergeResults([{ ok: true, checks: [pass] }, { ok: false, checks: [fail] }])).toEqual({ ok: false, checks: [pass, fail] });
    expect(mergeResults([{ ok: true, checks: [pass] }]).ok).toBe(true);
  });

  it("tones an egress mode", () => {
    expect(egressModeTone("permissive")).toBe("success");
    expect(egressModeTone("denylist")).toBe("danger");
    expect(egressModeTone("allowlist")).toBe("info");
  });
});

describe("Sandbox input", () => {
  it("accepts a JSON object", () => {
    expect(parseSandboxInput('{"action":"query"}')).toEqual({ input: { action: "query" } });
  });

  it("says why anything else is not accepted", () => {
    expect("error" in parseSandboxInput("{")).toBe(true);
    expect(parseSandboxInput("[1]")).toEqual({ error: "The input must be a JSON object." });
    expect(parseSandboxInput("null")).toEqual({ error: "The input must be a JSON object." });
    expect(parseSandboxInput('"text"')).toEqual({ error: "The input must be a JSON object." });
  });
});

describe("Configuration section", () => {
  const render = (canTest: boolean, config: Record<string, string> | null) =>
    renderToStaticMarkup(createElement(PlatformConfigSection, { section: CONFIG_SECTIONS[2]!, config, canTest }));

  it("shows each setting's value, and Not configured for one the deployment lacks", () => {
    const html = render(true, { FEDERIS_OPA_URL: "http://localhost:8181" });
    expect(html).toContain("OPA server URL");
    expect(html).toContain("http://localhost:8181");
    expect(html).toContain(NOT_CONFIGURED);
  });

  it("offers the test only to someone who may run it, and only once the configuration is loaded", () => {
    expect(render(true, {})).toContain("Test policy engine");
    expect(render(false, {})).not.toContain("Test policy engine");
    expect(render(true, null)).toMatch(/<button[^>]*disabled[^>]*>Test policy engine/);
  });

  it("has no field to edit: the values are the deployment's, not the console's", () => {
    expect(render(true, {})).not.toContain("<input");
  });
});
