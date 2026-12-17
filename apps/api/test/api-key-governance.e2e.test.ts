import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OperationsResponseSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { evaluateApiKeyEntitlements } from "../src/middleware/api-key-manager.js";

// Issue 7: a key cannot reach a model, workspace or quota it is not entitled
// to, and a check that cannot complete denies.

describe("API key entitlements", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-key-governance-"));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
        FEDERIS_ADMIN_OPERATIONS_PATH: join(stateDir, "operations.json"),
        FEDERIS_ADMIN_API_KEY_CREDENTIALS_PATH: join(stateDir, "api-key-credentials.json")
      }
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const issueKey = async (entitlements: Record<string, unknown>) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key for entitlement tests.",
        label: "Entitlement key",
        applicationId: "app-entitlements",
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"],
        actingUserId: "analyst_l2_india",
        ...entitlements
      }
    });
    expect(response.statusCode).toBe(200);
    const body = OperationsResponseSchema.parse(response.json());
    return { rawKey: body.issuedCredential!.rawKey, keyId: body.issuedCredential!.keyId };
  };

  const chat = (rawKey: string, model: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}`, ...headers },
      payload: { model, messages: [{ role: "user", content: "Summarize the western corridor." }] }
    });

  it("denies a model the key is not entitled to, and allows the one it is", async () => {
    const { rawKey } = await issueKey({ allowedModels: ["federis-secure-mini"] });

    const denied = await chat(rawKey, "some-other-model");
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("api_key_model_not_entitled");

    const allowed = await chat(rawKey, "federis-secure-mini");
    expect(allowed.statusCode).toBe(200);
  });

  it("checks the model /api/query asks for", async () => {
    const { rawKey } = await issueKey({ allowedModels: ["another-model"] });
    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        userId: "analyst_l2_india",
        question: "What does the perimeter briefing say?",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().errorCode).toBe("API_KEY_MODEL_NOT_ENTITLED");
  });

  it("requires a workspace the key is entitled to", async () => {
    const { rawKey } = await issueKey({ allowedWorkspaceIds: ["ws-allowed"] });

    const none = await chat(rawKey, "federis-secure-mini");
    expect(none.statusCode).toBe(403);
    expect(none.json().error.code).toBe("api_key_workspace_required");

    const other = await chat(rawKey, "federis-secure-mini", { "x-federis-workspace-id": "ws-other" });
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe("api_key_workspace_not_entitled");

    const allowed = await chat(rawKey, "federis-secure-mini", { "x-federis-workspace-id": "ws-allowed" });
    expect(allowed.statusCode).toBe(200);
  });

  it("denies once the key's monthly quota is used, and after it expires", async () => {
    const { rawKey, keyId } = await issueKey({ monthlyLimit: 1 });
    expect((await chat(rawKey, "federis-secure-mini")).statusCode).toBe(200);
    expect((await chat(rawKey, "federis-secure-mini")).statusCode).toBe(429);

    const expiring = await issueKey({});
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/admin/api-keys/${expiring.keyId}`,
      payload: {
        actorId: "policy_admin",
        reason: "Expire the key for the test.",
        action: "update_entitlements",
        expiresAt: new Date(Date.now() - 60_000).toISOString()
      }
    });
    expect(patch.statusCode).toBe(200);
    const expired = await chat(expiring.rawKey, "federis-secure-mini");
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.message).toMatch(/expired/);
    expect(keyId).toBeTruthy();
  });

  it("denies (503) when the key check cannot complete", async () => {
    const { rawKey } = await issueKey({});
    vi.spyOn(app.platform.adminRegistry, "authenticateApiKey").mockRejectedValue(
      new Error("Connection terminated unexpectedly")
    );
    const response = await chat(rawKey, "federis-secure-mini");
    expect(response.statusCode).toBe(503);
    expect(response.json().error.message).not.toContain("Connection terminated");
  });
});

describe("evaluateApiKeyEntitlements", () => {
  const ask = { invokesModel: true } as const;

  it("keeps a personal key to its owner and the owner's own workspaces", () => {
    const key = { keyId: "k", ownerUserId: "alice" };
    const owner = { exists: true, workspaceIds: ["ws-a"] };
    expect(evaluateApiKeyEntitlements(key, { ...ask, owner, userId: "bob" })).toMatchObject({
      allowed: false,
      code: "API_KEY_USER_MISMATCH"
    });
    expect(evaluateApiKeyEntitlements(key, { ...ask, owner, workspaceId: "ws-b" })).toMatchObject({
      allowed: false,
      code: "API_KEY_WORKSPACE_NOT_ENTITLED"
    });
    expect(
      evaluateApiKeyEntitlements(key, { ...ask, owner: { exists: false, workspaceIds: [] } })
    ).toMatchObject({ allowed: false, code: "API_KEY_OWNER_INACTIVE" });
    // The owner could not be looked up: denied, never let through.
    expect(evaluateApiKeyEntitlements(key, { ...ask })).toMatchObject({ allowed: false, status: 503 });
    expect(evaluateApiKeyEntitlements(key, { ...ask, owner, workspaceId: "ws-a" })).toEqual({ allowed: true });
  });
});
