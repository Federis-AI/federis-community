import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { InMemoryModelFactoryGovernance } from "./helpers/model-factory-governance.js";
import { evaluateModelDeploymentEligibility } from "../src/infrastructure/model-governance.js";
import { requireTenantId } from "../src/infrastructure/tenant-unit-of-work.js";

// Shared 1st-line business-metadata fixture — required on every create
// payload since ModelBuildRequestSchema made businessMetadata mandatory
// (RBI MRMF 2026 §19/§26). MEDIUM/MEDIUM keeps the computed
// preliminaryRiskTier at MEDIUM for tests that don't care about tiering.
const defaultTrainingData = {
  datasetName: "Retail FAQ",
  source: "Exported from the bank's FAQ system",
  legalBasis: "Legitimate interest",
  licence: "Proprietary",
  qualityChecks: ["Duplicates removed"],
  representativenessNotes: "All retail products"
};

const defaultBusinessMetadata = {
  businessUnit: "Retail Banking — Customer Support",
  modelOwnerLead: "priya.sharma",
  operationalIntendedUse: "Customer support query triage and banking advisory chat assistant.",
  targetCustomerImpact: "DIRECT_ADVISORY" as const,
  financialMaterialityLevel: "MEDIUM" as const,
  autonomyLevel: "MEDIUM" as const,
  alternativesConsidered: "Keep the existing FAQ search; add two more support agents.",
  costBenefit: "Cuts first-line handling time by about a third for the cost of one GPU node.",
  fairnessEthicsAssessment: "Answers do not depend on customer demographics; Compliance reviewed the prompts."
};

const expectOnlyVendorDueDiligenceOutstanding = (record: Parameters<typeof evaluateModelDeploymentEligibility>[0]): void => {
  const verdict = evaluateModelDeploymentEligibility(record);
  expect(verdict.eligible).toBe(false);
  expect(verdict.reasons.length).toBeGreaterThan(0);
  expect(verdict.reasons.every((reason) => reason.includes("§§47-48"))).toBe(true);
};

