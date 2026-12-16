import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// GET /api/audit narrows by event type, time window and a part of the actor's
// id on the server, pages the result, and states which event types exist
// whatever is filtered.

let app: ReturnType<typeof createApp>;
const admin = { authorization: "Bearer local-token-platform-admin" };
const query = async (qs = "") => app.inject({ method: "GET", url: `/api/audit${qs}`, headers: admin });
const ledger = async (qs = "") => (await query(qs)).json();

beforeAll(async () => {
  app = createApp({
    config: {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    }
  });
  for (let i = 0; i < 4; i++) {
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/ui-settings/audit",
      headers: admin,
      payload: { settingGroup: "display_settings", settingName: `ledger_filter_${i}`, action: "update", reason: "Ledger filter test.", values: { i } }
    });
    expect(created.statusCode).toBe(201);
  }
});
afterAll(async () => {
  await app.close();
});

describe("GET /api/audit filters", () => {
  it("narrows by event type, and every row and the total follow", async () => {
    const all = await ledger("?limit=500");
    const type = all.events[0].type as string;
    const narrowed = await ledger(`?limit=500&eventType=${type}`);
    expect(narrowed.total).toBe(all.events.filter((event: { type: string }) => event.type === type).length);
    expect(narrowed.events.every((event: { type: string }) => event.type === type)).toBe(true);
    expect((await ledger("?eventType=no_such_event")).total).toBe(0);
  });

  it("narrows to a time window, from and to inclusive", async () => {
    const all = await ledger("?limit=500");
    const newest = all.events[0].occurredAt as string;
    expect((await ledger(`?from=${encodeURIComponent(new Date(Date.parse(newest) + 1000).toISOString())}`)).total).toBe(0);
    expect((await ledger(`?to=${encodeURIComponent(new Date(Date.parse(newest) - 10 * 365 * 86_400_000).toISOString())}`)).total).toBe(0);
    const within = await ledger(`?limit=500&from=${encodeURIComponent(newest)}&to=${encodeURIComponent(newest)}`);
    expect(within.total).toBeGreaterThan(0);
    expect(within.events.every((event: { occurredAt: string }) => event.occurredAt === newest)).toBe(true);
  });

  it("finds an actor by part of the id, ignoring case, where userId needs all of it", async () => {
    const all = await ledger("?limit=500");
    const actor = all.events[0].actorUserId as string;
    const part = actor.slice(1, Math.max(3, Math.floor(actor.length / 2))).toUpperCase();
    const found = await ledger(`?limit=500&actorContains=${encodeURIComponent(part)}`);
    expect(found.total).toBeGreaterThan(0);
    expect(found.events.every((event: { actorUserId: string }) => event.actorUserId.toLowerCase().includes(part.toLowerCase()))).toBe(true);
    expect((await ledger("?actorContains=zzz-no-such-actor")).total).toBe(0);
  });

  it("pages the filtered result with a total that does not change from page to page", async () => {
    const first = await ledger("?eventType=admin_setting_changed&limit=2&offset=0");
    const second = await ledger("?eventType=admin_setting_changed&limit=2&offset=2");
    expect(first.total).toBeGreaterThanOrEqual(4);
    expect(second.total).toBe(first.total);
    expect(first.events).toHaveLength(2);
    expect(second.events.map((event: { id: string }) => event.id)).not.toEqual(first.events.map((event: { id: string }) => event.id));
  });

  it("lists every event type there is, whatever is filtered", async () => {
    const unfiltered = await ledger("?limit=1");
    expect(unfiltered.eventTypes).toContain("admin_setting_changed");
    expect([...unfiltered.eventTypes].sort()).toEqual(unfiltered.eventTypes);
    const filtered = await ledger("?limit=1&eventType=no_such_event&actorContains=zzz");
    expect(filtered.eventTypes).toEqual(unfiltered.eventTypes);
  });

  it("refuses a time that is not a time", async () => {
    expect((await query("?from=yesterday")).statusCode).toBe(400);
  });

  it("applies the same filters to an export", async () => {
    const response = await app.inject({ method: "GET", url: "/api/audit/export?format=ndjson&eventType=no_such_event", headers: admin });
    expect(response.json().verification.eventCount).toBe(0);
  });
});
