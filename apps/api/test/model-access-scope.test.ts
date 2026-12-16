import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

const admin = { authorization: "Bearer local-token-platform-admin" };

// New feature: a model's accessScope (RESTRICTED | PUBLIC) — PUBLIC grants
// it to every existing platform user the moment it reaches status
// APPROVED, and to every user created afterward, instead of requiring an
// admin to manually grant it to each user one at a time via
// POST /api/admin/users/:userId/models/:modelId (today's only mechanism,
// still exactly how RESTRICTED behaves).
describe("Model accessScope (PUBLIC auto-grant)", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-model-access-scope-"));
    app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
        // Users live in the operations store; the shared default file is
        // written concurrently by other test files, which dropped users
        // created here mid-test.
        FEDERIS_ADMIN_OPERATIONS_PATH: join(stateDir, "operations.json")
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const createUser = async (name: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: admin,
      payload: {
        actorId: "platform-admin",
        reason: "test setup",
        name,
        department: "Engineering"
      }
    });
    expect(response.statusCode).toBe(200);
    const created = response.json().operations.users.find((u: { name: string }) => u.name === name);
    expect(created).toBeDefined();
    return created as { id: string; allowedModels: string[] };
  };

  const listUsers = async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/users", headers: admin });
    expect(response.statusCode).toBe(200);
    return response.json().operations.users as Array<{ id: string; name: string; allowedModels: string[] }>;
  };

  const putModel = async (modelId: string, overrides: Record<string, unknown> = {}) => {
    const response = await app.inject({
      method: "PUT",
      url: `/api/admin/models/${modelId}`,
      headers: admin,
      payload: {
        displayName: modelId,
        status: "APPROVED",
        runtimeTarget: "vllm",
        providerModelId: `${modelId}/1b`,
        tensorParallelSize: 1,
        pipelineParallelSize: 1,
        minClearance: "PUBLIC",
        approvedBy: "Policy Admin",
        notes: [],
        mrmf: { lifecycleState: "ACTIVE", riskTier: "LOW", materiality: "LOW", complexity: "LOW", autonomy: "LOW" },
        ...overrides
      }
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };

  it("does not grant anyone when a model is approved RESTRICTED (today's existing behavior, unchanged)", async () => {
    const before = await createUser("Existing User A");
    expect(before.allowedModels).toEqual([]);

    await putModel("federis-restricted-model", { accessScope: "RESTRICTED" });

    const [after] = (await listUsers()).filter((u) => u.id === before.id);
    expect(after!.allowedModels).toEqual([]);
  });

  it("grants a PUBLIC model to every existing user the moment it reaches APPROVED", async () => {
    const userA = await createUser("Existing User B");
    const userB = await createUser("Existing User C");

    await putModel("federis-public-model", { accessScope: "PUBLIC" });

    const users = await listUsers();
    expect(users.find((u) => u.id === userA.id)!.allowedModels).toContain("federis-public-model");
    expect(users.find((u) => u.id === userB.id)!.allowedModels).toContain("federis-public-model");
  });

  it("does NOT grant a PUBLIC model that is still only CANDIDATE (not usable by anyone yet)", async () => {
    const user = await createUser("Existing User D");

    await putModel("federis-public-candidate", { status: "CANDIDATE", accessScope: "PUBLIC" });

    const [after] = (await listUsers()).filter((u) => u.id === user.id);
    expect(after!.allowedModels).not.toContain("federis-public-candidate");
  });

  it("grants a PUBLIC model to a user created AFTER it was already approved — not just a one-time batch", async () => {
    await putModel("federis-public-model-2", { accessScope: "PUBLIC" });

    const lateJoiner = await createUser("Late Joiner");

    expect(lateJoiner.allowedModels).toContain("federis-public-model-2");
  });

  it("a later edit that leaves accessScope unstated does not silently revoke an already-PUBLIC model's grants", async () => {
    const user = await createUser("Existing User E");
    await putModel("federis-public-model-3", { accessScope: "PUBLIC" });
    expect((await listUsers()).find((u) => u.id === user.id)!.allowedModels).toContain("federis-public-model-3");

    // Re-save without accessScope in the payload — partial-update semantics
    // must preserve the existing PUBLIC scope, not reset to RESTRICTED.
    await putModel("federis-public-model-3", { notes: ["unrelated edit"], accessScope: undefined });

    const lateJoiner = await createUser("Existing User F");
    expect(lateJoiner.allowedModels).toContain("federis-public-model-3");
  });

  it("re-approving an already-PUBLIC model does not double-grant (idempotent)", async () => {
    const user = await createUser("Existing User G");
    await putModel("federis-public-model-4", { accessScope: "PUBLIC" });
    await putModel("federis-public-model-4", { accessScope: "PUBLIC", notes: ["re-saved"] });

    const after = (await listUsers()).find((u) => u.id === user.id)!;
    expect(after.allowedModels.filter((id) => id === "federis-public-model-4")).toHaveLength(1);
  });
});
