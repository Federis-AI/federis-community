import { generateKeyPairSync, sign } from "node:crypto";

import { MetricsSnapshotSchema, QueryResponseSchema } from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048
});

const publicJwk = {
  ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "test-key",
  alg: "RS256",
  use: "sig"
};

const buildConfig = () => ({
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 20,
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
  FEDERIS_KEYCLOAK_JWKS_URL:
    "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
  FEDERIS_KEYCLOAK_ISSUER: "http://keycloak.local/realms/federis",
  FEDERIS_KEYCLOAK_AUDIENCE: "federis-ai-api",
  FEDERIS_AUTH_TIMEOUT_MS: 750
});

const encode = (input: unknown): string =>
  Buffer.from(JSON.stringify(input)).toString("base64url");

const makeToken = (overrides?: Record<string, unknown>): string => {
  const header = encode({
    alg: "RS256",
    typ: "JWT",
    kid: "test-key"
  });
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({
    sub: "subject-analyst",
    preferred_username: "analyst_l2_india",
    iss: "http://keycloak.local/realms/federis",
    aud: "federis-ai-api",
    exp: now + 300,
    nbf: now - 10,
    realm_access: {
      roles: ["analyst"]
    },
    ...overrides
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(signingInput),
    privateKey
  ).toString("base64url");

  return `${signingInput}.${signature}`;
};

const installJwksFetch = () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      })
    )
  );
};

