import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { InMemoryModelFactoryGovernance } from "./helpers/model-factory-governance.js";

// GET /api/admin/model-build-requests pages the requests the caller may see,
// states how many there are, and still returns every request when asked for
// no page.

const businessMetadata = {
  businessUnit: "Retail Banking",
  modelOwnerLead: "Priya Sharma",
  operationalIntendedUse: "Customer query triage.",
  targetCustomerImpact: "DIRECT_ADVISORY",
  financialMaterialityLevel: "HIGH",
  autonomyLevel: "LOW",
  alternativesConsidered: "Keep the manual process.",
  costBenefit: "Saves analyst time.",
  fairnessEthicsAssessment: "Reviewed by Compliance."
};

describe("GET /api/admin/model-build-requests paging", () => {
  let app: ReturnType<typeof createApp>;
  const analyst = { authorization: "Bearer local-token-analyst" };
  const admin = { authorization: "Bearer local-token-platform-admin" };

  const request = async (headers: Record<string, string>, name: string) =>
    app.inject({
      method: "POST",
      url: "/api/admin/model-build-requests",
      headers,
      payload: { operationType: "DOWNLOAD", sourceModelId: "meta-llama/Llama-3.2-1B-Instruct", targetModelId: name, requestedVersion: "1.0.0", licenseId: "llama3.2-community", businessMetadata }
    });

  const list = async (headers: Record<string, string>, query = "") => (await app.inject({ method: "GET", url: `/api/admin/model-build-requests${query}`, headers })).json();

  // The requests live in module state shared by every app of this file, so they are made once and only read.
  beforeAll(async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "federis-build-paging-"));
    app = createApp({
      modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json")
      }
    });
    for (const name of ["page-model-a", "page-model-b", "page-model-c"]) expect((await request(analyst, name)).statusCode).toBe(201);
    expect((await request(admin, "page-model-d")).statusCode).toBe(201);
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns the requested page and the total the caller may see", async () => {
    const first = await list(admin, "?page=1&limit=3");
    expect(first.total).toBe(4);
    expect(first.operations).toHaveLength(3);
    expect(first).toMatchObject({ page: 1, limit: 3 });
    const second = await list(admin, "?page=2&limit=3");
    expect(second.operations).toHaveLength(1);
    const ids = [...first.operations, ...second.operations].map((operation: { id: string }) => operation.id);
    expect(new Set(ids).size).toBe(4);
  });

  it("pages only the requests a requester may see", async () => {
    const mine = await list(analyst, "?page=1&limit=2");
    expect(mine.total).toBe(3);
    expect(mine.operations).toHaveLength(2);
    expect(mine.operations.every((operation: { requestedBy: string }) => operation.requestedBy === mine.operations[0].requestedBy)).toBe(true);
  });

  it("counts the requests awaiting the caller's decision over every page: not their own, only those pending", async () => {
    expect((await list(admin, "?page=1&limit=1")).awaitingDecision).toBe(3);
    expect((await list(analyst, "?page=1&limit=1")).awaitingDecision).toBe(0);
    expect((await list(admin)).awaitingDecision).toBe(3);
  });

  it("returns an empty page past the end, still stating the total", async () => {
    const past = await list(admin, "?page=9&limit=3");
    expect(past.operations).toEqual([]);
    expect(past.total).toBe(4);
  });

  it("returns every request when no page or limit is given", async () => {
    const all = await list(admin);
    expect(all.operations).toHaveLength(4);
    expect(all.total).toBe(4);
  });

  it("serves page 1 when the page is not valid", async () => {
    const body = await list(admin, "?page=abc&limit=2");
    expect(body).toMatchObject({ page: 1, limit: 2 });
    expect(body.operations).toHaveLength(2);
  });
});
