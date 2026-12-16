import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { InMemoryModelFactoryGovernance } from "./helpers/model-factory-governance.js";

// Verifies requestedBy/approvedBy/deployedBy actor-id fields flow through
// the full request -> approve -> deploy chain onto the catalog record —
// the bulk of the "show requested by / approved by" fix. The *Name
// counterparts (requestedByName/approvedByName/deployedByName) are captured
// from `principal.claims?.name`, which local-token-* bypass principals
// never carry (confirmed directly in access-control.ts's
// verifyRequestPrincipal — none of the local-demo branches set `claims` at
// all) — only a real Keycloak-issued JWT does. That capture is a 1-line
// mirror of the pre-existing, already-in-production requestedByName
// pattern (see the create-request handler just above where approvedByName
// was added), so it isn't independently re-verified by HTTP here; this
// test instead confirms the id fields — and the schema's new *Name fields
// simply staying undefined under local-demo — are both correct.
describe("requestedBy/approvedBy/deployedBy wiring onto the catalog record", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-actor-ids-"));
    app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json")
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("carries requestedBy/approvedBy/deployedBy through to the deployed catalog record", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/model-build-requests",
      headers: { authorization: "Bearer local-token-analyst" },
      payload: {
        operationType: "DOWNLOAD",
        businessMetadata: {
          businessUnit: "Retail Lending",
          modelOwnerLead: "Priya Nair",
          operationalIntendedUse: "Test coverage for actor-id wiring.",
          targetCustomerImpact: "NONE",
          financialMaterialityLevel: "LOW",
          autonomyLevel: "LOW",
          alternativesConsidered: "Keep the existing manual process.",
          costBenefit: "Saves analyst time at the cost of one GPU node.",
          fairnessEthicsAssessment: "Reviewed by Compliance; no customer attribute is used."
        },
        targetModelId: "actor-ids-test-model",
        sourceModelId: "org/base-model",
        requestedVersion: "1.0.0",
        licenseId: "apache-2.0"
      }
    });
    expect(created.statusCode).toBe(201);
    const operationId = created.json().operation.id;
    const requestedBy = created.json().operation.requestedBy;
    expect(requestedBy).toBeTruthy();

    const approved = await app.inject({
      method: "POST",
      url: `/api/admin/model-build-requests/${operationId}/approve`,
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { approvalNote: "Approved for actor-id wiring test coverage." }
    });
    expect(approved.statusCode).toBe(200);

    const deployed = await app.inject({
      method: "POST",
      url: `/api/admin/model-build-requests/${operationId}/deploy`,
      headers: { authorization: "Bearer local-token-devops" },
      payload: { runtimeTarget: "mock" }
    });
    expect(deployed.statusCode).toBe(200);

    const catalog = await app.inject({
      method: "GET",
      url: "/api/admin/models",
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    const model = catalog.json().catalog.models.find((m: { id: string }) => m.id === "actor-ids-test-model");
    expect(model).toBeTruthy();
    expect(model.requestedBy).toBe(requestedBy);
    expect(model.approvedBy).toBeTruthy();
    expect(model.deployedBy).toBeTruthy();
    // Local-demo bypass principals never carry claims.name — this confirms
    // that absence is handled gracefully (fields simply stay unset) rather
    // than crashing or serializing as "undefined"/null incorrectly.
    expect(model.requestedByName).toBeUndefined();
    expect(model.approvedByName).toBeUndefined();
    expect(model.deployedByName).toBeUndefined();
  });
});
