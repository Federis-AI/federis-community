import { ChatConversationSchema, ChatMessageExchangeSchema } from "@federis/contracts";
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
  FEDERIS_DEMO_ANALYST_USERNAME: "employee",
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password",
  FEDERIS_DEMO_ADMIN_USERNAME: "manager",
  FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password"
};

const login = async (
  app: ReturnType<typeof createApp>,
  username: string,
  password: string
): Promise<string> => {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password }
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
};

type Call = { task?: string; question: string; history?: Array<{ role: string; content: string }>; requestedModel: string; retrieval: { citations: Array<{ excerpt: string }> } };

const withRecordingModel = (app: ReturnType<typeof createApp>, intents: string[]) => {
  const calls: Call[] = [];
  Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
    inferenceProvider: {
      generate: async (input: Call) => {
        calls.push(input);
        return {
          provider: "recording-provider",
          model: input.requestedModel,
          // Answers from the retrieved evidence when there is any, so grounded
          // turns pass the hallucination shield (refused exchanges are
          // deliberately left out of later history).
          answer:
            input.task === "instruction"
              ? intents.shift() ?? "not json"
              : input.retrieval.citations[0]?.excerpt ?? `answer to: ${input.question}`,
          confidence: 0.9,
          citations: input.retrieval.citations,
          notes: [],
          latencyMs: 1,
          degraded: false
        };
      }
    }
  });
  return calls;
};

const intent = (route: string, isFollowUp: boolean, standalone: string) =>
  JSON.stringify({ route, requires_grounding: route === "INTERNAL_KNOWLEDGE", is_follow_up: isFollowUp, standalone_query: standalone, language: "en", romanized: false });

const startConversation = async (app: ReturnType<typeof createApp>) => {
  const token = await login(app, "employee", "employee-test-password");
  const headers = { authorization: `Bearer ${token}` };
  const created = ChatConversationSchema.parse(
    (
      await app.inject({
        method: "POST",
        url: "/api/chat/conversations",
        headers,
        payload: { title: "New conversation", model: "federis-secure-mini" }
      })
    ).json()
  );
  const send = async (content: string) => {
    const response = await app.inject({
      method: "POST",
      url: `/api/chat/conversations/${created.id}/messages`,
      headers,
      payload: { content, model: "federis-secure-mini", attachments: [] }
    });
    expect(response.statusCode).toBe(200);
    return ChatMessageExchangeSchema.parse(response.json());
  };
  return send;
};

describe("chat conversation memory with LLM routing", () => {
  it("a general follow-up keeps the (PUBLIC) conversation instead of dropping all history", async () => {
    const app = createApp({ config });
    try {
      await app.ready();
      const calls = withRecordingModel(app, [
        intent("GENERAL_KNOWLEDGE", false, "what is kubernetes"),
        intent("GENERAL_KNOWLEDGE", true, "how kubernetes schedules pods")
      ]);
      const send = await startConversation(app);
      await send("What is Kubernetes?");
      await send("explain how it schedules pods");

      const answers = calls.filter((call) => !call.task || call.task === "answer");
      expect(answers).toHaveLength(2);
      expect(answers[1]!.question).toBe("[user] explain how it schedules pods");
      expect(answers[1]!.history?.map((turn) => turn.role)).toEqual(["user", "assistant"]);
      expect(answers[1]!.history?.[0]!.content).toBe("What is Kubernetes?");
      // Classified once, in the chat route — not again inside execute().
      expect(calls.filter((call) => call.task === "instruction")).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it("a follow-up to an internal exchange stays at that exchange's classification, with its context", async () => {
    const app = createApp({ config });
    try {
      await app.ready();
      const calls = withRecordingModel(app, [
        intent("INTERNAL_KNOWLEDGE", false, "western corridor activity summary"),
        intent("GENERAL_KNOWLEDGE", true, "explain the western corridor activity in more detail")
      ]);
      const send = await startConversation(app);
      const first = await send("Summarize western corridor activity.");
      const second = await send("explain more");

      expect(first.userMessage.classification).not.toBe("PUBLIC");
      expect(second.userMessage.classification).toBe(first.userMessage.classification);
      const answers = calls.filter((call) => !call.task || call.task === "answer");
      expect(answers[1]!.history?.[0]!.content).toBe("Summarize western corridor activity.");
    } finally {
      await app.close();
    }
  });
});
