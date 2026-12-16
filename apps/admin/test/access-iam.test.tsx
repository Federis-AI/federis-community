import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const getJson = vi.hoisted(() => vi.fn(async (...args: unknown[]) => ({ args, users: [], total: 0, page: 1, limit: 15, facets: {} })));
vi.mock("../src/lib/api.js", () => ({ getApiBaseUrl: () => "http://api.test", getJson, postJson: vi.fn() }));

import { KeysTab } from "../src/components/access/KeysTab.js";
import { RolesTab } from "../src/components/access/RolesTab.js";
import { UsersTab } from "../src/components/access/UsersTab.js";
import { NO_USER_FILTERS, activeFilterCount, departmentFilterOptions, fetchUserPage } from "../src/lib/access.js";
import { parseList } from "../src/lib/lists.js";

// The access console: governed users paged by the server, roles, API keys.

const noop = () => undefined;

describe("User list request", () => {
  it("asks the server for the page, the search and each filter that is on, and only those", async () => {
    await fetchUserPage({ page: 2, limit: 15, filters: { ...NO_USER_FILTERS, search: " ana ", status: "ACTIVE", clearance: "SECRET" } });
    const url = new URL(String(getJson.mock.calls[0]![0]));
    expect(url.pathname).toBe("/api/admin/users/page");
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("limit")).toBe("15");
    expect(url.searchParams.get("search")).toBe("ana");
    expect(url.searchParams.get("status")).toBe("ACTIVE");
    expect(url.searchParams.get("clearance")).toBe("SECRET");
    expect(url.searchParams.has("role")).toBe(false);
    expect(url.searchParams.has("department")).toBe(false);
  });

  it("counts the filters that are on", () => {
    expect(activeFilterCount(NO_USER_FILTERS)).toBe(0);
    expect(activeFilterCount({ ...NO_USER_FILTERS, search: "a", role: "ADMIN" })).toBe(2);
  });
});

describe("Department choices", () => {
  const catalog = [
    { dept_id: "1", name: "Risk", code: "risk" },
    { dept_id: "2", name: "Audit", code: "audit" }
  ];

  it("lists the catalog's departments by name, and keeps a user's legacy value reachable", () => {
    const options = departmentFilterOptions(["Risk ", "Legacy Unit"], catalog);
    expect(options.map((option) => option.label)).toEqual(["Audit (audit)", "Risk (risk)", "Legacy Unit"]);
  });
});

describe("Lists typed into a field", () => {
  it("splits on commas and new lines", () => {
    expect(parseList("a, b\n\n c ,")).toEqual(["a", "b", "c"]);
  });
});

describe("Users tab", () => {
  it("shows its search, its filters and the actions to provision a user and allow models while loading", () => {
    const html = renderToStaticMarkup(createElement(UsersTab, { roles: [], departments: [], catalogModels: [], currentActorId: "a", showToast: noop }));
    for (const text of ["Governed User Accounts", "Search users", "All roles", "All departments", "All permissions", "All clearances", "All statuses", "Provision User", "Allow Models"]) expect(html).toContain(text);
  });
});

describe("Roles tab", () => {
  const role = { id: "role_auditor", name: "Auditor", description: "Reads the trail", permissions: ["audit:read"], clearanceCeiling: "SECRET", status: "ACTIVE", assignable: true } as never;

  it("lists each role with what it grants and the ceiling it is capped at", () => {
    const html = renderToStaticMarkup(createElement(RolesTab, { roles: [role], currentActorId: "a", showToast: noop, onChanged: async () => undefined }));
    for (const text of ["Auditor", "audit:read", "SECRET", "Edit", "Delete", "Create Role"]) expect(html).toContain(text);
  });
});

describe("Keys tab", () => {
  const key = (overrides: Record<string, unknown>) => ({ id: "k1", label: "Studio", owner: "anish", monthlyLimit: 60000, status: "ACTIVE", ...overrides }) as never;
  const keys = (list: unknown[]) => renderToStaticMarkup(createElement(KeysTab, { keys: list as never, currentActorId: "a", showToast: noop, onChanged: async () => undefined }));

  it("offers to rotate or revoke a key that works, and only to reissue a revoked one", () => {
    const live = keys([key({})]);
    expect(live).toContain("Rotate");
    expect(live).toContain("Revoke");
    const revoked = keys([key({ status: "REVOKED" })]);
    expect(revoked).toContain("Reissue");
    expect(revoked).not.toContain(">Revoke<");
  });

  it("treats a key due for rotation as still working", () => {
    const html = keys([key({ status: "ROTATION_DUE" })]);
    expect(html).toContain("Rotate");
    expect(html).toContain("Revoke");
  });
});

describe("Access page", () => {
  it("is its own page, routed from App, and no longer part of ConfigPages", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    expect(read("../src/App.tsx")).toContain("<AccessIamPage");
    const configPages = read("../src/components/ConfigPages.tsx");
    expect(configPages).not.toContain("Governed User Accounts");
    expect(configPages).not.toContain("handleCreateUserSubmit");
  });
});
