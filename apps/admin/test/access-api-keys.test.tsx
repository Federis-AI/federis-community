import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const getJson = vi.hoisted(() => vi.fn(async (...args: unknown[]) => ({ success: true, data: [], args })));
const postJson = vi.hoisted(() => vi.fn(async (...args: unknown[]) => ({ success: true, data: {}, args })));
vi.mock("../src/lib/api.js", () => ({
  getApiBaseUrl: () => "http://api.test",
  getJson,
  postJson,
  createPlatformApiKey: vi.fn(),
  updatePlatformApiKey: vi.fn()
}));

import { MyApiKeyList } from "../src/components/access/MyApiKeysTab.js";
import { createMyApiKey, entitlementSummary, parseEntitlementList, type MyApiKey } from "../src/lib/access.js";

// Issue 7 in the admin console: key entitlements and the My API keys panel.

const key = (overrides: Partial<MyApiKey> = {}): MyApiKey => ({
  id: "usr-key-1",
  label: "Laptop",
  keyPrefix: "federis_personal_a",
  status: "ACTIVE",
  scopes: ["query:run"],
  monthlyLimit: 100,
  monthlyUsage: 4,
  allowedModels: ["federis-secure-mini"],
  allowedWorkspaceIds: null,
  createdAt: "2026-12-01T00:00:00Z",
  expiresAt: "2027-01-10T00:00:00Z",
  ...overrides
});

describe("API key entitlements in the console", () => {
  it("reads entitlement lists, blank meaning not restricted", () => {
    expect(parseEntitlementList(" ws-a, ws-b\nws-a ")).toEqual(["ws-a", "ws-b"]);
    expect(parseEntitlementList("  ")).toBeNull();
    expect(entitlementSummary(key())).toBe("Models: federis-secure-mini · Any workspace · Expires 2027-01-10");
  });

  it("lists my keys with their alerts, and revoke only for live keys", () => {
    const html = renderToStaticMarkup(
      createElement(MyApiKeyList, {
        keys: [key(), key({ id: "usr-key-2", label: "Old", status: "REVOKED" })],
        alerts: [{ alertId: "a1", keyId: "usr-key-1", alertType: "EXPIRING", detail: {}, createdAt: "2026-12-17T00:00:00Z" }],
        busyId: null,
        onRevoke: () => undefined
      })
    );
    expect(html).toContain("Expires soon");
    expect(html).toContain("4 / 100");
    expect(html.match(/Revoke/g)?.length).toBe(1);
  });

  it("creates a personal key through /api/my-api-keys", async () => {
    await createMyApiKey({ label: "Laptop", scopes: ["query:run"], allowed_workspace_ids: ["ws-a"] });
    expect(postJson).toHaveBeenCalledWith("http://api.test/api/my-api-keys", {
      label: "Laptop",
      scopes: ["query:run"],
      allowed_workspace_ids: ["ws-a"]
    });
  });
});
