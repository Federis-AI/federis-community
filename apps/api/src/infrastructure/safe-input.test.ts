import { describe, expect, it } from "vitest";

import { hfFileName, hfRepoId, hfRevision, httpUrl, safeJoin } from "./safe-input.js";

describe("hfRepoId", () => {
  it("accepts owner/name and bare names", () => {
    expect(hfRepoId("Qwen/Qwen2.5-7B-Instruct")).toBe("Qwen/Qwen2.5-7B-Instruct");
    expect(hfRepoId("gpt2")).toBe("gpt2");
  });
  it.each(["../etc/passwd", "a/../b", "a/b/c", "a@evil.com/x", "a/b?x=1", "a/b#f", "", "/a", "a//b", "a/b%2f..", "a b/c"])(
    "rejects %s",
    (id) => expect(hfRepoId(id)).toBeUndefined()
  );
});

describe("hfRevision / hfFileName", () => {
  it("accepts plain values", () => {
    expect(hfRevision("main")).toBe("main");
    expect(hfFileName("config.json")).toBe("config.json");
  });
  it("rejects traversal and separators", () => {
    expect(hfRevision("../x")).toBeUndefined();
    expect(hfRevision("a/b")).toBeUndefined();
    expect(hfFileName("../config.json")).toBeUndefined();
  });
});

describe("safeJoin", () => {
  it("stays under the base", () => {
    expect(safeJoin("/srv/models", "m", "1")).toBe("/srv/models/m/1");
  });
  it("throws when the path escapes", () => {
    expect(() => safeJoin("/srv/models", "../etc")).toThrow();
    expect(() => safeJoin("/srv/models", "/etc/passwd")).toThrow();
  });
});

describe("httpUrl", () => {
  it("allows only http(s)", () => {
    expect(httpUrl("https://a.example/x")?.hostname).toBe("a.example");
    expect(httpUrl("file:///etc/passwd")).toBeUndefined();
    expect(httpUrl("nope")).toBeUndefined();
  });
});
