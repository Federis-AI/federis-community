import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildOutboxPayload } from "../src/infrastructure/base-repository.js";
import { parseApiConfig } from "../src/infrastructure/config.js";
import {
  createNotificationProvider,
  LogNotificationProvider,
  WebhookNotificationProvider,
  type GovernanceNotification,
  type NotificationProvider
} from "../src/infrastructure/notifications/index.js";
import { routeGovernanceEvent } from "../src/infrastructure/notifications/routing.js";

// Feature: Governance outbox delivery and notifications
// (bdd-specs/mrmf/outbox-notifications.feature) — the parts that need no
// database: payload enrichment, routing, providers and config.

const message = (overrides: Partial<GovernanceNotification> = {}): GovernanceNotification => ({
  eventId: "8d1f5a4e-0c43-4c2b-9b1f-4b8f3c1e2a10",
  tenantId: "bank-a",
  eventType: "ADMISSIONGATE_MUTATED",
  aggregateType: "AdmissionGate",
  aggregateId: "0b6d6b1c-0d47-4f8e-a2b4-7b5c0b1d2e3f",
  occurredAt: "2026-10-19T00:00:00.000Z",
  recipients: ["role:RMCB_ADMIN", "role:COMPLIANCE"],
  state: { admissionDecision: "DENY" },
  ...overrides
});

// Minimal valid base so only the notification keys vary.
const baseConfig = { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true };
const configWith = (overrides: Record<string, unknown> = {}) => parseApiConfig({ ...baseConfig, ...overrides });

const silentLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("Scenario: The outbox payload carries routing state but no personal data", () => {
  it("keeps auditEventId and adds the model id and enumerated state fields only", () => {
    const payload = buildOutboxPayload("audit-1", {
      id: "0b6d6b1c-0d47-4f8e-a2b4-7b5c0b1d2e3f",
      modelId: "5f0e8f0e-8a8b-4a77-9d43-3f4f1e2d3c4b",
      admissionDecision: "DENY",
      approvalStatus: "PENDING",
      decisionRationale: "Customer Ramesh Kumar complained by phone",
      decisionById: "compliance-officer-7",
      requestJustification: "free text",
      status: "ACCEPTED"
    });
    expect(payload).toEqual({
      auditEventId: "audit-1",
      modelId: "5f0e8f0e-8a8b-4a77-9d43-3f4f1e2d3c4b",
      state: { admissionDecision: "DENY", status: "ACCEPTED" }
    });
  });

  it("drops state values that are not enumerated codes", () => {
    const payload = buildOutboxPayload("audit-2", {
      id: "x",
      status: "closed after call with customer",
      lifecycleState: "DECOMMISSIONED",
      modelId: "not-a-uuid"
    });
    expect(payload).toEqual({ auditEventId: "audit-2", state: { lifecycleState: "DECOMMISSIONED" } });
  });
});

