import {
  AuditExportResponseSchema,
  AuditLogResponseSchema,
  ControlCenterSnapshotSchema,
  MetricsSnapshotSchema,
  QueryResponseSchema
} from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// These tests exercise routing/serving, not MRMF governance: the bundled
// catalog's HIGH/CRITICAL models carry no hallucination evidence, so the
// MRMF runtime gate runs in shadow mode here. Enforce mode is covered by the
// mrmf-runtime-eligibility and mrmf-gate-routes suites.
describe("Federis AI Stage 6 observability", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_MRMF_GATE_MODE: "shadow"
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns filtered audit events with correlated trace metadata", async () => {
    const queryResponse = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question:
          "Summarize drone activity in the western corridor for account 1234567890123456.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });
    const queryBody = QueryResponseSchema.parse(queryResponse.json());

    const auditResponse = await app.inject({
      method: "GET",
      url: `/api/audit?requestId=${queryBody.requestId}&interventionType=PII_MASK`
    });
    const auditBody = AuditLogResponseSchema.parse(auditResponse.json());

    expect(auditBody.filters.requestId).toBe(queryBody.requestId);
    expect(auditBody.verification.verified).toBe(true);
    expect(auditBody.events.length).toBeGreaterThan(0);
    expect(new Set(auditBody.events.map((event) => event.traceId))).toEqual(
      new Set([queryBody.traceId])
    );
    expect(auditBody.events[0]?.integrity.previousHash.length).toBeGreaterThan(
      0
    );
    expect(auditBody.events.map((event) => event.sequence)).toEqual(
      [...auditBody.events]
        .sort((left, right) => left.sequence - right.sequence)
        .map((event) => event.sequence)
    );

    const exportResponse = await app.inject({
      method: "GET",
      url: `/api/audit/export?requestId=${queryBody.requestId}&format=ndjson`
    });
    const exportBody = AuditExportResponseSchema.parse(exportResponse.json());

    expect(exportBody.format).toBe("ndjson");
    expect(exportBody.fileName.endsWith(".ndjson")).toBe(true);
    expect(exportBody.payload).toContain(queryBody.requestId);

    const proofResponse = await app.inject({
      method: "GET",
      url: `/api/audit/proof-of-execution?traceId=${queryBody.traceId}`
    });
    const proofBody = proofResponse.json();

    expect(proofResponse.statusCode).toBe(200);
    expect(proofBody.productName).toBe("Federis AI");
    expect(proofBody.evidenceScope).toBe("trace");
    expect(proofBody.trace.traceId).toBe(queryBody.traceId);
    expect(proofBody.identity.actorUserId).toBe("analyst_l2_india");
    expect(proofBody.opaPolicyEvidence.length).toBeGreaterThan(0);
    expect(proofBody.piiRedactionEvidence.sanitizedPrompt).toContain("[");
    expect(proofBody.modelEvidence.selectedModel).toBe("federis-secure-mini");
    expect(proofBody.ragEvidence.retrievedDocumentCount).toBeGreaterThan(0);
    expect(proofBody.chainEvidence.globalChainHeadHash).toBe(
      proofBody.verification.chainHeadHash
    );
    expect(proofBody.controlEvidence.coversQueryExecution).toBe(true);
    expect(proofBody.eventEvidence.length).toBe(proofBody.trace.eventCount);
    expect(proofBody.proofHash.length).toBe(64);

    const eventProofResponse = await app.inject({
      method: "GET",
      url: `/api/audit/proof-of-execution?eventId=${proofBody.eventEvidence[0].id}`
    });
    const eventProofBody = eventProofResponse.json();

    expect(eventProofResponse.statusCode).toBe(200);
    expect(eventProofBody.evidenceScope).toBe("event-trace");
    expect(eventProofBody.trace.traceId).toBe(queryBody.traceId);

    const missingEventResponse = await app.inject({
      method: "GET",
      url: "/api/audit/proof-of-execution?eventId=evt_missing"
    });
    expect(missingEventResponse.statusCode).toBe(404);
  });

  it("adds OpenTelemetry and OpenSearch investigation links when correlation is configured", async () => {
    await app.close();
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_MRMF_GATE_MODE: "shadow",
        FEDERIS_OBSERVABILITY_CORRELATION_MODE: "enabled",
        FEDERIS_OBSERVABILITY_TRACE_UI_URL: "http://jaeger.local:16686",
        FEDERIS_OBSERVABILITY_LOG_SEARCH_URL: "http://opensearch.local:9200",
        FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX: "federis-api-*",
        FEDERIS_OBSERVABILITY_METRICS_UI_URL: "http://prometheus.local:9090"
      }
    });

    const queryResponse = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });
    const queryBody = QueryResponseSchema.parse(queryResponse.json());

    const auditResponse = await app.inject({
      method: "GET",
      url: `/api/audit?traceId=${queryBody.traceId}`
    });
    const auditBody = AuditLogResponseSchema.parse(auditResponse.json());

    expect(auditBody.filters.traceId).toBe(queryBody.traceId);
    expect(auditBody.correlation.mode).toBe("configured");
    expect(auditBody.correlation.traceSearchEnabled).toBe(true);
    expect(auditBody.correlation.logSearchEnabled).toBe(true);
    expect(auditBody.correlation.metricsSearchEnabled).toBe(true);
    expect(auditBody.correlation.links.map((link) => link.kind)).toEqual([
      "trace",
      "logs",
      "metrics"
    ]);
    expect(auditBody.correlation.links[0]?.url).toContain(
      encodeURIComponent(queryBody.traceId)
    );
    expect(auditBody.correlation.links[1]?.query).toContain(queryBody.traceId);

    const controlCenterResponse = await app.inject({
      method: "GET",
      url: "/api/control-center"
    });
    const controlCenter = ControlCenterSnapshotSchema.parse(
      controlCenterResponse.json()
    );
    expect(controlCenter.observability.mode).toBe("configured");
    expect(controlCenter.observability.logIndex).toBe("federis-api-*");
  });

  it("publishes request counters, timings, and circuit state through metrics", async () => {
    await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "policy_admin",
        question:
          "Provide Pacific ISR governance review and simulate provider failure.",
        targetRegion: "US",
        requestedClassification: "SECRET",
        requestedModel: "federis-strategic-review"
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/metrics"
    });
    const body = MetricsSnapshotSchema.parse(response.json());

    expect(body.counters.requests_total).toBeGreaterThanOrEqual(1);
    expect(body.counters.inference_failures_total).toBeGreaterThanOrEqual(1);
    expect(body.timingsMs.query_total).toBeGreaterThanOrEqual(0);
    expect(body.circuitState["vllm-compatible"]).toBe("OPEN");
  });
});
