import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// GET /api/admin/users/page pages, filters and searches the governed users on
// the server, and states what the filters can offer over every user.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
  FEDERIS_AUTH_MODE: "disabled",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
};

let app: ReturnType<typeof createApp>;
const headers = { authorization: "Bearer local-token-platform-admin" };
const page = async (query = "") => (await app.inject({ method: "GET", url: `/api/admin/users/page${query}`, headers })).json();

beforeAll(() => {
  app = createApp({ config });
});
afterAll(async () => {
  await app.close();
});

describe("GET /api/admin/users/page", () => {
  it("returns one page of users, with the total across every page", async () => {
    const all = await page("?limit=100");
    expect(all.total).toBeGreaterThan(2);
    const first = await page("?limit=2&page=1");
    expect(first).toMatchObject({ total: all.total, page: 1, limit: 2 });
    expect(first.users).toHaveLength(2);
    const second = await page("?limit=2&page=2");
    expect(second.users.map((user: { id: string }) => user.id)).not.toEqual(first.users.map((user: { id: string }) => user.id));
  });

  it("filters by status, clearance, role and permission, and the total follows", async () => {
    const all = await page("?limit=100");
    const sample = all.users[0];
    const byStatus = await page(`?limit=100&status=${sample.status}`);
    expect(byStatus.users.every((user: { status: string }) => user.status === sample.status)).toBe(true);
    const byClearance = await page(`?limit=100&clearance=${sample.clearance}`);
    expect(byClearance.users.every((user: { clearance: string }) => user.clearance === sample.clearance)).toBe(true);
    const byRole = await page(`?limit=100&role=${encodeURIComponent(sample.role)}`);
    expect(byRole.total).toBe(byRole.users.length);
    expect(byRole.users.some((user: { id: string }) => user.id === sample.id)).toBe(true);
    const permission = sample.permissions[0];
    if (permission) {
      const byPermission = await page(`?limit=100&permission=${encodeURIComponent(permission)}`);
      expect(byPermission.users.every((user: { permissions: string[] }) => user.permissions.includes(permission))).toBe(true);
    }
    expect((await page("?limit=100&status=NO-SUCH-STATUS")).total).toBe(0);
  });

  it("searches an id, a name, a role, a department or a permission, ignoring case", async () => {
    const all = await page("?limit=100");
    const sample = all.users[0];
    const found = await page(`?limit=100&search=${encodeURIComponent(sample.name.toUpperCase())}`);
    expect(found.users.some((user: { id: string }) => user.id === sample.id)).toBe(true);
    expect((await page("?search=zzz-nothing-matches-this")).total).toBe(0);
  });

  it("states what the filters can offer over every user, whatever is filtered", async () => {
    const filtered = await page("?limit=1&status=NO-SUCH-STATUS");
    expect(filtered.users).toEqual([]);
    for (const key of ["roles", "departments", "permissions", "clearances", "statuses"]) expect(Array.isArray(filtered.facets[key])).toBe(true);
    expect(filtered.facets.statuses.length).toBeGreaterThan(0);
  });

  it("serves page 1 with the default limit when the page and limit are not valid", async () => {
    expect(await page("?page=abc&limit=-3")).toMatchObject({ page: 1, limit: 15 });
  });

  it("is closed to a caller whose role cannot read operations", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/users/page", headers: { authorization: "Bearer local-token-analyst" } });
    expect(response.statusCode).toBe(403);
  });
});
