import { generateKeyPairSync, sign } from "node:crypto";

import { REALTIME_CLOSE, REALTIME_SUBPROTOCOL, REALTIME_TOKEN_SUBPROTOCOL_PREFIX, type RealtimeServerMessage } from "@federis/contracts";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { createApp } from "../src/app.js";
import { REALTIME_ROUTE, tokenFromSubprotocols, topicsForMutation } from "../src/routes/realtime.js";

// Realtime signals (bdd-specs/mrmf/realtime-notifications.feature): one
// authenticated WebSocket per console tab; a signal names only what kind of
// thing changed for the tenant, never its content.

const baseConfig = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_REALTIME_COALESCE_MS: 0
};
const keycloakConfig = {
  ...baseConfig,
  FEDERIS_AUTH_MODE: "keycloak" as const,
  FEDERIS_KEYCLOAK_JWKS_URL: "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
  FEDERIS_KEYCLOAK_ISSUER: "http://keycloak.local/realms/federis",
  FEDERIS_KEYCLOAK_AUDIENCE: "federis-ai-api",
  FEDERIS_AUTH_TIMEOUT_MS: 750
};

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "test-key", alg: "RS256", use: "sig" };
const encode = (input: unknown): string => Buffer.from(JSON.stringify(input)).toString("base64url");
const makeToken = (overrides: Record<string, unknown> = {}): string => {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const payload = encode({
    sub: "subject-admin",
    preferred_username: "platform-admin",
    iss: "http://keycloak.local/realms/federis",
    aud: "federis-ai-api",
    exp: now + 300,
    nbf: now - 10,
    tenant_id: "tenant-a",
    realm_access: { roles: ["PLATFORM_ADMIN"] },
    ...overrides
  });
  return `${header}.${payload}.${sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url")}`;
};
const installJwksFetch = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200, headers: { "content-type": "application/json" } }))
  );
