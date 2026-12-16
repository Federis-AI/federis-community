import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  AgentWorkflowSchema,
  type AgentWorkflow,
  type DataConnector,
} from "@federis/contracts";
import { createApp } from "../src/app.js";

describe("Federis AI Agent Studio Workflows and Connectors", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;

  // A genuinely reachable local endpoint for connector health/execution
  // checks below — these tests exercise the real checkConnectorConnectivity
  // code path (see connector-connectivity.ts), so connectors must point at
  // something that actually answers rather than a fictional internal
  // hostname (which now correctly reports DEGRADED instead of a fake pass).
  let reachableServer: HttpServer;
  let reachableUrl: string;

  beforeAll(async () => {
    reachableServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => reachableServer.listen(0, "127.0.0.1", resolve));
    const port = (reachableServer.address() as { port: number }).port;
    reachableUrl = `http://127.0.0.1:${port}/health`;
  });

  afterAll(async () => {
    await new Promise((resolve) => reachableServer.close(resolve));
  });

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-wf-conn-"));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
        FEDERIS_ADMIN_INGESTION_JOBS_PATH: join(stateDir, "ingestion-jobs.json"),
        FEDERIS_ADMIN_DOCUMENT_SOURCES_PATH: join(stateDir, "document-sources.json"),
        FEDERIS_ADMIN_CUSTOM_DOCUMENT_TYPES_PATH: join(stateDir, "custom-document-types.json"),
        FEDERIS_ADMIN_DATA_CONNECTORS_PATH: join(stateDir, "data-connectors.json"),
        FEDERIS_ADMIN_INTEGRATIONS_PATH: join(stateDir, "integrations.json"),
        FEDERIS_ADMIN_AI_FACTORY_STACK_PATH: join(stateDir, "ai-factory-stack.json"),
        FEDERIS_ADMIN_BACKUP_TARGETS_PATH: join(stateDir, "backup-targets.json"),
        FEDERIS_ADMIN_DR_DRILLS_PATH: join(stateDir, "dr-drills.json"),
        FEDERIS_ADMIN_SLO_STATUS_PATH: join(stateDir, "slo-status.json"),
        FEDERIS_ADMIN_OPERATIONS_PATH: join(stateDir, "operations.json"),
        FEDERIS_ADMIN_API_KEY_CREDENTIALS_PATH: join(stateDir, "api-key-credentials.json"),
        FEDERIS_TOKENIZATION_VAULT_MODE: "file",
        FEDERIS_ALLOW_FILE_TOKENIZATION_VAULT: "true",
        FEDERIS_TOKENIZATION_VAULT_PATH: join(stateDir, "token-vault.json"),
        FEDERIS_TOKENIZATION_KEY: "local-test-tokenization-key"
      }
    });
  });

  afterEach(async () => {
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("manages visual Agent Studio workflows and lifecycle promotions", async () => {
    // 1. List initial workflows (should return empty or defaults)
    const listRes = await app.inject({
      method: "GET",
      url: "/api/admin/workflows",
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.workflows).toBeDefined();

    // Register a connector pointed at a genuinely reachable endpoint (see
    // reachableServer above) rather than reusing the seed "conn-1", whose
    // fictional internal hostname now correctly reports DEGRADED against
    // the real connectivity check instead of a fake CONNECTED pass.
    const connectorRegisterRes = await app.inject({
      method: "POST",
      url: "/api/admin/connectors",
      payload: {
        name: "Core Banking Extract (Live)",
        type: "aml",
        config: { endpoint: reachableUrl },
        tenant: "tenant_federis_internal",
        workspace: "workspace_mission_ops",
        dataDomain: "transactions_live",
        purpose: "Fraud triage grounding",
        retention: "7 Years",
        sourceOwner: "Data Custodian Office",
        registeredBy: "ops_admin"
      },
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(connectorRegisterRes.statusCode).toBe(200);
    const liveConnector = connectorRegisterRes
      .json()
      .connectors.find((c: DataConnector) => c.name === "Core Banking Extract (Live)" && c.dataDomain === "transactions_live");
    expect(liveConnector).toBeDefined();
    const approveConnectorForExecRes = await app.inject({
      method: "PATCH",
      url: `/api/admin/connectors/${liveConnector.id}/approve`,
      payload: { approved: true, actorId: "risk-control-approver", reason: "Approved for workflow execution test." },
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(approveConnectorForExecRes.statusCode).toBe(200);

    // 2. Register/Create a new workflow
    const testWorkflow = {
      id: "wf-credit-underwrite",
      name: "Credit Underwriting Agent",
      version: 1,
      lifecycleStatus: "DRAFT",
      trigger: "loan_application_submitted",
      dataDomains: ["credit", "customer_records"],
      connector: liveConnector.id,
      retrievalPolicy: "strict-consent",
      guardrailPolicy: "pii-mask-financial-safety",
      modelRoute: "federis-secure-mini",
      approver: "Risk Management Committee",
      auditExport: "immutable-s3-audit-log",
      sla: "2000ms",
      nodes: [
        {
          id: "node-1",
          type: "rag",
          title: "Credit Registry Matcher",
          status: "configured",
          position: { x: 100, y: 150 },
          description: "Retrieve credit history documents",
          config: {}
        },
        {
          id: "node-2",
          type: "guardrail",
          title: "PII Masking",
          status: "configured",
          position: { x: 300, y: 150 },
          description: "Mask sensitive SSN/tax identifiers",
          config: {}
        }
      ],
      edges: [
        { from: "node-1", to: "node-2" }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const createRes = await app.inject({
      method: "POST",
      url: "/api/admin/workflows",
      payload: testWorkflow,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(createRes.statusCode).toBe(200);
    const createBody = createRes.json();
    expect(createBody.workflows.some((w: AgentWorkflow) => w.id === "wf-credit-underwrite")).toBe(true);

    // 3. Block invalid lifecycle jumps.
    const invalidDeployRes = await app.inject({
      method: "PATCH",
      url: "/api/admin/workflows/wf-credit-underwrite/promote",
      payload: {
        action: "deploy",
        actorId: "admin",
        reason: "Attempting to bypass maker-checker workflow approval"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(invalidDeployRes.statusCode).toBe(400);

    // 4. Promote workflow: DRAFT -> VALIDATED
    const promoteRes = await app.inject({
      method: "PATCH",
      url: "/api/admin/workflows/wf-credit-underwrite/promote",
      payload: {
        action: "validate",
        actorId: "admin",
        reason: "Validating edge layout and policy parameters"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(promoteRes.statusCode).toBe(200);
    const promotedWf = promoteRes.json().workflows.find((w: AgentWorkflow) => w.id === "wf-credit-underwrite");
    expect(promotedWf.lifecycleStatus).toBe("VALIDATED");
    expect(promotedWf.version).toBe(2);
    expect(promotedWf.approvalHistory).toHaveLength(1);

    // 5. Execution remains blocked until a separate approver signs and the workflow is deployed.
    const blockedExecRes = await app.inject({
      method: "POST",
      url: "/api/admin/workflows/wf-credit-underwrite/execute",
      payload: {
        query: "Analyze credit limits for customer CUST-88319"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(blockedExecRes.statusCode).toBe(409);

    // 6. Promote workflow: VALIDATED -> APPROVED -> DEPLOYED.
    const approveRes = await app.inject({
      method: "PATCH",
      url: "/api/admin/workflows/wf-credit-underwrite/promote",
      payload: {
        action: "approve",
        actorId: "admin",
        approver: "risk-control-approver",
        reason: "Risk control review approved connector, guardrail, and audit route"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(approveRes.statusCode).toBe(200);
    const approvedWf = approveRes.json().workflows.find((w: AgentWorkflow) => w.id === "wf-credit-underwrite");
    expect(approvedWf.lifecycleStatus).toBe("APPROVED");
    expect(approvedWf.approvalHistory).toHaveLength(2);

    const deployRes = await app.inject({
      method: "PATCH",
      url: "/api/admin/workflows/wf-credit-underwrite/promote",
      payload: {
        action: "deploy",
        actorId: "admin",
        reason: "Deploying approved bank workflow for controlled execution"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(deployRes.statusCode).toBe(200);
    const deployedWf = deployRes.json().workflows.find((w: AgentWorkflow) => w.id === "wf-credit-underwrite");
    expect(deployedWf.lifecycleStatus).toBe("DEPLOYED");
    expect(deployedWf.approvalHistory).toHaveLength(3);

    // 7. Test run/execute the workflow against the platform query gateway.
    const execRes = await app.inject({
      method: "POST",
      url: "/api/admin/workflows/wf-credit-underwrite/execute",
      payload: {
        query: "Analyze credit limits for customer CUST-88319"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    console.log("EXECUTE RESPONSE PAYLOAD:", execRes.payload);
    expect(execRes.statusCode).toBe(200);
    const execBody = execRes.json();
    expect(execBody.status).toBeDefined();
    expect(execBody.traceId).toBeDefined();
    expect(execBody.logs).toBeDefined();
    expect(execBody.logs).toContain("[CONNECTOR] Core Banking Extract (Live) approved for transactions_live.");
    expect(execBody.connectorHealth.status).toBe("CONNECTED");
    expect(execBody.nodeResults).toHaveLength(2);
    expect(execBody.nodeResults[0].nodeType).toBe("rag");

    // 8. Retrieve traces for the executed workflow.
    const tracesRes = await app.inject({
      method: "GET",
      url: `/api/admin/workflows/wf-credit-underwrite/traces`,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(tracesRes.statusCode).toBe(200);
    const tracesBody = tracesRes.json();
    expect(tracesBody.traces).toBeDefined();
    expect(tracesBody.traces.length).toBeGreaterThan(0);
    expect(tracesBody.traces[0].workflowId).toBe("wf-credit-underwrite");
    expect(tracesBody.traces[0].nodeResults).toHaveLength(2);
  });

  it("manages the bank data connector catalog and approvals", async () => {
    // 1. Get initial data connectors (should return seed data)
    const listRes = await app.inject({
      method: "GET",
      url: "/api/admin/connectors",
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.connectors).toBeDefined();
    expect(listBody.connectors.length).toBeGreaterThan(0);

    // 2. Register a new Data Connector (Core Banking Extract)
    const testConnector = {
      name: "AML Suspicious Case Feed",
      type: "aml",
      config: {
        endpoint: reachableUrl,
        authSecretRef: "vault://aml-secret-key"
      },
      tenant: "BankHQ-Security",
      dataDomain: "aml_triages",
      purpose: "Ingest daily high-value transactional narratives",
      retention: "7 Years",
      sourceOwner: "AML Compliance Officer",
      registeredBy: "sre-sec-lead"
    };

    const registerRes = await app.inject({
      method: "POST",
      url: "/api/admin/connectors",
      payload: testConnector,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(registerRes.statusCode).toBe(200);
    const registerBody = registerRes.json();
    const newlyCreated = registerBody.connectors.find((c: DataConnector) => c.name === "AML Suspicious Case Feed");
    expect(newlyCreated).toBeDefined();
    expect(newlyCreated.approvalStatus).toBe("PENDING");

    // 3. Maker-Checker approve the data connector indexing
    const approveRes = await app.inject({
      method: "PATCH",
      url: `/api/admin/connectors/${newlyCreated.id}/approve`,
      payload: {
        approved: true,
        actorId: "sec-risk-approver",
        reason: "Source verifies with zero-trust posture and signed metadata schemas"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(approveRes.statusCode).toBe(200);
    const approvedWf = approveRes.json().connectors.find((c: DataConnector) => c.id === newlyCreated.id);
    expect(approvedWf.approvalStatus).toBe("APPROVED");

    const healthRes = await app.inject({
      method: "GET",
      url: `/api/admin/connectors/${newlyCreated.id}/health`,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().health.status).toBe("CONNECTED");
  });

  it("executes sector workflow templates through external adapter connector types", async () => {
    const connectorRes = await app.inject({
      method: "POST",
      url: "/api/admin/connectors",
      payload: {
        name: "Defense ISR Radar Adapter",
        type: "isr_radar",
        config: {
          // isr_radar has no defined protocol (see connector-connectivity.ts) —
          // real connectivity for these "generic" connector types dispatches
          // on the URI scheme in `connectionString`, matching what the
          // registration form's "Connection String / URI" field sends.
          connectionString: reachableUrl,
          syncInterval: "15m"
        },
        tenant: "tenant_federis_internal",
        workspace: "workspace_mission_ops",
        dataDomain: "domain_air_surveillance",
        purpose: "Ground ISR mission summaries through an API-based external adapter",
        retention: "10 Years",
        sourceOwner: "Air Surveillance Directorate",
        registeredBy: "policy_admin"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(connectorRes.statusCode).toBe(200);
    const connector = connectorRes.json().connectors.find((c: DataConnector) => c.name === "Defense ISR Radar Adapter");
    expect(connector.approvalStatus).toBe("PENDING");

    const approveConnectorRes = await app.inject({
      method: "PATCH",
      url: `/api/admin/connectors/${connector.id}/approve`,
      payload: {
        approved: true,
        actorId: "mission-source-approver",
        reason: "ISR adapter provenance, freshness, and source trust metadata verified"
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(approveConnectorRes.statusCode).toBe(200);

    const healthRes = await app.inject({
      method: "GET",
      url: `/api/admin/connectors/${connector.id}/health`,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().health).toMatchObject({
      status: "CONNECTED",
      adapterId: "isr_radar-adapter"
    });

    const workflow = AgentWorkflowSchema.parse({
      id: "wf-defense-isr-test",
      name: "Defense ISR Triage Test Workflow",
      version: 1,
      tenant: "tenant_federis_internal",
      workspace: "workspace_mission_ops",
      lifecycleStatus: "DRAFT",
      trigger: "isr_anomaly_reported",
      dataDomains: ["domain_air_surveillance", "domain_governance"],
      connector: connector.id,
      retrievalPolicy: "mission-need-to-know",
      guardrailPolicy: "mission-opsec-source-protection",
      modelRoute: "federis-secure-mini",
      approver: "Commander Operations Cell",
      auditExport: "defense-mission-evidence-pack",
      sla: "1200ms",
      purpose: "Mission workflow execution with OPSEC guardrails and commander release evidence",
      consentBasis: "approved_mission_need_to_know",
      riskTier: "CRITICAL",
      ownerDepartment: "Joint Operations Command",
      retention: "10 Years",
      classification: "SECRET",
      mrmEvidence: ["Signed model artifact and OPSEC leakage test attached."],
      nodes: [
        {
          id: "source",
          type: "rag",
          title: "ISR Radar Feed Grounding",
          status: "configured",
          position: { x: 100, y: 150 },
          description: "Ground through approved ISR adapter",
          config: { sourceTrustMin: 0.7 }
        },
        {
          id: "opsec",
          type: "guardrail",
          title: "OPSEC Guardrail",
          status: "configured",
          position: { x: 300, y: 150 },
          description: "Block source identity and mission leakage",
          config: { failClosed: true }
        },
        {
          id: "brief",
          type: "agent",
          title: "Mission Brief Agent",
          status: "configured",
          position: { x: 500, y: 150 },
          description: "Draft grounded ISR brief",
          config: { temperature: 0.2 }
        },
        {
          id: "approval",
          type: "approval",
          title: "Commander Release",
          status: "configured",
          position: { x: 700, y: 150 },
          description: "Require release approval",
          config: { approverRole: "COMMANDER_OPS" }
        }
      ],
      edges: [
        { from: "source", to: "opsec" },
        { from: "opsec", to: "brief" },
        { from: "brief", to: "approval" }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const saveRes = await app.inject({
      method: "POST",
      url: "/api/admin/workflows",
      payload: workflow,
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(saveRes.statusCode).toBe(200);

    for (const payload of [
      { action: "validate", reason: "Validated Defense ISR DAG and connector source trust." },
      {
        action: "approve",
        approver: "commander_ops",
        reason: "Commander approved mission workflow for controlled execution."
      },
      { action: "deploy", reason: "Deploying approved Defense ISR workflow." }
    ] as const) {
      const res = await app.inject({
        method: "PATCH",
        url: "/api/admin/workflows/wf-defense-isr-test/promote",
        payload: {
          actorId: "policy_admin",
          ...payload
        },
        headers: {
          authorization: "Bearer local-token-platform-admin"
        }
      });
      expect(res.statusCode).toBe(200);
    }

    const executeRes = await app.inject({
      method: "POST",
      url: "/api/admin/workflows/wf-defense-isr-test/execute",
      payload: {
        query: "Summarize drone activity in the western corridor for an India-only analyst."
      },
      headers: {
        authorization: "Bearer local-token-platform-admin"
      }
    });
    expect(executeRes.statusCode).toBe(200);
    const executeBody = executeRes.json();
    expect(executeBody.connectorHealth.status).toBe("CONNECTED");
    expect(executeBody.logs.join("\n")).toContain("Defense ISR Radar Adapter approved for domain_air_surveillance");
    expect(executeBody.nodeResults).toHaveLength(4);
    expect(executeBody.nodeResults[3].evidence).toContain("Approval evidence exists for Commander Operations Cell.");
  });
});
