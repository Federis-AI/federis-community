import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The model catalog list is paged and filtered by the server when asked, and
// still returns every model, with no extra fields to confuse it, when it is not.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
  FEDERIS_AUTH_MODE: "disabled",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
};
const admin = { authorization: "Bearer local-token-platform-admin" };
let app: ReturnType<typeof createApp>;
const get = (query = "") => app.inject({ method: "GET", url: `/api/admin/models${query}`, headers: admin });

beforeAll(() => {
  app = createApp({ config });
});
afterAll(async () => {
  await app.close();
});

describe("GET /api/admin/models", () => {
  it("returns every model when no limit is asked for", async () => {
    const body = (await get()).json();
    expect(body.catalog.models.length).toBeGreaterThan(2);
    expect(body.total).toBe(body.catalog.models.length);
    expect(body.limit).toBeNull();
  });

  it("returns one page and the total of all that match", async () => {
    const all = (await get()).json().catalog.models as Array<{ id: string }>;
    const page = (await get("?limit=2&offset=1")).json();
    expect(page.catalog.models.map((model: { id: string }) => model.id)).toEqual(all.slice(1, 3).map((model) => model.id));
    expect(page).toMatchObject({ total: all.length, limit: 2, offset: 1 });
  });

  it("filters by status and by text before it pages", async () => {
    const all = (await get()).json().catalog.models as Array<{ id: string; displayName: string; status: string }>;
    const approved = all.filter((model) => model.status === "APPROVED");
    const byStatus = (await get("?status=APPROVED&limit=100")).json();
    expect(byStatus.total).toBe(approved.length);
    const needle = all[0]!.displayName.slice(0, 6).toLowerCase();
    const byText = (await get(`?q=${encodeURIComponent(needle)}&limit=100`)).json();
    expect(byText.catalog.models.every((model: { id: string; displayName: string }) => `${model.id} ${model.displayName}`.toLowerCase().includes(needle))).toBe(true);
    expect(byText.total).toBe(byText.catalog.models.length);
  });

  it("rejects a limit above 100", async () => {
    expect((await get("?limit=500")).statusCode).toBe(400);
  });
});
