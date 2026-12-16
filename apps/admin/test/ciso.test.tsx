import { describe, expect, it } from "vitest";

import { evidenceLabel, evidenceParts, filterStories, runtimePills, STATUS_LABEL, statusTone, tabOfRoute, type CisoStory } from "../src/lib/ciso.js";

// CISO readiness: how a check's status and evidence read, and which tab an action opens.

const story = (id: string, status: CisoStory["status"]): CisoStory => ({ id, title: id, featureGroup: "g", valueProposition: "v", status, controlIds: [], evidence: [], demoAction: { label: "Open", route: "/audit-integrity" }, residualRisk: [] });

describe("Reading a check", () => {
  it("tones and words each status", () => {
    expect(statusTone("ENFORCED")).toBe("success");
    expect(statusTone("READY")).toBe("info");
    expect(statusTone("PARTIAL")).toBe("warning");
    expect(statusTone("BLOCKED")).toBe("danger");
    expect(STATUS_LABEL.PARTIAL).toBe("Partial");
  });

  it("splits an evidence line into its name and value, and leaves a sentence whole", () => {
    expect(evidenceParts("opa_url=http://localhost:8181")).toEqual({ key: "opa_url", value: "http://localhost:8181" });
    expect(evidenceParts("masked_prompt=Summarize [REDACTED] and PAN [REDACTED].")).toEqual({ key: "masked_prompt", value: "Summarize [REDACTED] and PAN [REDACTED]." });
    expect(evidenceParts("chainHeadHash=cd3ea9")).toEqual({ key: "chainHeadHash", value: "cd3ea9" });
    expect(evidenceLabel("chainHeadHash")).toBe("chain head hash");
    expect(evidenceLabel("opa_policy_path")).toBe("opa policy path");
    expect(evidenceParts("Regulated payload egress must pass policy and PII masking.")).toEqual({ key: null, value: "Regulated payload egress must pass policy and PII masking." });
  });

  it("turns an action's route into the tab it opens", () => {
    expect(tabOfRoute("/audit-integrity")).toBe("audit-integrity");
    expect(tabOfRoute("forensics")).toBe("forensics");
  });
});

describe("Filtering checks", () => {
  const stories = [story("1", "ENFORCED"), story("2", "PARTIAL"), story("3", "ENFORCED")];

  it("keeps every check for All and only the matching ones for a status", () => {
    expect(filterStories(stories, "ALL")).toHaveLength(3);
    expect(filterStories(stories, "ENFORCED").map((item) => item.id)).toEqual(["1", "3"]);
    expect(filterStories(stories, "BLOCKED")).toEqual([]);
  });
});

describe("Runtime posture", () => {
  it("says in words what the deployment runs with, including what is not protected", () => {
    expect(runtimePills({ deploymentProfile: "local-demo", authMode: "keycloak", policyEngineMode: "opa", guardrailsProviderMode: "presidio-http", auditVaultMode: "filesystem", auditSigned: true, auditMirrored: false })).toEqual([
      "Auth: keycloak",
      "Policy engine: opa",
      "Guardrails: presidio-http",
      "Audit vault: filesystem",
      "Audit anchors signed",
      "Anchors not mirrored"
    ]);
  });
});
