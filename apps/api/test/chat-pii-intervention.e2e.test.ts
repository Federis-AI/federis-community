import {
  ChatConversationSchema,
  ChatMessageExchangeSchema
} from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

const config = {
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 50,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: true,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_AUDIT_VAULT_DIR: ".federis/test-audit",
  FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
  FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "absent" as const,
  FEDERIS_POLICY_ENGINE_MODE: "local" as const,
  FEDERIS_OPA_URL: "http://localhost:8181",
  FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
  FEDERIS_OPA_TIMEOUT_MS: 750,
  FEDERIS_LLM_OBSERVABILITY_MODE: "disabled" as const,
  FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
  FEDERIS_AUTH_MODE: "disabled" as const,
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
  FEDERIS_DEMO_ANALYST_USERNAME: "retail-banker",
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password",
  FEDERIS_DEMO_ADMIN_USERNAME: "manager",
  FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password"
};

const login = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: {
      username: "retail-banker",
      password: "employee-test-password"
    }
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
};

describe("employee chat PII intervention demo", () => {
  it("returns a visible Aadhaar masking proof for the bank employee prompt", async () => {
    const app = createApp({ config });
    try {
      const token = await login(app);
      const headers = { authorization: `Bearer ${token}` };
      const conversation = ChatConversationSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/conversations",
            headers,
            payload: { title: "Bank employee PII demo", model: "federis-secure-mini" }
          })
        ).json()
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: {
          content:
            "Summarize loan eligibility for Amit Sharma, Aadhaar 1234-5678-9012, who has a $15,000 corporate transaction.",
          model: "federis-secure-mini",
          classification: "CONFIDENTIAL",
          webSearch: false,
          artifactReferences: []
        }
      });

      expect(response.statusCode).toBe(200);
      const exchange = ChatMessageExchangeSchema.parse(response.json());
      const preGuardrail = exchange.assistantMessage.governance?.preGuardrail;
      expect(preGuardrail?.piiIntervention).toBe(true);
      expect(preGuardrail?.action).toBe("MODIFY");
      expect(preGuardrail?.maskedPrompt).toContain("[AADHAAR_1]");
      expect(preGuardrail?.maskedPrompt).not.toContain("1234-5678-9012");
      expect(
        preGuardrail?.interventions.some((intervention) =>
          intervention.displayToken === "[AADHAAR_1]" &&
          (intervention.type === "PII_TOKENIZE" || intervention.type === "PII_MASK")
        )
      ).toBe(true);
      expect(preGuardrail?.failClosed).toBe(true);
      expect(exchange.assistantMessage.governance?.finalStatus).toBe("ANSWERED");
      expect(exchange.assistantMessage.governance?.guardrail).toBe(
        "ALLOW_PII_MASKED_RETAIL_LOAN_DEMO"
      );
      expect(exchange.assistantMessage.content).toContain("[AADHAAR_1]");
      expect(exchange.assistantMessage.content).toContain("cannot make a final credit decision");
    } finally {
      await app.close();
    }
  });
});