/** Opens a real socket to the app (listening on a free port), as a browser would. */
const connect = async (token?: string, clientId?: string): Promise<WebSocket> => {
  if (!app!.server.listening) await app!.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app!.server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}${REALTIME_ROUTE}`,
    [
      REALTIME_SUBPROTOCOL,
      ...(clientId ? [`federis.client.${clientId}`] : []),
      ...(token ? [`${REALTIME_TOKEN_SUBPROTOCOL_PREFIX}${token}`] : [])
    ]
  );
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("unexpected-response", (_request, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    socket.once("error", reject);
  });
  return socket;
};

/** Messages a socket receives, with a wait for the next one. */
const inbox = (socket: WebSocket) => {
  const received: RealtimeServerMessage[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (raw) => {
    received.push(JSON.parse(String(raw)) as RealtimeServerMessage);
    waiters.splice(0).forEach((wake) => wake());
  });
  const next = async (count: number, timeoutMs = 2000): Promise<RealtimeServerMessage[]> => {
    const deadline = Date.now() + timeoutMs;
    while (received.length < count && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    return received.slice(0, count);
  };
  return { received, next };
};
const closed = (socket: WebSocket) => new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

let app: ReturnType<typeof createApp> | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await app?.close();
  app = undefined;
});

describe("realtime topics and token transport", () => {
  it("signals each change's topics by route, and nothing for reads or unlisted routes", () => {
    expect(topicsForMutation("POST", "/api/v2/mrmf/business-cases/:id/decide")).toEqual(["lifecycle"]);
    expect(topicsForMutation("POST", "/api/v2/mrmf/handoffs/:id/claim")).toEqual(["handoffs"]);
    expect(topicsForMutation("POST", "/api/v2/mrmf/notifications/:id/acknowledge")).toEqual(["governance-notifications"]);
    expect(topicsForMutation("POST", "/api/models/:modelId/governance/approve-candidate")).toEqual(["lifecycle", "catalog"]);
    expect(topicsForMutation("PATCH", "/api/admin/users/:userId")).toEqual(["access"]);
    expect(topicsForMutation("POST", "/api/chat/conversations/:id/messages/:messageId/escalate")).toEqual(["handoffs"]);
    expect(topicsForMutation("GET", "/api/v2/mrmf/models")).toEqual([]);
    expect(topicsForMutation("POST", "/api/query")).toEqual([]);
  });

  it("takes the bearer token from its subprotocol only", () => {
    expect(tokenFromSubprotocols(`${REALTIME_SUBPROTOCOL}, ${REALTIME_TOKEN_SUBPROTOCOL_PREFIX}abc.def.ghi`)).toBe("abc.def.ghi");
    expect(tokenFromSubprotocols(REALTIME_SUBPROTOCOL)).toBeUndefined();
    expect(tokenFromSubprotocols(undefined)).toBeUndefined();
  });
});

describe("realtime socket (Keycloak)", () => {
  it("refuses a connection without a valid token", async () => {
    installJwksFetch();
    app = createApp({ config: keycloakConfig });
    await app.ready();
    await expect(connect()).rejects.toThrow("HTTP 401");
    await expect(connect("not-a-jwt")).rejects.toThrow("HTTP 401");
  });

  it("delivers the subscribed topics of the caller's tenant only", async () => {
    installJwksFetch();
    app = createApp({ config: keycloakConfig });
    await app.ready();
    const socket = await connect(makeToken());
    const messages = inbox(socket);
    socket.send(JSON.stringify({ type: "subscribe", topics: ["catalog", "lifecycle"] }));
    expect(await messages.next(1)).toEqual([{ type: "ready", topics: ["catalog", "lifecycle"] }]);

    app.modelBuildNotificationBus.publish("tenant-b", "catalog");
    app.modelBuildNotificationBus.publish("tenant-a", "handoffs");
    app.modelBuildNotificationBus.publish("tenant-a", "catalog");
    expect(await messages.next(2)).toEqual([
      { type: "ready", topics: ["catalog", "lifecycle"] },
      { type: "signal", topic: "catalog" }
    ]);
    await settle();
    expect(messages.received).toHaveLength(2);
    socket.terminate();
  });

  it("closes when the token expires, so the client reconnects with a fresh one", async () => {
    installJwksFetch();
    app = createApp({ config: keycloakConfig });
    await app.ready();
    const socket = await connect(makeToken({ exp: Math.floor(Date.now() / 1000) + 1 }));
    expect(socket.protocol).toBe(REALTIME_SUBPROTOCOL);
    expect(await closed(socket)).toBe(REALTIME_CLOSE.TOKEN_EXPIRED);
  });

  it("refuses a person's sockets beyond their limit before upgrading", async () => {
    installJwksFetch();
    app = createApp({ config: { ...keycloakConfig, FEDERIS_REALTIME_MAX_CONNECTIONS_PER_USER: 1 } });
    await app.ready();
    const first = await connect(makeToken());
    await expect(connect(makeToken())).rejects.toThrow("HTTP 429");
    first.terminate();
  });

  it("holds one socket per browser: a refreshed page's socket replaces the old one at once", async () => {
    installJwksFetch();
    app = createApp({ config: { ...keycloakConfig, FEDERIS_REALTIME_MAX_CONNECTIONS_PER_USER: 1 } });
    await app.ready();
    const before = await connect(makeToken(), "browser-abc123");
    const replaced = closed(before);
    const after = await connect(makeToken(), "browser-abc123");
    expect(await replaced).toBe(REALTIME_CLOSE.REPLACED);
    expect(after.readyState).toBe(WebSocket.OPEN);
    after.terminate();
  });

  it("closes on a message it does not accept", async () => {
    installJwksFetch();
    app = createApp({ config: keycloakConfig });
    await app.ready();
    const socket = await connect(makeToken());
    const code = closed(socket);
    socket.send(JSON.stringify({ type: "subscribe", topics: ["everything"] }));
    expect(await code).toBe(REALTIME_CLOSE.BAD_MESSAGE);
  });
});

describe("realtime socket (local stack, auth disabled)", () => {
  it("signals a Model Factory request to subscribed consoles as soon as it is made", async () => {
    app = createApp({ config: { ...baseConfig, FEDERIS_AUTH_MODE: "disabled", FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true" } });
    await app.ready();
    const socket = await connect();
    const messages = inbox(socket);
    socket.send(JSON.stringify({ type: "subscribe", topics: ["model-builds", "catalog"] }));
    await messages.next(1);

    const create = await app.inject({
      method: "POST",
      url: "/api/admin/model-build-requests",
      headers: { authorization: "Bearer local-token-analyst" },
      payload: {
        operationType: "DOWNLOAD",
        sourceModelId: "org/realtime-model",
        targetModelId: "realtime-model",
        requestedVersion: "1.0.0",
        licenseId: "apache-2.0",
        businessMetadata: {
          businessUnit: "Retail Banking",
          modelOwnerLead: "Product Owner",
          operationalIntendedUse: "Customer support answers from approved documents.",
          targetCustomerImpact: "DIRECT_ADVISORY",
          financialMaterialityLevel: "MEDIUM",
          autonomyLevel: "LOW",
          alternativesConsidered: "Keep the FAQ search.",
          costBenefit: "Saves first-line time for one GPU node.",
          fairnessEthicsAssessment: "Answers do not depend on customer demographics."
        }
      }
    });
    expect(create.statusCode).toBe(201);
    const topics = (await messages.next(3)).filter((message) => message.type === "signal").map((message) => (message as { topic: string }).topic);
    expect(topics).toEqual(expect.arrayContaining(["model-builds", "catalog"]));
    socket.terminate();
  });
});
