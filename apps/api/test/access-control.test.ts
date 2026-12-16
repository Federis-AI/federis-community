import { describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import type { AuthPrincipal } from "../src/domain/ports.js";
import {
  AccountDeprovisionedError,
  directoryMembershipOf,
  getConsoleAuthorization,
  resolveEffectivePrincipal,
  resolveEffectivePrincipalWithDirectoryUser,
  resolveProvisionedFederisUser
} from "../src/routes/access-control.js";

const demoAdministrator = {
  id: "admin-fc28dc13",
  displayName: "Meera Narayanan",
  role: "PLATFORM_ADMIN" as const,
  region: "IN" as const,
  assignedRegions: ["IN"] as const,
  department: "AI Platform Office",
  clearance: "SECRET" as const,
  allowedModels: ["federis-azure-foundry-kimi"]
};

const microsoftPrincipal: AuthPrincipal = {
  subject: "azure-subject",
  userId: "platform_admin_demo",
  roles: ["PLATFORM_ADMIN"],
  claims: {
    preferred_username: "platform_admin_demo",
    email: "admin@example.com"
  }
};

const requestFor = (profile: "production" | "local-demo"): FastifyRequest => ({
  authPrincipal: microsoftPrincipal,
  server: {
    config: {
      FEDERIS_DEPLOYMENT_PROFILE: profile,
      FEDERIS_AUTH_MODE: profile === "local-demo" ? "disabled" : "keycloak",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: profile === "local-demo"
    },
    platform: {
      queryService: {
        listUsers: () => [demoAdministrator],
        getUser: (id: string) => id === demoAdministrator.id ? demoAdministrator : undefined
      }
    }
  }
} as unknown as FastifyRequest);

describe("provisioned Federis AI users", () => {
  // Deploy (and everything DevOps-facing) moved from the Model Risk
  // Register page to the Model Catalog page's own "DevOps Deployment &
  // Model Pull" tab — this is authSession.allowedTabs' real, server-side
  // source (see roleAllowedTabs in access-control.ts), which the admin
  // console's canAccessTab checks BEFORE its own local fallback copy. A
  // stale entry here is what let a DevOps session reach
  // /model-risk-register directly by URL even after the frontend's own
  // copy of this list was edited.
  it("does not authorize model-risk-register for DevOps, but does still allow model-catalog", () => {
    const devopsAuthorization = getConsoleAuthorization({
      subject: "devops-operator",
      userId: "devops-operator",
      roles: ["DEVOPS"]
    });
    expect(devopsAuthorization.allowedTabs).not.toContain("model-risk-register");
    expect(devopsAuthorization.allowedTabs).toContain("model-catalog");
  });

  // The realm's intelligence_reviewer is the model validator: validation on
  // MRMF Governance plus audit trail review.
  it("signs an intelligence reviewer in as the model validator with validation and audit tabs", () => {
    for (const roles of [["intelligence_reviewer"], ["MODEL_VALIDATOR"]]) {
      const authorization = getConsoleAuthorization({ subject: "validator", userId: "validator", roles });
      expect(authorization.role, roles[0]).toBe("model-validator");
      for (const tab of ["mrmf-governance", "audit-ledger", "forensics", "audit-integrity"]) {
        expect(authorization.allowedTabs, tab).toContain(tab);
      }
      expect(authorization.allowedTabs).not.toContain("policies");
    }
  });

  it("authorizes AI Studio for platform operators and model developers", () => {
    expect(getConsoleAuthorization(microsoftPrincipal).allowedTabs)
      .toContain("ai-studio");
    expect(getConsoleAuthorization({
      subject: "developer",
      userId: "developer",
      roles: ["MODEL_DEVELOPER"]
    }).allowedTabs).toContain("ai-studio");
  });

  it("does not map a secured SSO identity to a demo profile by role", () => {
    expect(resolveProvisionedFederisUser(requestFor("production"))).toBeUndefined();
  });

  it("retains role-based mapping only for an explicitly enabled local demo", () => {
    expect(resolveProvisionedFederisUser(requestFor("local-demo"))?.id)
      .toBe(demoAdministrator.id);
  });

  it("resolves the caller's own id even when an unrelated user shares their first name and sorts earlier in the list", () => {
    // Reproduces a live incident: a real user's chat requests were silently
    // evaluated under a stale, unrelated account (different tenant, different
    // workspace grants) because that account's displayName equaled the
    // caller's given_name claim and it happened to sort before the caller's
    // own record. An id match must win regardless of array order or any
    // displayName collision.
    const staleUnrelatedAccount = {
      id: "93054aa9-5c19-4b82-a715-3664c3ef7629",
      displayName: "Anish",
      role: "ANALYST_L2" as const,
      region: "IN" as const,
      assignedRegions: ["IN"] as const,
      department: "Enterprise AI Users",
      clearance: "PUBLIC" as const,
      allowedModels: ["federis-azure-foundry-kimi"]
    };
    const theActualCaller = {
      id: "a904ac7b-58c0-4f0e-a8c4-7ad7746ce31d",
      displayName: "Alex Mercer",
      role: "POLICY_ADMIN" as const,
      region: "IN" as const,
      assignedRegions: ["IN"] as const,
      department: "Enterprise AI Users",
      clearance: "PUBLIC" as const,
      allowedModels: ["federis-azure-foundry-kimi"]
    };
    const callerPrincipal: AuthPrincipal = {
      subject: theActualCaller.id,
      userId: theActualCaller.id,
      roles: ["POLICY_ADMIN"],
      claims: {
        name: "Alex Mercer",
        given_name: "Alex",
        email: "alex.mercer@example.com"
      }
    };
    const request = {
      authPrincipal: callerPrincipal,
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_AUTH_MODE: "keycloak",
          FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false
        },
        platform: {
          queryService: {
            // Deliberately ordered so the stale displayName-colliding account
            // comes first — this is what actually broke resolution live.
            listUsers: () => [staleUnrelatedAccount, theActualCaller],
            getUser: (id: string) =>
              [staleUnrelatedAccount, theActualCaller].find((user) => user.id === id)
          }
        }
      }
    } as unknown as FastifyRequest;

    expect(resolveProvisionedFederisUser(request)?.id).toBe(theActualCaller.id);
  });

  it("uses the persisted Microsoft email account and syncs the Federis role from live Keycloak roles on every login", async () => {
    const directoryRow = {
      user_id: "directory-operator",
      display_name: "Jordan Patel",
      role: "ANALYST_L2",
      tenant_id: "tenant-bankhq",
      region: "IN",
      assigned_regions: ["IN"],
      department: "Enterprise AI Users",
      clearance: "PUBLIC",
      allowed_models: ["federis-secure-mini"],
      identity_email: "admin@example.com",
      provisioning_source: "ADMIN",
      status: "ACTIVE",
      updated_at: new Date().toISOString()
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select configuration")) return { rows: [] };
        if (sql.includes("select status, tenant_name from federis_tenants")) return { rows: [{ status: "ACTIVE" }] };
        if (sql.includes("select * from federis_employee_ai_users")) return { rows: [directoryRow] };
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      authPrincipal: {
        subject: "microsoft-subject",
        userId: "admin@example.com",
        roles: ["PLATFORM_ADMIN", "analyst"],
        tenantId: "tenant-bankhq",
        claims: { email: "admin@example.com" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const effective = await resolveEffectivePrincipal(request, request.authPrincipal!);
    const authorization = getConsoleAuthorization(effective);

    // The directory row was ANALYST_L2, but the live token carries
    // PLATFORM_ADMIN — Keycloak roles are re-synced into the Federis
    // directory role on every login, so this login elevates immediately
    // rather than waiting for an admin-console change.
    expect(effective.userId).toBe("directory-operator");
    expect(effective.roles).toEqual(["PLATFORM_ADMIN"]);
    expect(authorization.role).toBe("platform-admin");
    expect(authorization.allowedTabs).toContain("access-iam");
  });

  it("leaves the persisted Federis role untouched when the token carries no recognized role alias", async () => {
    const directoryRow = {
      user_id: "directory-priya",
      display_name: "Priya Rao",
      role: "POLICY_ADMIN",
      tenant_id: "tenant-bankhq",
      region: "IN",
      assigned_regions: ["IN"],
      department: "CISO Office",
      clearance: "SECRET",
      allowed_models: ["federis-secure-mini"],
      identity_email: "priya@federis.in",
      provisioning_source: "ADMIN",
      status: "ACTIVE",
      updated_at: new Date().toISOString()
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select configuration")) return { rows: [] };
        if (sql.includes("select status, tenant_name from federis_tenants")) return { rows: [{ status: "ACTIVE" }] };
        if (sql.includes("select * from federis_employee_ai_users")) return { rows: [directoryRow] };
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      authPrincipal: {
        subject: "microsoft-priya-subject",
        userId: "priya@federis.in",
        // No recognized Federis role alias here — an account managed purely
        // via the admin console, with no elevated Keycloak role assigned
        // at all, must not be reset.
        roles: [],
        tenantId: "tenant-bankhq",
        claims: { email: "priya@federis.in" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const effective = await resolveEffectivePrincipal(request, request.authPrincipal!);
    expect(effective.roles).toEqual(["PLATFORM_ADMIN"]);
  });

  it("accepts non-UUID Federis tenant identifiers during Microsoft domain lookup", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select configuration")) {
          expect(sql).not.toContain("$1::uuid");
          return { rows: [] };
        }
        if (sql.includes("select status, tenant_name from federis_tenants")) return { rows: [{ status: "ACTIVE" }] };
        if (sql.includes("select * from federis_employee_ai_users")) {
          return {
            rows: [{
              user_id: "directory-non-uuid-tenant",
              display_name: "Tenant User",
              role: "ANALYST_L2",
              tenant_id: "tenant_bankhq_demo",
              region: "IN",
              assigned_regions: ["IN"],
              department: "Enterprise AI Users",
              clearance: "PUBLIC",
              allowed_models: ["federis-secure-mini"],
              identity_email: "user@bank.example",
              provisioning_source: "JIT_FEDERATED",
              status: "ACTIVE",
              updated_at: new Date().toISOString()
            }]
          };
        }
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      authPrincipal: {
        subject: "microsoft-non-uuid-tenant-subject",
        userId: "user@bank.example",
        roles: ["ANALYST_L2"],
        tenantId: "tenant_bankhq_demo",
        claims: { email: "user@bank.example" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const effective = await resolveEffectivePrincipal(request, request.authPrincipal!);
    expect(effective.tenantId).toBe("tenant_bankhq_demo");
    expect(effective.userId).toBe("directory-non-uuid-tenant");
  });

  // Regression test for a tenant-isolation bypass: every downstream
  // authorization check (document sources, ingestion queue, departments)
  // reads request.user.tenantId, which is derived from
  // resolveEffectivePrincipal's returned tenantId. That must come from the
  // directory's authoritative tenant assignment, not the raw JWT claim —
  // otherwise a stale or shared tenant_id claim on the bearer token buckets
  // an already-provisioned user under the wrong tenant even though their
  // directory record (and everything provisioned off it) says otherwise.
  it("authorizes off the directory's assigned tenant, not a mismatched JWT tenant_id claim", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select status, tenant_name from federis_tenants")) {
          return { rows: [{ status: "ACTIVE", tenant_name: "Bank HQ" }] };
        }
        if (sql.includes("select * from federis_employee_ai_users")) {
          return {
            rows: [{
              user_id: "directory-mismatched-tenant",
              display_name: "Tenant User",
              role: "ANALYST_L2",
              tenant_id: "tenant-bankhq",
              region: "IN",
              assigned_regions: ["IN"],
              department: "Enterprise AI Users",
              clearance: "PUBLIC",
              allowed_models: ["federis-secure-mini"],
              identity_email: "user@bank.example",
              provisioning_source: "JIT_FEDERATED",
              status: "ACTIVE",
              updated_at: new Date().toISOString()
            }]
          };
        }
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      // The bearer token's own tenant_id claim points at a different
      // tenant than the one the directory has this user assigned to.
      authPrincipal: {
        subject: "microsoft-mismatched-tenant-subject",
        userId: "user@bank.example",
        roles: ["ANALYST_L2"],
        tenantId: "tenant-someone-elses",
        claims: { email: "user@bank.example" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const effective = await resolveEffectivePrincipal(request, request.authPrincipal!);
    expect(effective.tenantId).toBe("tenant-bankhq");
    expect(effective.tenantId).not.toBe("tenant-someone-elses");
  });

  it("re-syncs an email-matched user down to whatever role their live Keycloak token carries", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select configuration")) return { rows: [] };
        if (sql.includes("select status, tenant_name from federis_tenants")) return { rows: [{ status: "ACTIVE" }] };
        if (sql.includes("select * from federis_employee_ai_users")) return {
          rows: [{
            user_id: "directory-alex",
            display_name: "Alex Mercer",
            role: "POLICY_ADMIN",
            tenant_id: "tenant-bankhq",
            region: "IN",
            assigned_regions: ["IN"],
            department: "CISO Office",
            clearance: "SECRET",
            allowed_models: ["federis-secure-mini"],
            identity_email: "alex.mercer@example.com",
            provisioning_source: "ADMIN",
            status: "ACTIVE",
            updated_at: new Date().toISOString()
          }]
        };
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      authPrincipal: {
        subject: "microsoft-alex-subject",
        userId: "alex.mercer@example.com",
        roles: ["DEVOPS"],
        tenantId: "tenant-bankhq",
        claims: { email: "alex.mercer@example.com" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const effective = await resolveEffectivePrincipal(request, request.authPrincipal!);
    const authorization = getConsoleAuthorization(effective);

    // The directory row was POLICY_ADMIN, but the live token only carries
    // DEVOPS — the Federis role tracks the live token on every login, both
    // up and down, so this login is downgraded to devops rather than
    // keeping a stale, higher-privileged directory value.
    expect(effective.userId).toBe("directory-alex");
    expect(effective.roles).toEqual(["DEVOPS"]);
    expect(authorization.role).toBe("devops");
    expect(authorization.allowedTabs).not.toContain("access-iam");
  });

  it.each(["SUSPENDED", "DEPROVISIONED"])(
    "rejects a returning user whose directory row is %s (blocked/deleted via the admin console)",
    async (status) => {
      const directoryRow = {
        user_id: "directory-blocked",
        display_name: "Blocked User",
        role: "ANALYST_L2",
        tenant_id: "tenant-bankhq",
        region: "IN",
        assigned_regions: ["IN"],
        department: "Enterprise AI Users",
        clearance: "PUBLIC",
        allowed_models: ["federis-secure-mini"],
        identity_email: "blocked@federis.in",
        provisioning_source: "ADMIN",
        status,
        updated_at: new Date().toISOString()
      };
      const pool = {
        query: async (sql: string) => {
          if (sql.includes("select configuration")) return { rows: [] };
          if (sql.includes("select status, tenant_name from federis_tenants")) return { rows: [{ status: "ACTIVE" }] };
          if (sql.includes("select * from federis_employee_ai_users")) return { rows: [directoryRow] };
          return { rows: [], rowCount: 1 };
        },
        connect: async () => ({
          query: async (sql: string) => pool.query(sql),
          release: () => {}
        })
      };
      const request = {
        authPrincipal: {
          subject: "microsoft-blocked-subject",
          userId: "blocked@federis.in",
          roles: ["PLATFORM_ADMIN"],
          tenantId: "tenant-bankhq",
          claims: { email: "blocked@federis.in" }
        },
        server: {
          config: {
            FEDERIS_DEPLOYMENT_PROFILE: "production",
            FEDERIS_BOOTSTRAP_DATA_MODE: "external",
            FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
          },
          pg: { pool }
        }
      } as unknown as FastifyRequest;

      // Even a live PLATFORM_ADMIN token must not resurrect a blocked
      // account — status is checked before any role sync happens.
      await expect(
        resolveEffectivePrincipal(request, request.authPrincipal!)
      ).rejects.toBeInstanceOf(AccountDeprovisionedError);
    }
  );

  it("returns the directory user with legacy and junction-table grants merged", async () => {
    const directoryRow = {
      user_id: "directory-member",
      display_name: "Member User",
      role: "ANALYST_L2",
      tenant_id: "tenant-bankhq",
      workspace_ids: ["ws-legacy"],
      allowed_data_domains: [],
      region: "IN",
      assigned_regions: ["IN"],
      department: "Treasury",
      clearance: "PUBLIC",
      allowed_models: ["federis-secure-mini"],
      identity_email: "member@bank.example",
      provisioning_source: "ADMIN",
      status: "ACTIVE",
      updated_at: new Date().toISOString()
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("select status, tenant_name from federis_tenants")) {
          return { rows: [{ status: "ACTIVE", tenant_name: "Bank HQ" }] };
        }
        if (sql.includes("select * from federis_employee_ai_users")) return { rows: [directoryRow] };
        if (sql.includes("FROM federis_user_workspaces")) {
          return { rows: [{ workspace_id: "ws-treasury" }, { workspace_id: "ws-legacy" }] };
        }
        if (sql.includes("FROM federis_user_data_domains")) return { rows: [{ domain_id: "dd-payments" }] };
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string) => pool.query(sql),
        release: () => {}
      })
    };
    const request = {
      authPrincipal: {
        subject: "member-subject",
        userId: "member@bank.example",
        roles: ["ANALYST_L2"],
        tenantId: "tenant-bankhq",
        claims: { email: "member@bank.example" }
      },
      server: {
        config: {
          FEDERIS_DEPLOYMENT_PROFILE: "production",
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-secure-mini"
        },
        pg: { pool }
      }
    } as unknown as FastifyRequest;

    const { principal, directoryUser } = await resolveEffectivePrincipalWithDirectoryUser(
      request,
      request.authPrincipal!
    );
    expect(principal.userId).toBe("directory-member");
    expect(directoryMembershipOf(directoryUser)).toEqual({
      department: "Treasury",
      workspaceIds: ["ws-legacy", "ws-treasury"],
      allowedDataDomains: ["dd-payments"]
    });
  });

  it("describes no membership when there is no directory user", () => {
    expect(directoryMembershipOf(undefined)).toEqual({
      department: "",
      workspaceIds: [],
      allowedDataDomains: []
    });
  });
});
