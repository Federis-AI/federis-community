import { generateKeyPairSync, sign } from "node:crypto";

import type * as FastifyModule from "fastify";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { KeycloakJwtVerifier } from "../src/infrastructure/auth-verifier.js";
import { routePathOf } from "../src/middleware/route-path.js";

// The router matches a percent-decoded path ("/%61pi/audit" reaches the
// "/api/audit" handler). These tests prove every path-based security decision
// uses that routed path, not the raw request URL.

// Every route the app registers, recorded by wrapping the Fastify factory so
// routes added directly in createApp are seen as well as plugin routes.
const registeredRoutes = vi.hoisted(() => [] as Array<{ method: string; url: string }>);

vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof FastifyModule>();
  const original = actual.default;
  const wrapped = ((...args: unknown[]) => {
    const instance = (original as unknown as (...options: unknown[]) => FastifyInstance)(...args);
    instance.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) {
        registeredRoutes.push({ method: String(method), url: route.url });
      }
    });
    return instance;
  }) as typeof original;
  return { ...actual, default: Object.assign(wrapped, original), fastify: wrapped };
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = {
  ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "test-key",
  alg: "RS256",
  use: "sig"
};

const ISSUER = "http://keycloak.local/realms/federis";
const AUDIENCE = "federis-ai-api";

const keycloakConfig = (overrides: Record<string, unknown> = {}) => ({
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 100_000,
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
  FEDERIS_AUTH_MODE: "keycloak" as const,
  FEDERIS_KEYCLOAK_JWKS_URL: `${ISSUER}/protocol/openid-connect/certs`,
  FEDERIS_KEYCLOAK_ISSUER: ISSUER,
  FEDERIS_KEYCLOAK_AUDIENCE: AUDIENCE,
  FEDERIS_AUTH_TIMEOUT_MS: 750,
  ...overrides
});

const encode = (input: unknown): string => Buffer.from(JSON.stringify(input)).toString("base64url");