describe("Federis AI Keycloak-compatible authentication", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns backend-issued console permissions for local demo credential login", async () => {
    const app = createApp({
      config: {
        ...buildConfig(),
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_DEMO_DEVOPS_USERNAME: "devops",
        FEDERIS_DEMO_DEVOPS_PASSWORD: "devops-test-password"
      }
    });

    try {
      const loginResponse = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: "devops",
          password: "devops-test-password"
        }
      });
      const login = loginResponse.json() as {
        accessToken: string;
        role: string;
        allowedTabs: string[];
        permissions: string[];
      };
      const sessionResponse = await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: {
          authorization: `Bearer ${login.accessToken}`
        }
      });
      const session = sessionResponse.json() as {
        role: string;
        allowedTabs: string[];
      };

      expect(loginResponse.statusCode).toBe(200);
      expect(login.role).toBe("devops");
      expect(login.allowedTabs).toContain("ai-assistant");
      expect(login.allowedTabs).toContain("federis-ai");
      expect(login.allowedTabs).toContain("llm-providers");
      expect(login.allowedTabs).not.toContain("access-iam");
      expect(login.permissions).toContain("runtime:operate");
      expect(sessionResponse.statusCode).toBe(200);
      expect(session.role).toBe("devops");
      expect(session.allowedTabs).toEqual(login.allowedTabs);
    } finally {
      await app.close();
    }
  });

  // Step 6 added MODEL_VALIDATOR/RMCB_ADMIN as real backend roles with
  // real gates (RMCB oversight approval, board governance, artifact
  // approval), but there was no way to actually log into the admin
  // console as either persona until this fix — the login endpoint only
  // ever recognized a fixed set of usernames, and buildLocalLoginResponse
  // only ever accepted the pre-existing ConsoleRole values.
  it("logs in as model-validator and rmcb-admin, each with model-risk-register reachable and nothing outside their minimal tab set", async () => {
    const app = createApp({
      config: {
        ...buildConfig(),
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_DEMO_MODEL_VALIDATOR_USERNAME: "validator1",
        FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD: "validator-test-password",
        FEDERIS_DEMO_RMCB_ADMIN_USERNAME: "rmcb1",
        FEDERIS_DEMO_RMCB_ADMIN_PASSWORD: "rmcb-test-password"
      }
    });

    try {
      const validatorLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "validator1", password: "validator-test-password" }
      });
      expect(validatorLogin.statusCode).toBe(200);
      const validator = validatorLogin.json() as { role: string; allowedTabs: string[]; roles: string[] };
      expect(validator.role).toBe("model-validator");
      expect(validator.allowedTabs).toContain("model-risk-register");
      expect(validator.allowedTabs).not.toContain("access-iam");
      expect(validator.roles).toContain("MODEL_VALIDATOR");

      const rmcbLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "rmcb1", password: "rmcb-test-password" }
      });
      expect(rmcbLogin.statusCode).toBe(200);
      const rmcb = rmcbLogin.json() as { role: string; allowedTabs: string[]; roles: string[] };
      expect(rmcb.role).toBe("rmcb-admin");
      expect(rmcb.allowedTabs).toContain("model-risk-register");
      expect(rmcb.roles).toContain("RMCB_ADMIN");
    } finally {
      await app.close();
    }
  });

  it("requires local employee credentials and maps the token to a provisioned chat profile", async () => {
    const app = createApp({
      config: {
        ...buildConfig(),
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_DEMO_ADMIN_USERNAME: "manager",
        FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password",
        FEDERIS_DEMO_ANALYST_USERNAME: "employee",
        FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password"
      }
    });

    try {
      const anonymousResponse = await app.inject({
        method: "GET",
        url: "/api/chat/session"
      });
      const loginResponse = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: "employee",
          password: "employee-test-password"
        }
      });
      const login = loginResponse.json() as {
        accessToken: string;
        userId: string;
      };
      const sessionResponse = await app.inject({
        method: "GET",
        url: "/api/chat/session",
        headers: {
          authorization: `Bearer ${login.accessToken}`
        }
      });
      const session = sessionResponse.json() as {
        user: { id: string };
        models: string[];
      };

      expect(anonymousResponse.statusCode).toBe(401);
      expect(loginResponse.statusCode).toBe(200);
      expect(login.userId).toBe("employee");
      expect(sessionResponse.statusCode).toBe(200);
      expect(session.user.id).toBe("analyst_l2_india");
      expect(session.models.length).toBeGreaterThan(0);

      const managerLoginResponse = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: "manager",
          password: "manager-test-password"
        }
      });
      const managerLogin = managerLoginResponse.json() as {
        accessToken: string;
        userId: string;
      };
      const managerSessionResponse = await app.inject({
        method: "GET",
        url: "/api/chat/session",
        headers: {
          authorization: `Bearer ${managerLogin.accessToken}`
        }
      });
      const managerSession = managerSessionResponse.json() as {
        user: { id: string; role: string };
      };

      expect(managerLoginResponse.statusCode).toBe(200);
      expect(managerSessionResponse.statusCode).toBe(200);
      expect(managerLogin.userId).toBe("manager");
      expect(managerSession.user.id).toBe("policy_admin");
      expect(managerSession.user.role).toBe("POLICY_ADMIN");
    } finally {
      await app.close();
    }
  });

  it("disables local credential login when local auth bypass is not explicitly enabled", async () => {
    const app = createApp({
      config: {
        ...buildConfig(),
        FEDERIS_AUTH_MODE: "keycloak",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false,
        FEDERIS_DEMO_ADMIN_USERNAME: "admin",
        FEDERIS_DEMO_ADMIN_PASSWORD: "admin123"
      }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: "admin",
          password: "admin123"
        }
      });

      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("maps an authenticated Keycloak role to a provisioned AI Assistant profile", async () => {
    installJwksFetch();
    const app = createApp({
      config: {
        ...buildConfig(),
        FEDERIS_DEMO_DATASET: "banking"
      }
    });

    try {
      const token = makeToken({
        sub: "2eb2ad2b-a704-4545-97ab-3d5e3f356dc3",
        preferred_username: "r.mehta",
        name: "Rohan Mehta",
        realm_access: {
          roles: ["PLATFORM_ADMIN"]
        }
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/chat/session",
        headers: {
          authorization: `Bearer ${token}`
        }
      });
      const session = response.json() as {
        user: { id: string; role: string };
        models: string[];
      };

      expect(response.statusCode).toBe(200);
      expect(session.user.id).toBe("r.mehta");
      expect(session.user.role).toContain("ADMIN");
      expect(session.models.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("gives the caller's own department, workspaces and data domains in the session", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const member = await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { authorization: `Bearer ${makeToken()}` }
      });
      expect(member.statusCode).toBe(200);
      expect(member.json()).toMatchObject({
        userId: "analyst_l2_india",
        department: "Air Surveillance Directorate",
        workspaceIds: ["workspace_mission_ops"],
        allowedDataDomains: ["domain_air_surveillance", "domain_governance"]
      });

      // Someone with no directory record belongs nowhere.
      const stranger = await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: {
          authorization: `Bearer ${makeToken({
            sub: "subject-stranger",
            preferred_username: "not-in-directory"
          })}`
        }
      });
      expect(stranger.statusCode).toBe(200);
      const session = stranger.json() as Record<string, unknown>;
      expect(session.department).toBe("");
      expect(session.workspaceIds).toEqual([]);
      expect(session.allowedDataDomains).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("maps Keycloak policy_admin role aliases to platform admin authorization", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const token = makeToken({
        sub: "2eb2ad2b-a704-4545-97ab-3d5e3f356dc3",
        preferred_username: "r.mehta",
        name: "Rajesh Mehta",
        realm_access: {
          roles: ["policy_admin"]
        }
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: {
          authorization: `Bearer ${token}`
        }
      });
      const session = response.json() as { role: string; allowedTabs: string[] };

      expect(response.statusCode).toBe(200);
      expect(session.role).toBe("platform-admin");
      expect(session.allowedTabs).toContain("ai-assistant");

      const bootstrapResponse = await app.inject({
        method: "GET",
        url: "/api/bootstrap",
        headers: {
          authorization: `Bearer ${token}`
        }
      });

      expect(bootstrapResponse.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("allows a query when the bearer token subject matches the requested user", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/query",
        headers: {
          authorization: `Bearer ${makeToken()}`
        },
        payload: {
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      });
      const body = QueryResponseSchema.parse(response.json());

      expect(response.statusCode).toBe(200);
      expect(body.finalStatus).toBe("ANSWERED");
    } finally {
      await app.close();
    }
  });

  it("returns only the signed-in employee profile and approved models", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/chat/session",
        headers: {
          authorization: `Bearer ${makeToken()}`
        }
      });
      const body = response.json() as {
        user: { id: string; displayName: string; allowedModels: string[] };
        models: string[];
      };

      expect(response.statusCode).toBe(200);
      expect(body.user.id).toBe("analyst_l2_india");
      expect(body.user.displayName).toBe("Anaya Sharma");
      expect(body.models.length).toBeGreaterThan(0);
      // "auto" is the virtual smart-pairing model; every real model listed
      // must be one assigned to this user.
      expect(body.models.filter((model) => model !== "auto").every((model) => body.user.allowedModels.includes(model))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("fails closed when a valid corporate identity is not provisioned", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/chat/session",
        headers: {
          authorization: `Bearer ${makeToken({
            preferred_username: "unprovisioned.employee"
          })}`
        }
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error:
          "Your corporate identity is valid but has not been provisioned for Federis AI."
      });
    } finally {
      await app.close();
    }
  });

  it("rejects query access without a bearer token", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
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
      const metricsResponse = await app.inject({
        method: "GET",
        url: "/api/metrics",
        headers: {
          authorization: `Bearer ${makeToken()}`
        }
      });
      const metrics = MetricsSnapshotSchema.parse(metricsResponse.json());

      expect(response.statusCode).toBe(401);
      expect(metrics.counters.auth_rejections_total).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("rejects a token that attempts to submit for a different Federis AI user", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/query",
        headers: {
          authorization: `Bearer ${makeToken({
            preferred_username: "intelligence_reviewer"
          })}`
        },
        payload: {
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      });
      const metricsResponse = await app.inject({
        method: "GET",
        url: "/api/metrics",
        headers: {
          authorization: `Bearer ${makeToken()}`
        }
      });
      const metrics = MetricsSnapshotSchema.parse(metricsResponse.json());

      expect(response.statusCode).toBe(403);
      expect(metrics.counters.auth_subject_mismatch_total).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("allows OpenAI-compatible chat completions when bearer subject matches", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          authorization: `Bearer ${makeToken()}`
        },
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          messages: [
            {
              role: "user",
              content:
                "Summarize drone activity in the western corridor and recommended next step."
            }
          ]
        }
      });
      const body = response.json() as {
        object: string;
        choices: Array<{ message: { role: string; content: string } }>;
      };

      expect(response.statusCode).toBe(200);
      expect(body.object).toBe("chat.completion");
      expect(body.choices[0]?.message.role).toBe("assistant");
      expect(typeof body.choices[0]?.message.content).toBe("string");
    } finally {
      await app.close();
    }
  });

  it("rejects OpenAI-compatible chat completions on subject mismatch", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          authorization: `Bearer ${makeToken({
            preferred_username: "intelligence_reviewer"
          })}`
        },
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          messages: [
            {
              role: "user",
              content: "Summarize drone activity in the western corridor."
            }
          ]
        }
      });
      const metricsResponse = await app.inject({
        method: "GET",
        url: "/api/metrics",
        headers: {
          authorization: `Bearer ${makeToken()}`
        }
      });
      const metrics = MetricsSnapshotSchema.parse(metricsResponse.json());

      expect(response.statusCode).toBe(403);
      expect(metrics.counters.auth_subject_mismatch_total).toBe(1);
    } finally {
      await app.close();
    }
  });
  // The console offers a model action (suspend, decommission, purge, ...) only
  // when its route is in this list, built from the same role gates the routes
  // enforce. Without a valid token there is no list (fail closed).
  it("lists the state-changing actions the signed-in role may take", async () => {
    installJwksFetch();
    const app = createApp({ config: buildConfig() });
    const capabilities = async (roles?: string[]) => {
      const response = await app.inject({
        method: "GET",
        url: "/api/admin/capabilities",
        ...(roles ? { headers: { authorization: `Bearer ${makeToken({ realm_access: { roles } })}` } } : {})
      });
      return { status: response.statusCode, operations: response.statusCode === 200 ? (response.json() as { operations: string[] }).operations : [] };
    };

    try {
      expect((await capabilities()).status).toBe(401);

      const admin = await capabilities(["PLATFORM_ADMIN"]);
      expect(admin.status).toBe(200);
      expect(admin.operations).toEqual(
        expect.arrayContaining([
          "PATCH /api/admin/models/:modelId/suspension",
          "POST /api/admin/models/:modelId/decommission",
          "POST /api/admin/models/:modelId/decommission/decision",
          "DELETE /api/admin/models/:modelId"
        ])
      );

      const endUser = await capabilities(["END_USER"]);
      expect(endUser.status).toBe(200);
      expect(endUser.operations).not.toContain("PATCH /api/admin/models/:modelId/suspension");
      expect(endUser.operations).not.toContain("DELETE /api/admin/models/:modelId");
    } finally {
      await app.close();
    }
  });
});
