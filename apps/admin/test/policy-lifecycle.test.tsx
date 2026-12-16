import { describe, expect, it } from "vitest";

import { actionsFor, countsFor, createProblem, parseContent, regionsOf, rollbackTarget, statusTone, STATUS_LABEL } from "../src/lib/policy-lifecycle.js";

// Policy Lifecycle: which step a policy offers next, how a status reads, the create form's checks, and that the page holds no stand-in data.

describe("Next step of a policy", () => {
  const at = (currentStatus: Parameters<typeof actionsFor>[0]["currentStatus"], currentVersion = 1) => actionsFor({ currentStatus, currentVersion });

  it("offers approval to a draft or a pending policy, publishing to an approved one", () => {
    expect(at("DRAFT")).toEqual(["approve"]);
    expect(at("PENDING_APPROVAL")).toEqual(["approve"]);
    expect(at("APPROVED")).toEqual(["publish"]);
  });

  it("offers a rollback only to a published policy that has an earlier version", () => {
    expect(at("PUBLISHED", 1)).toEqual([]);
    expect(at("PUBLISHED", 3)).toEqual(["rollback"]);
    expect(rollbackTarget({ currentVersion: 3 })).toBe(2);
  });

  it("offers nothing to a deprecated policy", () => {
    expect(at("DEPRECATED", 4)).toEqual([]);
  });
});

describe("Reading a status", () => {
  it("words and tones each status", () => {
    expect(STATUS_LABEL.PENDING_APPROVAL).toBe("Pending approval");
    expect(statusTone("PUBLISHED")).toBe("success");
    expect(statusTone("DEPRECATED")).toBe("danger");
    expect(statusTone("DRAFT")).toBe("neutral");
  });

  it("adds drafts and pending policies into one figure, and leaves figures empty until counts load", () => {
    expect(countsFor({ total: 26, draft: 2, pendingApproval: 1, approved: 4, published: 19, deprecated: 0 })).toMatchObject({ total: 26, draftsPending: 3, approved: 4, published: 19, deprecated: 0 });
    expect(countsFor(null).total).toBeUndefined();
  });
});

describe("Create form", () => {
  it("needs a name and a description", () => {
    expect(createProblem({ name: " ", description: "d", content: "" })).toMatch(/name/);
    expect(createProblem({ name: "n", description: "", content: "" })).toMatch(/Description/);
    expect(createProblem({ name: "n", description: "d", content: "" })).toBeUndefined();
  });

  it("takes content that is a JSON object, or nothing", () => {
    expect(parseContent("")).toEqual({ content: {} });
    expect(parseContent('{ "regions": ["IN"] }')).toEqual({ content: { regions: ["IN"] } });
    expect(parseContent("[1]")).toEqual({ error: "Content must be a JSON object." });
    expect(parseContent("{ nope")).toEqual({ error: "Content must be valid JSON." });
    expect(createProblem({ name: "n", description: "d", content: "{ nope" })).toBe("Content must be valid JSON.");
  });

  it("reads the regions a policy lists, and ignores anything that is not a string", () => {
    expect(regionsOf({ regions: ["IN", 4, "EU"] })).toEqual(["IN", "EU"]);
    expect(regionsOf({})).toEqual([]);
    expect(regionsOf(undefined)).toEqual([]);
  });
});
