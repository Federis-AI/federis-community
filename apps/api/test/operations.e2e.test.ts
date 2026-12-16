import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

describe("Federis AI Stage 9 operations baseline", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    app = createApp({
      config: {
        FEDERIS_API_HOST: "0.0.0.0",
        FEDERIS_API_PORT: 4000,
        FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
        FEDERIS_RATE_LIMIT_MAX: 1,
        FEDERIS_ALLOWED_ORIGINS: "*",
        FEDERIS_ENABLE_DEMO_FAILURES: true,
        FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_AUDIT_VAULT_MODE: "memory",
        FEDERIS_AUDIT_VAULT_DIR: ".federis/test-audit",
        FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
        FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled",
        FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "absent",
        FEDERIS_POLICY_ENGINE_MODE: "local",
        FEDERIS_OPA_URL: "http://localhost:8181",
        FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
        FEDERIS_OPA_TIMEOUT_MS: 750,
        FEDERIS_LLM_OBSERVABILITY_MODE: "disabled",
        FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_KEYCLOAK_JWKS_URL:
          "http://localhost:8080/realms/federis/protocol/openid-connect/certs",
        FEDERIS_AUTH_TIMEOUT_MS: 750
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("reports live and ready health checks with bootstrap status", async () => {
    const live = await app.inject({
      method: "GET",
      url: "/health/live"
    });
    const ready = await app.inject({
      method: "GET",
      url: "/health/ready"
    });

    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(200);
    expect(live.json().checks.bootstrapLoaded).toBe(true);
    expect(ready.json().checks.providersConfigured).toBe(true);
    expect(ready.json().checks.auditDurable).toBe(false);
    expect(ready.json().checks.auditSigned).toBe(false);
    expect(ready.json().checks.auditMirrored).toBe(false);
    expect(ready.json().checks.workloadIdentityReady).toBe(false);
    expect(ready.json().checks.serviceMtlsStrict).toBe(false);
    expect(ready.json().checks.mountedSecretProvider).toBe(false);
    expect(live.headers["x-content-type-options"]).toBe("nosniff");
    expect(live.headers["x-frame-options"]).toBe("DENY");
  });

  it("accepts local demo admin credentials for the admin console login", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        username: " local_admin ",
        password: " local_dev_only "
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      accessToken: "local-token-platform-admin",
      role: "platform-admin",
      userId: "local_admin"
    });
  });

  it("allows the local admin console origin to preflight credential login", async () => {
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/auth/login",
      headers: {
        origin: "http://localhost:5174",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type"
      }
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBe(
      "http://localhost:5174"
    );
    expect(response.headers["access-control-allow-headers"]).toContain(
      "content-type"
    );
  });

  it("rate limits repeated query submissions", async () => {
    const payload = {
      userId: "analyst_l2_india",
      question: "Summarize drone activity in the western corridor.",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      requestedModel: "federis-secure-mini"
    };

    const first = await app.inject({
      method: "POST",
      url: "/api/query",
      payload
    });
    const second = await app.inject({
      method: "POST",
      url: "/api/query",
      payload
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    expect(second.json().error).toContain("Rate limit exceeded");
  });
});