describe("Scenario: Events are routed to the governance roles that must act on them", () => {
  it("routes an admission decision to RMCB, the model owner and compliance", () => {
    expect(routeGovernanceEvent({ eventType: "DEPLOYMENT_MUTATED", state: { admissionDecision: "DENY" } }))
      .toEqual(["RMCB_ADMIN", "MODEL_OWNER", "COMPLIANCE"]);
  });

  it("routes a validation acceptance to the validator as well", () => {
    expect(routeGovernanceEvent({ eventType: "VALIDATION_MUTATED", state: { status: "ACCEPTED" } }))
      .toEqual(["RMCB_ADMIN", "MODEL_OWNER", "MODEL_VALIDATOR", "COMPLIANCE"]);
  });

  it("routes monitoring breaches, exceptions and decommissioning", () => {
    expect(routeGovernanceEvent({ eventType: "MONITORING_MUTATED", state: { containmentStatus: "OPEN", severity: "HIGH" } }))
      .toEqual(["RMCB_ADMIN", "MODEL_OWNER", "COMPLIANCE"]);
    expect(routeGovernanceEvent({ eventType: "APPROVAL_MUTATED", state: { requestType: "EXCEPTION_APPROVAL" } }))
      .toEqual(["RMCB_ADMIN", "MODEL_OWNER", "COMPLIANCE"]);
    expect(routeGovernanceEvent({ eventType: "INVENTORY_MUTATED", state: { lifecycleState: "DECOMMISSIONED" } }))
      .toEqual(["RMCB_ADMIN", "MODEL_OWNER", "COMPLIANCE"]);
  });

  it("sends an event with no specific route to compliance rather than dropping it", () => {
    expect(routeGovernanceEvent({ eventType: "FRAMEWORK_MUTATED", state: {} })).toEqual(["COMPLIANCE"]);
    expect(routeGovernanceEvent({ eventType: "RISK_MUTATED", state: { status: "DRAFT" } })).toEqual(["COMPLIANCE"]);
  });

  // Someone has to act: the role that acts is told.
  it("routes work awaiting someone to the role that acts on it", () => {
    expect(routeGovernanceEvent({ eventType: "VALIDATION_MUTATED", state: { status: "IN_PROGRESS" } })).toEqual(["MODEL_VALIDATOR"]);
    expect(routeGovernanceEvent({ eventType: "LIFECYCLERECORD_MUTATED", state: { status: "PROPOSED" } })).toEqual(["RMCB_ADMIN"]);
    expect(routeGovernanceEvent({ eventType: "LIFECYCLERECORD_MUTATED", state: { status: "APPROVED" } })).toEqual(
      expect.arrayContaining(["MODEL_OWNER", "COMPLIANCE"])
    );
    expect(routeGovernanceEvent({ eventType: "APPROVAL_MUTATED", state: { currentState: "PENDING_APPROVAL" } })).toEqual(
      expect.arrayContaining(["RMCB_ADMIN", "COMPLIANCE", "PLATFORM_ADMIN"])
    );
    expect(routeGovernanceEvent({ eventType: "HUMANHANDOFF_MUTATED", state: { escalationStatus: "PENDING" } })).toEqual(
      expect.arrayContaining(["COMPLIANCE", "PLATFORM_ADMIN"])
    );
  });
});

