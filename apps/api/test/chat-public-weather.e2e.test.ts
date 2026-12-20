import {
  ChatConversationSchema,
  ChatMessageExchangeSchema
} from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const config = {
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 50,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: true,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_PUBLIC_WEATHER_ENABLED: true,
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
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password"
};

const login = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "employee", password: "employee-test-password" }
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
};

describe("Federis public utility chat grounding", () => {
  it("auto-routes weather questions without leaking prior sensitive chat context", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "geocoding-api.open-meteo.com") {
        return new Response(
          JSON.stringify({
            results: [
              {
                name: "Noida",
                country: "India",
                latitude: 28.58,
                longitude: 77.33,
                timezone: "Asia/Kolkata"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.hostname === "api.open-meteo.com") {
        return new Response(
          JSON.stringify({
            current: {
              temperature_2m: 31.2,
              relative_humidity_2m: 64,
              weather_code: 2,
              wind_speed_10m: 8.4,
              time: "2026-07-12T18:15"
            },
            daily: {
              temperature_2m_max: [34.1],
              temperature_2m_min: [27.4],
              precipitation_probability_max: [40]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("unexpected test fetch", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);

    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "native"
      }
    });
    try {
      const token = await login(app);
      const headers = { authorization: `Bearer ${token}` };
      const conversation = ChatConversationSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/conversations",
            headers,
            payload: { title: "Context isolation", model: "federis-secure-mini" }
          })
        ).json()
      );

      const piiResponse = await app.inject({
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
      expect(piiResponse.statusCode).toBe(200);

      const weatherResponse = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: {
          content: "how is the weather today in noida",
          model: "federis-secure-mini",
          classification: "SECRET",
          attachments: []
        }
      });

      expect(weatherResponse.statusCode).toBe(200);
      const exchange = ChatMessageExchangeSchema.parse(weatherResponse.json());
      expect(exchange.assistantMessage.governance?.finalStatus).toBe("ANSWERED");
      expect(exchange.userMessage.classification).toBe("PUBLIC");
      expect(exchange.assistantMessage.classification).toBe("PUBLIC");
      expect(exchange.assistantMessage.content).toContain("Current weather in Noida, India");
      expect(exchange.assistantMessage.content).toContain("31.2°C");
      expect(exchange.assistantMessage.content).toContain("Sources used:");
      expect(exchange.assistantMessage.content).not.toContain("Aadhaar");
      expect(exchange.assistantMessage.content).not.toContain("loan eligibility");
      expect(exchange.assistantMessage.citations[0]?.title).toContain("Open-Meteo");
      expect(exchange.assistantMessage.citations[0]?.url).toContain("api.open-meteo.com");
    } finally {
      await app.close();
    }
  });

  it("recognizes a commonly misspelled Gurgaon temperature query", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "geocoding-api.open-meteo.com") {
        expect(url.searchParams.get("name")).toBe("gurgaon");
        return new Response(
          JSON.stringify({
            results: [
              {
                name: "Gurugram",
                country: "India",
                latitude: 28.46,
                longitude: 77.03,
                timezone: "Asia/Kolkata"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.hostname === "api.open-meteo.com") {
        return new Response(
          JSON.stringify({
            current: {
              temperature_2m: 32.4,
              relative_humidity_2m: 58,
              weather_code: 1,
              wind_speed_10m: 9.1,
              time: "2026-07-31T12:00"
            },
            daily: {
              temperature_2m_max: [35.2],
              temperature_2m_min: [28.1],
              precipitation_probability_max: [20]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("unexpected test fetch", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);

    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "native"
      }
    });
    try {
      const token = await login(app);
      const headers = { authorization: `Bearer ${token}` };
      const conversation = ChatConversationSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/conversations",
            headers,
            payload: { title: "Gurgaon weather", model: "federis-secure-mini" }
          })
        ).json()
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: {
          content: "how much is the temprate in gurgaon",
          model: "federis-secure-mini",
          classification: "SECRET",
          attachments: []
        }
      });

      expect(response.statusCode).toBe(200);
      const exchange = ChatMessageExchangeSchema.parse(response.json());
      expect(exchange.userMessage.classification).toBe("PUBLIC");
      expect(exchange.assistantMessage.governance?.finalStatus).toBe("ANSWERED");
      expect(exchange.assistantMessage.content).toContain("Current weather in Gurugram, India");
      expect(exchange.assistantMessage.content).toContain("32.4°C");
    } finally {
      await app.close();
    }
  });

  it("treats ordinary employee productivity requests as public utility chat without web search", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) =>
      new Response(`unexpected public fetch: ${String(input)}`, { status: 500 })
    );
    vi.stubGlobal("fetch", fetcher);

    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "native"
      }
    });
    try {
      const token = await login(app);
      const headers = { authorization: `Bearer ${token}` };
      const conversation = ChatConversationSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/conversations",
            headers,
            payload: { title: "Employee productivity", model: "federis-secure-mini" }
          })
        ).json()
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: {
          content: "Draft a short email asking my manager to approve leave for tomorrow.",
          model: "federis-secure-mini",
          classification: "SECRET",
          attachments: []
        }
      });

      expect(response.statusCode).toBe(200);
      const exchange = ChatMessageExchangeSchema.parse(response.json());
      expect(exchange.userMessage.classification).toBe("PUBLIC");
      expect(exchange.assistantMessage.governance?.finalStatus).toBe("ANSWERED");
      expect(
        fetcher.mock.calls.some(([input]) => {
          const host = new URL(String(input)).hostname;
          return host === "open-meteo.com" || host.endsWith(".open-meteo.com");
        })
      ).toBe(false);
    } finally {
      await app.close();
    }
  });
});