const makeToken = (overrides: Record<string, unknown> = {}): string => {
  const now = Math.floor(Date.now() / 1000);
  const signingInput = `${encode({ alg: "RS256", typ: "JWT", kid: "test-key" })}.${encode({
    sub: "subject-analyst",
    preferred_username: "analyst_l2_india",
    iss: ISSUER,
    aud: AUDIENCE,
    exp: now + 300,
    nbf: now - 10,
    realm_access: { roles: ["analyst"] },
    ...overrides
  })}`;
  return `${signingInput}.${sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
};

const installJwksFetch = () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    )
  );
};

// "/api/x" -> "/%61pi/x", "/v1/x" -> "/%761/x": the same route, spelled so a
// raw-string prefix check no longer recognises it.
const encodeFirstSegment = (path: string): string =>
  path.replace(/^\/(.)/u, (_match, first: string) => `/%${first.charCodeAt(0).toString(16)}`);

describe("routePathOf", () => {
  it("is the matched route template, with no query string or encoding", () => {
    expect(routePathOf({ url: "/%61pi/audit?x=1", routeOptions: { url: "/api/audit" } } as never)).toBe("/api/audit");
    expect(routePathOf({ url: "/v1/files/f1", routeOptions: { url: "/v1/files/:fileId" } } as never)).toBe("/v1/files/:fileId");
  });

  it("falls back to the decoded path without its query when no route matched", () => {
    expect(routePathOf({ url: "/%61pi/nothing?x=1", routeOptions: { url: undefined } } as never)).toBe("/api/nothing");
    expect(routePathOf({ url: "/api/nothing", routeOptions: { url: null } } as never)).toBe("/api/nothing");
  });

  it("keeps a path whose encoding cannot be decoded, instead of throwing", () => {
    expect(routePathOf({ url: "/api/%E0%A4%A", routeOptions: { url: undefined } } as never)).toBe("/api/%E0%A4%A");
  });
});

describe("Security decisions use the routed path (Keycloak mode)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["/api/audit", "/%61pi/audit"],
    ["/api/audit", "/api/%61udit"],
    ["/v1/models", "/%761/models"],
    ["/v1/models", "/v%31/models"],
    ["/api/metrics", "/%61pi/metrics"],
    ["/api/bootstrap", "/%61pi/bootstrap"]
  ])("refuses unauthenticated GET %s spelled as %s", async (plain, encoded) => {
    const app = createApp({ config: keycloakConfig() });
    try {
      const plainResponse = await app.inject({ method: "GET", url: plain });
      const encodedResponse = await app.inject({ method: "GET", url: encoded });
      expect(plainResponse.statusCode).toBe(401);
      expect(encodedResponse.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("answers every registered /api and /v1 route the same by plain and encoded path", async () => {
    registeredRoutes.length = 0;
    const app = createApp({ config: keycloakConfig() });
    try {
      await app.ready();
      const routes = registeredRoutes.filter(
        (route) =>
          route.method !== "HEAD" &&
          route.method !== "OPTIONS" &&
          (route.url.startsWith("/api/") || route.url.startsWith("/v1/"))
      );
      expect(routes.length).toBeGreaterThan(100);

      const call = async (method: string, url: string): Promise<number | "timeout"> => {
        const withBody = ["POST", "PUT", "PATCH"].includes(method);
        const request = app.inject({
          method: method as never,
          url,
          ...(withBody ? { payload: {}, headers: { "content-type": "application/json" } } : {})
        });
        const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000));
        const result = await Promise.race([request, timeout]);
        return result === "timeout" ? result : result.statusCode;
      };

      const mismatches: string[] = [];
      const openToAnonymous: string[] = [];
      for (const route of routes) {
        const concrete = route.url.replace(/:[^/]+/gu, "x").replace(/\*/gu, "x");
        const plainStatus = await call(route.method, concrete);
        const encodedStatus = await call(route.method, encodeFirstSegment(concrete));
        if (plainStatus !== encodedStatus) {
          mismatches.push(`${route.method} ${route.url}: plain=${plainStatus} encoded=${encodedStatus}`);
        }
        if (typeof encodedStatus === "number" && encodedStatus < 400) {
          openToAnonymous.push(`${route.method} ${route.url}: ${encodedStatus}`);
        }
      }

      expect(mismatches).toEqual([]);
      // Only the deliberately public routes answer an anonymous caller.
      expect(openToAnonymous.filter((entry) => !/^(GET \/api\/edition|POST \/api\/auth\/login)\b/u.test(entry))).toEqual([]);
    } finally {
      await app.close();
    }
  }, 300_000);

  it.each(["/v1/chat/completions?x=1", "/%761/chat/completions"])(
    "applies the subject check to %s",
    async (url) => {
      installJwksFetch();
      const app = createApp({ config: keycloakConfig() });
      try {
        const response = await app.inject({
          method: "POST",
          url,
          headers: { authorization: `Bearer ${makeToken({ preferred_username: "intelligence_reviewer" })}` },
          payload: {
            model: "federis-secure-mini",
            user: "analyst_l2_india",
            messages: [{ role: "user", content: "Summarize drone activity in the western corridor." }]
          }
        });
        expect(response.statusCode).toBe(403);
      } finally {
        await app.close();
      }
    }
  );

  it("applies the subject check to /api/query?x=1", async () => {
    installJwksFetch();
    const app = createApp({ config: keycloakConfig() });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/query?x=1",
        headers: { authorization: `Bearer ${makeToken({ preferred_username: "intelligence_reviewer" })}` },
        payload: {
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("never writes a malformed bearer token to the logs", async () => {
    const canary = "CANARY-not-a-jwt-7f3e9a";
    const written: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(" "));
      });
    }
    const stdout = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (stdout as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);

    const verifier = new KeycloakJwtVerifier({
      jwksUrl: `${ISSUER}/protocol/openid-connect/certs`,
      timeoutMs: 750,
      issuer: ISSUER,
      audience: AUDIENCE
    });
    await expect(verifier.verifyAuthorizationHeader(`Bearer ${canary}`)).rejects.toThrow();

    const app = createApp({ config: keycloakConfig() });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/audit",
        headers: { authorization: `Bearer ${canary}` }
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
    expect(written.filter((line) => line.includes(canary))).toEqual([]);
  });
});

describe("Rate-limit lanes use the routed path", () => {
  it("bounds other registered routes independently of the management lane", async () => {
    const app = createApp({
      config: keycloakConfig({
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_MANAGEMENT_RATE_LIMIT_MAX: 1
      })
    });
    try {
      expect((await app.inject({ url: "/health/live" })).statusCode).toBe(200);
      expect((await app.inject({ url: "/health/live?probe=2" })).statusCode).toBe(429);
      expect((await app.inject({ url: "/api/admin/users" })).statusCode).not.toBe(429);
    } finally {
      await app.close();
    }
  });

  it("counts /api/query?n=1..5 against one lane", async () => {
    const app = createApp({
      config: keycloakConfig({
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_RATE_LIMIT_MAX: 3
      })
    });
    try {
      const statuses: number[] = [];
      for (let n = 1; n <= 5; n += 1) {
        const response = await app.inject({ method: "POST", url: `/api/query?n=${n}`, payload: {} });
        statuses.push(response.statusCode);
      }
      expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("throttles the management API (/api/admin/*) per IP", async () => {
    const app = createApp({
      config: keycloakConfig({
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_MANAGEMENT_RATE_LIMIT_MAX: 3
      })
    });
    try {
      const statuses: number[] = [];
      for (let n = 1; n <= 6; n += 1) {
        const response = await app.inject({ method: "GET", url: "/api/admin/users" });
        statuses.push(response.statusCode);
      }
      expect(statuses.slice(0, 3)).not.toContain(429);
      expect(statuses.slice(3)).toEqual([429, 429, 429]);
    } finally {
      await app.close();
    }
  });
});