describe("Scenario: Webhook delivery is signed and time-limited", () => {
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  const listen = async (
    handler: (request: IncomingMessage, body: string, response: ServerResponse) => void
  ): Promise<string> => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => handler(request, Buffer.concat(chunks).toString("utf8"), response));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/hooks/governance`;
  };

  it("POSTs the JSON body with an HMAC-SHA256 signature over the exact bytes", async () => {
    const received: { body: string; signature?: string; contentType?: string; method?: string }[] = [];
    const url = await listen((request, body, response) => {
      received.push({
        body,
        signature: request.headers["x-federis-signature"] as string | undefined,
        contentType: request.headers["content-type"],
        method: request.method
      });
      response.writeHead(202, { "x-message-id": "receiver-42" }).end();
    });
    const provider = new WebhookNotificationProvider({ url, secret: "s3cret", signatureHeader: "X-Federis-Signature", timeoutMs: 5000 });

    const result = await provider.send(message(), {});

    expect(result).toEqual({ messageId: "receiver-42" });
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request!.method).toBe("POST");
    expect(request!.contentType).toBe("application/json");
    expect(JSON.parse(request!.body)).toEqual(message());
    const expected = createHmac("sha256", "s3cret").update(request!.body).digest("hex");
    expect(request!.signature).toBe(`sha256=${expected}`);
  });

  it("falls back to the event id as message id and fails on a non-2xx answer", async () => {
    let status = 200;
    const url = await listen((_request, _body, response) => response.writeHead(status).end());
    const provider = new WebhookNotificationProvider({ url, secret: "s3cret", signatureHeader: "X-Federis-Signature", timeoutMs: 5000 });
    await expect(provider.send(message(), {})).resolves.toEqual({ messageId: message().eventId });

    status = 503;
    await expect(provider.send(message(), {})).rejects.toThrow("webhook responded with HTTP 503");
  });

  it("fails with a timeout error instead of hanging on a slow receiver", async () => {
    const url = await listen((_request, _body, response) => {
      setTimeout(() => response.writeHead(200).end(), 2_000);
    });
    const provider = new WebhookNotificationProvider({ url, secret: "s3cret", signatureHeader: "X-Federis-Signature", timeoutMs: 150 });

    const started = Date.now();
    const failure = await provider.send(message(), {}).catch((error: unknown) => error);

    expect(Date.now() - started).toBeLessThan(1_500);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("webhook delivery timed out after 150 ms");
  });

  it("stops when the caller aborts (worker shutdown)", async () => {
    const url = await listen(() => { /* never answers */ });
    const provider = new WebhookNotificationProvider({ url, secret: "s3cret", signatureHeader: "X-Federis-Signature", timeoutMs: 5000 });
    const controller = new AbortController();
    const pending = provider.send(message(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow("webhook delivery aborted");
  });

  it("never puts the secret or the URL in its error messages", async () => {
    const provider = new WebhookNotificationProvider({
      url: "http://127.0.0.1:1/hook?token=leaky",
      secret: "s3cret",
      signatureHeader: "X-Federis-Signature", timeoutMs: 1000
    });
    const failure = (await provider.send(message(), {}).catch((error: unknown) => error)) as Error;
    expect(failure.message).toMatch(/^webhook delivery failed/);
    expect(failure.message).not.toContain("s3cret");
    expect(failure.message).not.toContain("leaky");
  });
});

describe("Log notification provider and provider selection", () => {
  it("records a structured INFO line and returns a message id", async () => {
    const logger = silentLogger();
    const provider: NotificationProvider = new LogNotificationProvider(logger);
    await expect(provider.send(message(), {})).resolves.toEqual({ messageId: `log:${message().eventId}` });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "mrmf.notification.sent",
        eventId: message().eventId,
        tenantId: "bank-a",
        recipients: ["role:RMCB_ADMIN", "role:COMPLIANCE"]
      }),
      expect.any(String)
    );
  });

  it("defaults to the log provider and builds the webhook provider from config", () => {
    const logger = silentLogger();
    expect(createNotificationProvider(configWith({}), logger).channel).toBe("log");
    const webhookConfig = configWith({
      FEDERIS_GOVERNANCE_NOTIFY_PROVIDER: "webhook",
      FEDERIS_GOVERNANCE_WEBHOOK_URL: "https://hooks.bank.internal/governance",
      FEDERIS_GOVERNANCE_WEBHOOK_SECRET: "s3cret"
    });
    expect(webhookConfig.FEDERIS_GOVERNANCE_NOTIFY_TIMEOUT_MS).toBe(5000);
    expect(createNotificationProvider(webhookConfig, logger).channel).toBe("webhook");
  });

  it("refuses a webhook configuration without an https URL or a secret", () => {
    expect(() => configWith({ FEDERIS_GOVERNANCE_NOTIFY_PROVIDER: "webhook" })).toThrow(/FEDERIS_GOVERNANCE_WEBHOOK_URL/);
    expect(() => configWith({
      FEDERIS_GOVERNANCE_NOTIFY_PROVIDER: "webhook",
      FEDERIS_GOVERNANCE_WEBHOOK_URL: "http://hooks.bank.internal/governance",
      FEDERIS_GOVERNANCE_WEBHOOK_SECRET: "s3cret"
    })).toThrow(/https/);
    expect(() => configWith({
      FEDERIS_GOVERNANCE_NOTIFY_PROVIDER: "webhook",
      FEDERIS_GOVERNANCE_WEBHOOK_URL: "https://hooks.bank.internal/governance"
    })).toThrow(/FEDERIS_GOVERNANCE_WEBHOOK_SECRET/);
  });
});
