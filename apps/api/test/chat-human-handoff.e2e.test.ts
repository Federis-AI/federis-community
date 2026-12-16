import {
  ChatConversationSchema,
  ChatMessageExchangeSchema,
  HumanEscalationSchema
} from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";
import type {
  HandoffRequest,
  HumanHandoff
} from "../src/infrastructure/repositories/human-handoff-repository.js";

// RBI MRMF §59(iii) (F12): asking for a human from chat queues a handoff for
// the tenant's handlers when the durable queue exists (PostgreSQL; the queue
// itself is covered in mrmf-human-handoff.postgres.test.ts), and is recorded
// in the audit trail otherwise. BDD: bdd-specs/mrmf/human-oversight.feature.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_AUTH_MODE: "disabled" as const,
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
  FEDERIS_DEMO_ANALYST_USERNAME: "employee",
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password",
  FEDERIS_DEMO_ADMIN_USERNAME: "manager",
  FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password"
};

describe("chat human handoff (§59(iii))", () => {
  let app: ReturnType<typeof createApp>;
  let headers: Record<string, string>;

  beforeEach(async () => {
    app = createApp({ config });
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "employee", password: "employee-test-password" }
    });
    headers = {
      authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}`
    };
  });

  afterEach(async () => {
    await app.close();
  });

  /** A conversation with one answered question; returns the escalate URL. */
  const answeredMessage = async () => {
    const conversation = ChatConversationSchema.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/chat/conversations",
          headers,
          payload: { title: "Loan question", model: "federis-secure-mini" }
        })
      ).json()
    );
    const exchange = ChatMessageExchangeSchema.parse(
      (
        await app.inject({
          method: "POST",
          url: `/api/chat/conversations/${conversation.id}/messages`,
          headers,
          payload: {
            content: "Why was my request declined?",
            model: "federis-secure-mini",
            attachments: []
          }
        })
      ).json()
    );
    return {
      url: `/api/chat/conversations/${conversation.id}/messages/${exchange.assistantMessage.id}/escalate`,
      conversationId: conversation.id,
      message: exchange.assistantMessage
    };
  };

  it("without the durable queue, records the request (REQUESTED)", async () => {
    const { url } = await answeredMessage();
    const response = await app.inject({
      method: "POST",
      url,
      headers,
      payload: { reason: "I want to talk to a person." }
    });
    expect(response.statusCode).toBe(201);
    expect(HumanEscalationSchema.parse(response.json()).status).toBe(
      "REQUESTED"
    );
  });

  it("with the queue, queues one handoff per answer with the profile's SLA", async () => {
    const requests: Array<{ tenantId: string; input: HandoffRequest }> = [];
    const stored = new Map<string, HumanHandoff>();
    (app as unknown as { humanHandoffs: unknown }).humanHandoffs = {
      request: async (tenantId: string, input: HandoffRequest) => {
        requests.push({ tenantId, input });
        const existing = stored.get(input.messageId);
        if (existing) return { handoff: existing, created: false };
        const createdAt = new Date();
        const handoff = {
          id: "3f0e9d2c-6a43-4f11-9a3e-2b2f1c9e7a10",
          escalationStatus: "PENDING",
          createdAt,
          slaDueAt: new Date(createdAt.getTime() + input.slaMinutes * 60_000),
          acknowledgedById: null,
          resolvedAt: null
        } as unknown as HumanHandoff;
        stored.set(input.messageId, handoff);
        return { handoff, created: true };
      }
    };
    const { url, conversationId, message } = await answeredMessage();

    const first = await app.inject({
      method: "POST",
      url,
      headers,
      payload: { reason: "I want to talk to a person." }
    });
    expect(first.statusCode).toBe(201);
    const escalation = HumanEscalationSchema.parse(first.json());
    expect(escalation).toMatchObject({
      escalationId: "3f0e9d2c-6a43-4f11-9a3e-2b2f1c9e7a10",
      status: "QUEUED"
    });
    expect(
      new Date(escalation.slaDueAt!).getTime() -
        new Date(escalation.requestedAt).getTime()
    ).toBe(BASELINE_CONTROL_PROFILE.humanHandoff.slaMinutes * 60_000);
    expect(requests[0]!.input).toMatchObject({
      conversationId,
      messageId: message.id,
      reason: "I want to talk to a person.",
      catalogModelId: message.model ?? null,
      slaMinutes: BASELINE_CONTROL_PROFILE.humanHandoff.slaMinutes
    });

    const again = await app.inject({
      method: "POST",
      url,
      headers,
      payload: {}
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().escalationId).toBe(escalation.escalationId);
  });
});