// Locks in a fix: this route used to hard-require both a real tenantId on
// the auth principal (which the local-demo auth bypass never sets) and a
// configured PostgresDurableRecordRepository — so every call 500'd in
// local/file-backed mode, unlike its sibling durable-record routes
// (regulatory-filings.ts, model-experiments-governance.ts, icaap.ts,
// cbs-admin.ts, siem-integration.ts), which already tolerated both.
describe("Model Factory build-requests in local-demo/file-backed mode", () => {
  let app: ReturnType<typeof createApp>;

  afterEach(async () => {
    await app.close();
  });

  it("lists (200, empty) instead of 500ing, then supports the full create -> list -> approve lifecycle without Postgres", async () => {
    app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    const emptyList = await app.inject({ method: "GET", url: "/api/admin/model-build-requests" });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json().operations).toEqual([]);

    const create = await app.inject({
      method: "POST",
      url: "/api/admin/model-build-requests",
      payload: {
        operationType: "DOWNLOAD",
        sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
        targetModelId: "internal-llama-mini",
        requestedVersion: "1.0.0",
        licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
      }
    });
    expect(create.statusCode).toBe(201);
    const operationId = create.json().operation.id;
    expect(create.json().operation.status).toBe("PENDING_APPROVAL");

    const listAfterCreate = await app.inject({ method: "GET", url: "/api/admin/model-build-requests" });
    expect(listAfterCreate.json().operations).toHaveLength(1);

    // Maker-checker: the requester (the default local-demo-operator bypass
    // identity) cannot approve their own request.
    const selfApprove = await app.inject({
      method: "POST",
      url: `/api/admin/model-build-requests/${operationId}/approve`,
      payload: { approvalNote: "Should be rejected." }
    });
    expect(selfApprove.statusCode).toBe(409);

    const approve = await app.inject({
      method: "POST",
      url: `/api/admin/model-build-requests/${operationId}/approve`,
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { approvalNote: "Approved via regression test." }
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().operation.status).toBe("QUEUED");
  });

  // Locks in a fix: the local-demo "end-user" persona (Bearer
  // local-token-analyst — the login the Model Factory demo's "maker" step
  // uses) used to resolve to roles: ["AUDITOR"], which is also one of
  // toConsoleRole's "compliance" aliases (access-control.ts) — so this
  // login silently landed on the Compliance console view instead of the
  // intended simplified end-user one, AND "AUDITOR" isn't in this route's
  // roleRequest write allow-list, so submitting a request 403'd outright.
  it("records a target model id with symbols as letters, digits and hyphens", async () => {
    app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
    const create = (targetModelId: string) =>
      app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "Qwen/Qwen3.5-4B",
          targetModelId,
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: defaultBusinessMetadata
        }
      });
    const created = await create(" federis-qwen3.5_4b@v2 ");
    expect(created.statusCode).toBe(201);
    expect(created.json().operation.targetModelId).toBe("federis-qwen3-5-4b-v2");
    expect((await create("...")).statusCode).toBe(400);
  });

  it("lets the local-demo end-user (analyst) persona submit a Model Factory request — the maker-checker flow's maker step", async () => {
    app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    // The login response itself must report the intended "end-user"
    // console role, not "compliance" — this was the other half of the bug
    // (AUDITOR is also a toConsoleRole "compliance" alias).
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "analyst", password: "local_dev_only" }
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().role).toBe("end-user");

    const create = await app.inject({
      method: "POST",
      url: "/api/admin/model-build-requests",
      headers: { authorization: "Bearer local-token-analyst" },
      payload: {
        operationType: "DOWNLOAD",
        sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
        targetModelId: "internal-llama-mini-2",
        requestedVersion: "1.0.0",
        licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
      }
    });
    expect(create.statusCode).toBe(201);
    expect(create.json().operation.status).toBe("PENDING_APPROVAL");

    const approve = await app.inject({
      method: "POST",
      url: `/api/admin/model-build-requests/${create.json().operation.id}/approve`,
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { approvalNote: "Approved via regression test." }
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().operation.status).toBe("QUEUED");
  });

  // Locks in the maker/checker/deploy role split: maker = analyst-tier +
  // end-user + Platform/Policy Admin; checker = Platform/Policy Admin only
  // (COMPLIANCE excluded); deploy = DEVOPS only (no admin carve-out).
  describe("role split: maker vs. checker vs. deploy", () => {
    const appConfig = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };
    const validPayload = {
      operationType: "DOWNLOAD",
      sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
      targetModelId: "internal-llama-mini-role-test",
      requestedVersion: "1.0.0",
      licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
    };

    it("DEVOPS can no longer submit a request (removed from the maker list)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-devops" },
        payload: validPayload
      });
      expect(response.statusCode).toBe(403);
    });

    it("COMPLIANCE can no longer approve a request (removed from the checker list)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests/00000000-0000-0000-0000-000000000000/approve",
        headers: { authorization: "Bearer local-token-compliance" },
        payload: { approvalNote: "Should be rejected before the id is even looked up." }
      });
      expect(response.statusCode).toBe(403);
    });

    it("PLATFORM_ADMIN can no longer deploy (deploy is DEVOPS-only now)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests/00000000-0000-0000-0000-000000000000/deploy",
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { runtimeTarget: "vllm" }
      });
      expect(response.statusCode).toBe(403);
    });

    it("the maker can cancel their own pending request even though they are not a checker", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: validPayload
      });
      expect(create.statusCode).toBe(201);

      const cancel = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${create.json().operation.id}/cancel`,
        headers: { authorization: "Bearer local-token-analyst" }
      });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.json().operation.status).toBe("CANCELLED");
    });

    it("a caller who is neither the requester nor a checker cannot cancel someone else's request", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: validPayload
      });
      expect(create.statusCode).toBe(201);

      const cancel = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${create.json().operation.id}/cancel`,
        headers: { authorization: "Bearer local-token-developer" }
      });
      expect(cancel.statusCode).toBe(403);
    });

    it("a Platform Admin checker can still cancel someone else's request", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: validPayload
      });
      expect(create.statusCode).toBe(201);

      const cancel = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${create.json().operation.id}/cancel`,
        headers: { authorization: "Bearer local-token-platform-admin" }
      });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.json().operation.status).toBe("CANCELLED");
    });
  });

  // Locks in a fix: the admin console labels this list "My Model Requests
  // & Status" for end-user-tier personas, but GET .../model-build-requests
  // returned every request in the tenant regardless of who asked — a plain
  // end-user could see every other maker's requests. A checker/deployer/
  // oversight role (PLATFORM_ADMIN, DEVOPS, etc.) must still see the full
  // queue.
  describe("Governed Model Requests Queue visibility", () => {
    const appConfig = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };

    it("an end-user-tier maker sees only their own requests; admins/DevOps still see everyone's", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });

      const analystRequest = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-mini-visibility-analyst",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
        }
      });
      expect(analystRequest.statusCode).toBe(201);

      const adminRequest = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-mini-visibility-admin",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
        }
      });
      expect(adminRequest.statusCode).toBe(201);

      const asAnalyst = await app.inject({
        method: "GET",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" }
      });
      const analystIds = asAnalyst.json().operations.map((op: { id: string }) => op.id);
      expect(analystIds).toContain(analystRequest.json().operation.id);
      expect(analystIds).not.toContain(adminRequest.json().operation.id);

      const asPlatformAdmin = await app.inject({
        method: "GET",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-platform-admin" }
      });
      const adminIds = asPlatformAdmin.json().operations.map((op: { id: string }) => op.id);
      expect(adminIds).toContain(analystRequest.json().operation.id);
      expect(adminIds).toContain(adminRequest.json().operation.id);

      // DevOps made no requests of its own but must still see the full
      // queue — it's a deployer/oversight role, not a restricted maker.
      const asDevOps = await app.inject({
        method: "GET",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-devops" }
      });
      const devOpsIds = asDevOps.json().operations.map((op: { id: string }) => op.id);
      expect(devOpsIds).toContain(analystRequest.json().operation.id);
      expect(devOpsIds).toContain(adminRequest.json().operation.id);
    });
  });

  // The DevOps deploy flow's runtimeTarget options were narrowed from
  // separate azure_foundry/bedrock choices down to one generic
  // "external_openai" target (same catalog value the Register Model
  // form's own "External API Wrapper" option writes) — DevOps still
  // doesn't provision the cloud deployment itself, just records the
  // endpoint an already-provisioned one exposes.
  describe("deploying with runtimeTarget: external_openai", () => {
    it("requires an endpointUrl, and registers the catalog record with it plus the full requested/approved/deployed chain when one is given", async () => {
      // A real, local, always-reachable HTTP server — external_openai
      // deploys now go through a real reachability check
      // (checkEndpointReachable in capability-discovery.ts) before the
      // catalog record is ever written; this test exercises that check
      // against a real server instead of depending on live internet access
      // (or a real Azure resource still existing) from wherever tests run.
      const externalServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
      await new Promise<void>((resolve) => externalServer.listen(0, "127.0.0.1", resolve));
      const { port } = externalServer.address() as AddressInfo;
      const reachableEndpointUrl = `http://127.0.0.1:${port}/openai/deployments/phi-4/chat/completions?api-version=2024-10-21`;

      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
          FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
          FEDERIS_AUTH_MODE: "disabled",
          FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
          FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
        }
      });

      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "org/external-wrapped-model",
          targetModelId: "external-wrapped-model",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
        }
      });
      expect(create.statusCode).toBe(201);
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved for external API wrapper deployment." }
      });
      expect(approve.statusCode).toBe(200);

      // Missing endpointUrl — external_openai has no in-cluster default the
      // way vllm/triton/ollama do, so this must be rejected, not silently
      // fall back to a made-up URL.
      const missingEndpoint = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/deploy`,
        headers: { authorization: "Bearer local-token-devops" },
        payload: { runtimeTarget: "external_openai" }
      });
      expect(missingEndpoint.statusCode).toBe(400);

      const deploy = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/deploy`,
        headers: { authorization: "Bearer local-token-devops" },
        payload: {
          runtimeTarget: "external_openai",
          endpointUrl: reachableEndpointUrl,
          providerModelId: "phi-4",
          minClearance: "SECRET"
        }
      });
      expect(deploy.statusCode).toBe(200);
      expect(deploy.json().operation.status).toBe("SUCCEEDED");
      expect(deploy.json().endpointUrl).toBe(
        reachableEndpointUrl
      );

      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "external-wrapped-model");
      expect(record).toBeDefined();
      expect(record.runtimeTarget).toBe("external_openai");
      expect(record.providerModelId).toBe("phi-4");
      expect(record.endpointUrl).toBe(
        reachableEndpointUrl
      );
      // The full chain — who asked for this model, who approved it, who
      // actually deployed it — now lives on the catalog record itself,
      // not just on the (separate, ephemeral) build-operation record.
      expect(record.requestedBy).toBeTruthy();
      expect(record.approvedBy).toBeTruthy();
      expect(record.deployedBy).toBeTruthy();
      expect(record.deployedAt).toBeTruthy();

      // Locks in a real, confirmed-by-hand gap: upsertModel was never given
      // an `mrmf` field at all, so a freshly deployed model got
      // ModelMrmfMetadataSchema's bare default, lifecycleState:
      // "UNDER_DEVELOPMENT" — and evaluateModelDeploymentEligibility
      // (checked on every /api/query and chat request) hard-requires
      // lifecycleState === "ACTIVE". The catalog showed status: "APPROVED",
      // but the model was denied on every single request regardless — a
      // pre-existing bug in this deploy handler, not specific to
      // external_openai, caught while answering "does deploy actually make
      // it usable end-to-end."
      expect(record.mrmf.lifecycleState).toBe("ACTIVE");
      // A model downloaded from its publisher is a third party's: it is
      // usable once its vendor due diligence is done (§§47-48), and
      // nothing else stands in the way.
      expectOnlyVendorDueDiligenceOutstanding(record);

      await new Promise<void>((resolve) => externalServer.close(() => resolve()));
    });
  });

  // Governance data (Business Owner, risk tier, materiality/complexity/
  // autonomy, kill switch) used to have no capture point anywhere in this
  // flow — the approve endpoint only ever took a plain approvalNote, and
  // deploy only ever forced lifecycleState: "ACTIVE" on top of the
  // schema's generic defaults ("Unassigned", "MEDIUM"). This locks in that
  // approval-time governance input actually survives through to the
  // catalog record deploy produces — and that omitting it is still fine
  // (an approval with no governance fields queues exactly as before).
  // A model requested by its Hugging Face id can be served by an Ollama
  // engine under Ollama's own tag for it; the deployer names that tag and
  // the request's id stays as the model's provenance.
  describe("deploying with runtimeTarget: ollama", () => {
    it("serves the Ollama model the deployer names and keeps the requested id as provenance", async () => {
      const shown: string[] = [];
      const ollama = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          if (req.url === "/api/show") {
            shown.push((JSON.parse(body) as { model: string }).model);
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ capabilities: ["completion"], license: "Apache License 2.0" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success" }));
        });
      });
      await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
      const { port } = ollama.address() as AddressInfo;

      try {
        app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
          config: {
            FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
            FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
            FEDERIS_AUTH_MODE: "disabled",
            FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
            FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
            FEDERIS_OLLAMA_URL: `http://127.0.0.1:${port}`
          }
        });

        const create = await app.inject({
          method: "POST",
          url: "/api/admin/model-build-requests",
          headers: { authorization: "Bearer local-token-analyst" },
          payload: {
            operationType: "DOWNLOAD",
            sourceModelId: "google/gemma-4-E2B-it",
            targetModelId: "retail-assistant-gemma",
            requestedVersion: "1.0.0",
            licenseId: "apache-2.0",
            businessMetadata: defaultBusinessMetadata
          }
        });
        expect(create.statusCode).toBe(201);
        const operationId = create.json().operation.id;

        const approve = await app.inject({
          method: "POST",
          url: `/api/admin/model-build-requests/${operationId}/approve`,
          headers: { authorization: "Bearer local-token-platform-admin" },
          payload: { approvalNote: "Approved for local Ollama serving." }
        });
        expect(approve.statusCode).toBe(200);

        const deploy = await app.inject({
          method: "POST",
          url: `/api/admin/model-build-requests/${operationId}/deploy`,
          headers: { authorization: "Bearer local-token-devops" },
          payload: { runtimeTarget: "ollama", providerModelId: "gemma4:e2b", minClearance: "SECRET" }
        });
        expect(deploy.statusCode).toBe(200);
        expect(shown).toContain("gemma4:e2b");
        expect(shown).not.toContain("google/gemma-4-E2B-it");

        const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
        const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "retail-assistant-gemma");
        expect(record.runtimeTarget).toBe("ollama");
        expect(record.providerModelId).toBe("gemma4:e2b");
        expect(record.endpointUrl).toBe(`http://127.0.0.1:${port}/v1`);

        const operation = await app.inject({ method: "GET", url: "/api/admin/model-build-requests" });
        expect(operation.json().operations.find((o: { id: string }) => o.id === operationId).sourceModelId).toBe("google/gemma-4-E2B-it");
      } finally {
        await new Promise<void>((resolve) => ollama.close(() => resolve()));
      }
    });
  });

  describe("MRMF governance fields captured at approval", () => {

    it("still queues and deploys normally when governance fields are omitted at approval — additive, not a new hard requirement", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(),
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
          FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
          FEDERIS_AUTH_MODE: "disabled",
          FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
          FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
        }
      });

      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "org/ungoverned-model",
          targetModelId: "federis-ungoverned-model",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
        businessMetadata: defaultBusinessMetadata
        }
      });
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved, no governance details given." }
      });
      expect(approve.statusCode).toBe(200);

      const deploy = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/deploy`,
        headers: { authorization: "Bearer local-token-devops" },
        payload: { runtimeTarget: "vllm", endpointUrl: "http://localhost:9999/v1/chat/completions" }
      });
      expect(deploy.statusCode).toBe(200);

      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-ungoverned-model");
      expect(record.mrmf.lifecycleState).toBe("ACTIVE");
      // Was "Unassigned" — that assumed deploy always resets mrmf to bare
      // schema defaults for anything the approver didn't explicitly set.
      // Since Step 11's PROPOSED catalog stub (created at intake, from
      // businessMetadata.modelOwnerLead) plus the deploy-handler fix
      // found via the full-lifecycle simulation (deploy previously wiped
      // out any pre-existing mrmf state — including real validation/RMCB
      // evidence, not just this field — because ModelMrmfMetadataSchema
      // .parse({}) fills in explicit defaults that then clobber the
      // existing record on merge), the requester's own declared owner
      // correctly survives through to the deployed record instead.
      expect(record.mrmf.businessOwner).toBe(defaultBusinessMetadata.modelOwnerLead);
      // A model downloaded from its publisher is a third party's: it is
      // usable once its vendor due diligence is done (§§47-48), and
      // nothing else stands in the way.
      expectOnlyVendorDueDiligenceOutstanding(record);
      // Step 8: killSwitchEnabled defaults to true at deploy even though
      // nobody set it at approval — previously this silently defaulted to
      // false, leaving the model permanently un-suspendable in an
      // incident (updateModelSuspension refuses to suspend a model with
      // killSwitchEnabled=false) until someone remembered to edit it.
      expect(record.mrmf.killSwitchEnabled).toBe(true);
    });
  });

  // Step 8 (DevOps gatekeeper): kill-switch defaults, and the explicit
  // approver opt-out escape hatch.
  describe("kill-switch auto-binding at deploy", () => {
    const appConfig = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };

    it("respects an approver's explicit opt-out (killSwitchEnabled: false) rather than forcing it on regardless", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "federis-kill-switch-opt-out",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: defaultBusinessMetadata
        }
      });
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved with an explicit, deliberate kill-switch opt-out.", killSwitchEnabled: false }
      });
      expect(approve.statusCode).toBe(200);

      const deploy = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/deploy`,
        headers: { authorization: "Bearer local-token-devops" },
        payload: { runtimeTarget: "vllm", endpointUrl: "http://localhost:9999/v1/chat/completions" }
      });
      expect(deploy.statusCode).toBe(200);

      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-kill-switch-opt-out");
      expect(record.mrmf.killSwitchEnabled).toBe(false);
    });

    it("pull-and-deploy (no approval step at all) also defaults killSwitchEnabled to true", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const pullAndDeploy = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests/pull-and-deploy",
        headers: { authorization: "Bearer local-token-devops" },
        payload: {
          sourceModelId: "org/direct-pull-model",
          targetModelId: "federis-direct-pull-kill-switch",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          pullSource: "huggingface",
          runtimeTarget: "vllm"
        }
      });
      // The route now queues this as an async background job (see
      // model-builds.ts's pull-and-deploy handler) and returns 202
      // immediately with a DEPLOYING operation, not 201 with the finished
      // catalog record. In local-demo/file-backed mode there's no real
      // provider to await (resolveDeploymentEndpoint returns synchronously
      // when modelDeploymentProvider is undefined), so the detached
      // background work still finishes within this same test's microtask
      // queue — poll briefly rather than assume either timing.
      expect(pullAndDeploy.statusCode).toBe(202);

      let record: { mrmf?: { killSwitchEnabled?: boolean } } | undefined;
      for (let attempt = 0; attempt < 20 && !record?.mrmf; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
        record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-direct-pull-kill-switch");
      }
      expect(record?.mrmf?.killSwitchEnabled).toBe(true);
    });
  });

  // Preliminary risk tiering (RBI MRMF 2026 §19/§26): computed at intake
  // from the requester's own declared materiality/autonomy — before any
  // 2nd-line review — and the approver's tier lock, including the
  // anti-dilution guard that blocks silently approving below it.
  describe("preliminary risk tiering at intake and the anti-dilution lock at approval", () => {
    const appConfig = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };

    it("rejects a create request with no businessMetadata (schema now requires it)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-no-metadata",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0"
        }
      });
      expect(create.statusCode).toBe(400);
    });

    it("computes CRITICAL from CRITICAL materiality alone (anti-dilution: a single CRITICAL factor is never masked by MEDIUM complexity)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-critical-tier",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "CRITICAL", autonomyLevel: "LOW" }
        }
      });
      expect(create.statusCode).toBe(201);
      expect(create.json().operation.preliminaryRiskTier).toBe("CRITICAL");
    });

    it("computes LOW from LOW materiality and LOW autonomy (MEDIUM-assumed complexity keeps it from going any lower)", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-low-tier",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "LOW", autonomyLevel: "LOW" }
        }
      });
      expect(create.statusCode).toBe(201);
      expect(create.json().operation.preliminaryRiskTier).toBe("MEDIUM");
    });

    it("lets the approver raise the tier above preliminaryRiskTier without any override reason", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-raise-tier",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "LOW", autonomyLevel: "LOW" }
        }
      });
      expect(create.json().operation.preliminaryRiskTier).toBe("MEDIUM");
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved at a higher tier after review.", riskTier: "HIGH" }
      });
      expect(approve.statusCode).toBe(200);
      expect(approve.json().operation.mrmfRiskTier).toBe("HIGH");
      expect(approve.json().operation.riskTierLockedBy).toBeTruthy();
      expect(approve.json().operation.riskTierLockedAt).toBeTruthy();

      // The control profile requires the RMCB at HIGH: the model now waits
      // for the committee instead of reading "not required".
      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "internal-llama-raise-tier");
      expect(record.mrmf.lifecycleState).toBe("OVERSIGHT_PENDING");
      expect(record.mrmf.oversightApprovalStatus).toBe("PENDING");
      // Recorded so validation can be checked for independence from them.
      expect(record.mrmf.approverId).toBeTruthy();
    });

    it("blocks the approver from silently lowering the tier below preliminaryRiskTier without an override reason", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-lower-tier-blocked",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "CRITICAL", autonomyLevel: "LOW" }
        }
      });
      expect(create.json().operation.preliminaryRiskTier).toBe("CRITICAL");
      const operationId = create.json().operation.id;

      const blocked = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Trying to lower it without justification.", riskTier: "LOW" }
      });
      expect(blocked.statusCode).toBe(400);

      const stillPending = await app.inject({
        method: "GET",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-platform-admin" }
      });
      const record = stillPending.json().operations.find((op: { id: string }) => op.id === operationId);
      expect(record.status).toBe("PENDING_APPROVAL");
    });

    it("allows lowering the tier below preliminaryRiskTier once a riskTierOverrideReason is given", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-lower-tier-justified",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "CRITICAL", autonomyLevel: "LOW" }
        }
      });
      expect(create.json().operation.preliminaryRiskTier).toBe("CRITICAL");
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: {
          approvalNote: "Reviewed and re-classified.",
          riskTier: "LOW",
          riskTierOverrideReason: "Requester overstated materiality — this model has no production financial exposure, confirmed with Finance."
        }
      });
      expect(approve.statusCode).toBe(200);
      expect(approve.json().operation.mrmfRiskTier).toBe("LOW");
      expect(approve.json().operation.riskTierOverrideReason).toBe(
        "Requester overstated materiality — this model has no production financial exposure, confirmed with Finance."
      );
    });

    it("takes the developer of a THIRD_PARTY model from its source, and blocks HYBRID unless modelDeveloper is given", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = async (targetModelId: string) =>
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/model-build-requests",
            headers: { authorization: "Bearer local-token-analyst" },
            payload: {
              operationType: "DOWNLOAD",
              sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
              targetModelId,
              requestedVersion: "1.0.0",
              licenseId: "apache-2.0",
              businessMetadata: defaultBusinessMetadata
            }
          })
        ).json().operation.id as string;
      const approve = (operationId: string, payload: Record<string, unknown>) =>
        app.inject({
          method: "POST",
          url: `/api/admin/model-build-requests/${operationId}/approve`,
          headers: { authorization: "Bearer local-token-platform-admin" },
          payload
        });

      // Third party: the publisher in the source is the developer of record.
      const thirdParty = await approve(await create("internal-llama-third-party-no-developer"), {
        approvalNote: "Approving a third-party pull; its publisher is the developer.",
        origin: "THIRD_PARTY"
      });
      expect(thirdParty.statusCode).toBe(200);
      expect(thirdParty.json().operation.mrmfModelDeveloper).toBe("vendor:meta-llama");

      // Hybrid: the organisation's own work sits on top, so who built it is named by the approver.
      const hybridId = await create("internal-llama-hybrid-no-developer");
      const blocked = await approve(hybridId, { approvalNote: "Approving a hybrid model without recording who built it.", origin: "HYBRID" });
      expect(blocked.statusCode).toBe(400);
      expect(blocked.json().error).toContain("modelDeveloper");

      const named = await approve(hybridId, { approvalNote: "Approved with developer recorded.", origin: "HYBRID", modelDeveloper: "Meta AI" });
      expect(named.statusCode).toBe(200);
      expect(named.json().operation.mrmfModelDeveloper).toBe("Meta AI");
    });

    it("does not require modelDeveloper when origin is INTERNAL", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-internal-origin-no-developer-required",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: defaultBusinessMetadata
        }
      });
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved — built in-house.", origin: "INTERNAL" }
      });
      expect(approve.statusCode).toBe(200);
    });

    it("defaults annualReviewDueAt to one year from approval when the approver doesn't supply one", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-default-annual-review",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: defaultBusinessMetadata
        }
      });
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved without an explicit review date." }
      });
      expect(approve.statusCode).toBe(200);
      const dueAt = approve.json().operation.mrmfAnnualReviewDueAt;
      expect(dueAt).toBeTruthy();
      // vitest.setup.ts freezes "now" at 2026-07-02T10:00:00Z — one year out is 2027.
      expect(new Date(dueAt).getUTCFullYear()).toBe(2027);
    });

    it("respects an explicit annualReviewDueAt from the approver instead of the +1-year default", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "internal-llama-explicit-annual-review",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: defaultBusinessMetadata
        }
      });
      const operationId = create.json().operation.id;

      const approve = await app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Shorter cycle warranted for a CRITICAL model.", annualReviewDueAt: "2026-12-31T00:00:00.000Z" }
      });
      expect(approve.statusCode).toBe(200);
      expect(approve.json().operation.mrmfAnnualReviewDueAt).toBe("2026-12-31T00:00:00.000Z");
    });
  });

  // Step 11 — PROPOSED lifecycle stage: the inventory ledger gets a stub
  // the moment a request is submitted, before any build work happens.
  describe("PROPOSED catalog stub at intake", () => {
    const appConfig = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };

    it("creates a PROPOSED catalog entry immediately on submission, carrying business-metadata-derived governance fields", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "federis-proposed-stub-test",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          businessMetadata: { ...defaultBusinessMetadata, financialMaterialityLevel: "HIGH", autonomyLevel: "LOW" }
        }
      });
      expect(create.statusCode).toBe(201);

      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-proposed-stub-test");
      expect(record).toBeDefined();
      expect(record.mrmf.lifecycleState).toBe("PROPOSED");
      expect(record.mrmf.businessOwner).toBe(defaultBusinessMetadata.modelOwnerLead);
      expect(record.mrmf.materiality).toBe("HIGH");
      expect(record.mrmf.autonomy).toBe("LOW");
    });

    it("does not clobber an existing model's real lifecycleState when a new request targets the same id", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config: appConfig });

      // A real, already-ACTIVE model, registered directly (not via a
      // build request) — simulating a model that's been in production for
      // a while.
      await app.inject({
        method: "PUT",
        url: "/api/admin/models/federis-existing-active-model",
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: {
          displayName: "Existing Active Model",
          status: "APPROVED",
          runtimeTarget: "vllm",
          providerModelId: "existing/active-v1",
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "SECRET",
          approvedBy: "Policy Admin",
          notes: [],
          mrmf: { lifecycleState: "ACTIVE", riskTier: "MEDIUM", materiality: "MEDIUM", complexity: "MEDIUM", autonomy: "LOW", businessOwner: "Existing Real Owner" }
        }
      });

      // Someone now requests a fine-tune of it through the Model Factory.
      const create = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "FINE_TUNE",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId: "federis-existing-active-model",
          requestedVersion: "1.1.0",
          licenseId: "apache-2.0",
          datasetRef: "dataset://retrain-set",
          trainingData: defaultTrainingData,
          fineTuneMethod: "QLORA",
          businessMetadata: defaultBusinessMetadata
        }
      });
      expect(create.statusCode).toBe(201);

      const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
      const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-existing-active-model");
      // Still ACTIVE with its real owner — not reset to PROPOSED/"Unassigned"
      // just because a new build request was opened against the same id.
      expect(record.mrmf.lifecycleState).toBe("ACTIVE");
      expect(record.mrmf.businessOwner).toBe("Existing Real Owner");
    });
  });

  // Model Factory as the one path into the inventory: the request carries
  // the §26 business case, its approval waits for the RMCB admin's decision
  // on it, and a deploy needs the tier's attestations and leaves a release
  // manifest (RBI MRMF §§21, 26, 36). BDD: lifecycle-workflows.feature,
  // admission.feature, third-party.feature (fix wave 2026-10-21).
  describe("governed by the MRMF ledger", () => {
    const config = {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    };
    const tenant = requireTenantId(undefined, "local-demo");
    const submit = (targetModelId: string, extra: Record<string, unknown> = {}, businessMetadata: Record<string, unknown> = defaultBusinessMetadata) =>
      app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests",
        headers: { authorization: "Bearer local-token-analyst" },
        payload: {
          operationType: "DOWNLOAD",
          sourceModelId: "meta-llama/Llama-3.2-1B-Instruct",
          targetModelId,
          requestedVersion: "1.0.0",
          licenseId: "llama3.2",
          businessMetadata,
          ...extra
        }
      });
    const approve = (operationId: string) =>
      app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/approve`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: { approvalNote: "Approved after review of the business case." }
      });
    const deploy = (operationId: string) =>
      app.inject({
        method: "POST",
        url: `/api/admin/model-build-requests/${operationId}/deploy`,
        headers: { authorization: "Bearer local-token-devops" },
        payload: { runtimeTarget: "vllm", endpointUrl: "http://localhost:9999/v1/chat/completions" }
      });
    const catalogRecord = async (id: string) =>
      (await app.inject({ method: "GET", url: "/api/admin/models" })).json().catalog.models.find((m: { id: string }) => m.id === id);

    it("refuses a request without the alternatives, cost-benefit or fairness assessment", async () => {
      app = createApp({ modelFactoryGovernance: new InMemoryModelFactoryGovernance(), config });
      for (const field of ["alternativesConsidered", "costBenefit", "fairnessEthicsAssessment"]) {
        const rest = Object.fromEntries(Object.entries(defaultBusinessMetadata).filter(([key]) => key !== field));
        expect((await submit(`mf-missing-${field.toLowerCase()}`, {}, rest)).statusCode).toBe(400);
        expect((await submit(`mf-blank-${field.toLowerCase()}`, {}, { ...rest, [field]: "   " })).statusCode).toBe(400);
      }
    });

    it("proposes the business case from the request, by the requester, with nothing filled in", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const created = await submit("mf-business-case");
      expect(created.statusCode).toBe(201);
      const [businessCase] = governance.casesOf(tenant, "mf-business-case");
      expect(businessCase).toMatchObject({
        status: "PROPOSED",
        proposedById: created.json().operation.requestedBy,
        input: {
          objectives: defaultBusinessMetadata.operationalIntendedUse,
          alternativesConsidered: defaultBusinessMetadata.alternativesConsidered,
          costBenefit: defaultBusinessMetadata.costBenefit,
          fairnessEthicsAssessment: defaultBusinessMetadata.fairnessEthicsAssessment
        }
      });
      expect(created.json().businessCase).toMatchObject({ recorded: true, status: "PROPOSED" });
    });

    const trainingData = {
      datasetName: "Retail FAQ v2",
      source: "Exported from the bank's FAQ system",
      legalBasis: "Legitimate interest",
      licence: "Proprietary",
      qualityChecks: ["Duplicates removed"],
      representativenessNotes: "All retail products"
    };

    it("records the dataset lineage the request states, once, by the requester (§28)", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const created = await submit("mf-fine-lineage", { operationType: "FINE_TUNE", datasetRef: "dataset://retail-faq-v2", fineTuneMethod: "LORA", trainingData });
      expect(created.statusCode).toBe(201);
      expect(governance.lineageOf(tenant, "mf-fine-lineage")).toEqual([
        {
          input: {
            datasetName: "Retail FAQ v2",
            source: trainingData.source,
            legalBasis: "Legitimate interest",
            licence: "Proprietary",
            qualityChecks: [{ description: "Duplicates removed" }],
            representativenessNotes: "All retail products"
          },
          recordedById: created.json().operation.requestedBy
        }
      ]);
      expect(created.json().datasetLineage).toMatchObject({ recorded: true });
    });

    it("refuses a fine-tune that states no training data, and invents none for a download", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const refused = await submit("mf-fine-nodata", { operationType: "FINE_TUNE", datasetRef: "dataset://retail-faq-v2", fineTuneMethod: "LORA" });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toMatch(/trainingData/u);
      const download = await submit("mf-download-nodata");
      expect(download.statusCode).toBe(201);
      expect(governance.lineageOf(tenant, "mf-download-nodata")).toEqual([]);
      expect(download.json().datasetLineage).toMatchObject({ recorded: false });
    });

    it("lets those who may request a model search the directory for its owner, and no one else", async () => {
      app = createApp({ modelFactoryGovernance: new InMemoryModelFactoryGovernance(), config });
      const search = (token: string, query: string) =>
        app.inject({ method: "GET", url: `/api/admin/model-build-requests/people/search?q=${query}`, headers: { authorization: `Bearer ${token}` } });
      // A requester who is not on the MRMF surface (the end-user tier) is refused by the MRMF routes but may pick an owner here.
      expect((await search("local-token-analyst", "x")).statusCode).toBe(400);
      expect((await search("local-token-devops", "priya")).statusCode).toBe(403);
      expect((await search("local-token-model-validator", "priya")).statusCode).toBe(403);
      // Without the directory (no database) the search fails closed rather than returning nothing.
      expect((await search("local-token-analyst", "priya")).statusCode).toBe(503);
    });

    it("approves the request only once the RMCB admin approved its business case", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const operationId = (await submit("mf-awaiting-rmcb")).json().operation.id;

      const waiting = await approve(operationId);
      expect(waiting.statusCode).toBe(409);
      expect(waiting.json().error).toMatch(/awaiting the RMCB admin's decision/u);

      governance.decide(tenant, "mf-awaiting-rmcb", "REJECTED");
      const rejected = await approve(operationId);
      expect(rejected.statusCode).toBe(409);
      expect(rejected.json().error).toMatch(/rejected the business case/u);

      // A revised case, approved by the RMCB admin.
      await governance.proposeBusinessCase(tenant, "mf-awaiting-rmcb", governance.casesOf(tenant, "mf-awaiting-rmcb")[0]!.input, "requester");
      governance.decide(tenant, "mf-awaiting-rmcb", "APPROVED");
      const approved = await approve(operationId);
      expect(approved.statusCode).toBe(200);
      expect(approved.json().operation.status).toBe("QUEUED");
    });

    it("counts only the business case of the approver's own organisation", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const operationId = (await submit("mf-other-tenant")).json().operation.id;
      // Another organisation's model of the same id has an approved case.
      await governance.proposeBusinessCase("tenant-b", "mf-other-tenant", governance.casesOf(tenant, "mf-other-tenant")[0]!.input, "someone");
      governance.decide("tenant-b", "mf-other-tenant", "APPROVED");
      expect((await approve(operationId)).statusCode).toBe(409);
    });

    it("refuses approval and deploy without the MRMF ledger (fail closed)", async () => {
      app = createApp({ config });
      const operationId = (await submit("mf-no-ledger")).json().operation.id;
      const refused = await approve(operationId);
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error).toMatch(/MRMF ledger/u);
    });

    it("refuses a deploy while the tier's attestations are missing, provisioning nothing", async () => {
      const governance = new InMemoryModelFactoryGovernance({ rmcbApprovesEveryCase: true, everyAttestationHeld: false });
      app = createApp({ modelFactoryGovernance: governance, config });
      const operationId = (await submit("mf-unattested")).json().operation.id;
      expect((await approve(operationId)).statusCode).toBe(200);
      governance.attest(tenant, "mf-unattested", ["OWNER_ACCOUNTABILITY"]);

      const refused = await deploy(operationId);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/requires the passport attestations? .*DATA_GOVERNANCE/u);
      expect(refused.json().error).not.toMatch(/OWNER_ACCOUNTABILITY/u);
      expect((await catalogRecord("mf-unattested")).status).toBe("CANDIDATE");
      expect(governance.manifests).toHaveLength(0);

      governance.attestAllRequired(tenant, "mf-unattested", "MEDIUM");
      expect((await deploy(operationId)).statusCode).toBe(200);
    });

    it("records a release manifest from the deploy's own facts, with no invented digest", async () => {
      const governance = InMemoryModelFactoryGovernance.allGatesMet();
      app = createApp({ modelFactoryGovernance: governance, config });
      const operationId = (await submit("mf-released", { operationType: "FINE_TUNE", datasetRef: "dataset://retail-faq-v2", trainingData: defaultTrainingData, fineTuneMethod: "LORA" })).json().operation.id;
      expect((await approve(operationId)).statusCode).toBe(200);
      const deployed = await deploy(operationId);
      expect(deployed.statusCode).toBe(200);

      expect(governance.manifests).toHaveLength(1);
      const [manifest] = governance.manifests;
      expect(manifest).toMatchObject({
        tenantId: tenant,
        artifactDigest: null,
        artifactUri: "http://localhost:9999/v1/chat/completions",
        runtime: { runtimeTarget: "vllm", endpointUrl: "http://localhost:9999/v1/chat/completions", providerModelId: "meta-llama/Llama-3.2-1B-Instruct" },
        // The authenticated deployer, not a client field.
        createdBy: deployed.json().operation.deployedBy
      });
      expect(manifest!.createdBy).toBeTruthy();
      expect(manifest!.model.id).toBe("mf-released");
      expect(manifest!.model.mrmf?.datasetRef).toBe("dataset://retail-faq-v2");
    });

    it("records the origin and developer from the request's source, and the dataset it names", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config });
      await submit("mf-third-party");
      await submit("mf-fine-tuned", { operationType: "FINE_TUNE", datasetRef: "dataset://retail-faq-v2", trainingData: defaultTrainingData, fineTuneMethod: "LORA" });

      const thirdParty = await catalogRecord("mf-third-party");
      expect(thirdParty.mrmf).toMatchObject({ origin: "THIRD_PARTY", modelDeveloper: "vendor:meta-llama", developerId: "vendor:meta-llama", businessOwner: "priya.sharma" });
      const fineTuned = await catalogRecord("mf-fine-tuned");
      expect(fineTuned.mrmf.origin).toBe("HYBRID");
      expect(fineTuned.mrmf.developerId).toBeNull();
      expect(fineTuned.mrmf.datasetRef).toBe("dataset://retail-faq-v2");
    });

    it("pull-and-deploy records the origin and developer from its pull source", async () => {
      app = createApp({ modelFactoryGovernance: InMemoryModelFactoryGovernance.allGatesMet(), config });
      await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests/pull-and-deploy",
        headers: { authorization: "Bearer local-token-devops" },
        payload: {
          sourceModelId: "Qwen/Qwen2.5-0.5B-Instruct",
          targetModelId: "mf-pulled",
          requestedVersion: "1.0.0",
          licenseId: "apache-2.0",
          pullSource: "huggingface",
          runtimeTarget: "vllm"
        }
      });
      let record: { mrmf?: { origin: string; developerId: string | null } } | undefined;
      for (let attempt = 0; attempt < 20 && !record?.mrmf; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        record = await catalogRecord("mf-pulled");
      }
      expect(record?.mrmf).toMatchObject({ origin: "THIRD_PARTY", developerId: "vendor:Qwen" });
    });

    it("shows the request's business case and attestation checklist", async () => {
      const governance = new InMemoryModelFactoryGovernance();
      app = createApp({ modelFactoryGovernance: governance, config });
      const operationId = (await submit("mf-checklist")).json().operation.id;
      const view = await app.inject({
        method: "GET",
        url: `/api/admin/model-build-requests/${operationId}/governance`,
        headers: { authorization: "Bearer local-token-platform-admin" }
      });
      expect(view.statusCode).toBe(200);
      expect(view.json().governance.businessCase.status).toBe("PROPOSED");
      expect(view.json().governance.attestations.missing.length).toBeGreaterThan(0);
      // The developer a third-party approval records when none is named.
      expect(view.json().governance.developerFromSource).toBe("vendor:meta-llama");
    });
  });
});
