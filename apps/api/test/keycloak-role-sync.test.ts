import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiConfig } from "../src/infrastructure/config.js";
import {
  directoryRoleForPlatformRole,
  identityProviderRoleForPlatformRole,
  platformRoleForDirectoryRole
} from "../src/infrastructure/employee-directory.js";
import { KeycloakAdminClient } from "../src/infrastructure/keycloak-admin.js";
import { FEDERIS_ROLE_NAMES, holdsRequiredRole } from "../src/routes/access-control.js";

// A Platform Admin's role change is applied to Keycloak (Federis re-reads the
// role there at every sign-in). BDD: bdd-specs/mrmf/role-sync.feature.

const testConfig = {
  FEDERIS_KEYCLOAK_JWKS_URL: "http://keycloak.test/realms/federis/protocol/openid-connect/certs",
  FEDERIS_KEYCLOAK_ADMIN_URL: "http://keycloak.test",
  FEDERIS_KEYCLOAK_REALM: "federis",
  FEDERIS_KEYCLOAK_ADMIN_USERNAME: "admin",
  FEDERIS_KEYCLOAK_ADMIN_PASSWORD: "test-admin-password"
} as unknown as ApiConfig;

type Call = { method: string; path: string; body: unknown };

/** A Keycloak admin API that knows realm roles and one user's role mappings. */
const fakeKeycloak = (realmRoles: string[], userRoles: string[]) => {
  const calls: Call[] = [];
  const role = (name: string) => ({ id: `id-${name}`, name });
  const handler = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const json = new Headers(init.headers).get("content-type") === "application/json";
    const body = init.body && json ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    if (url.pathname.endsWith("/openid-connect/token")) {
      return new Response(JSON.stringify({ access_token: "t", expires_in: 300 }), { status: 200 });
    }
    if (url.pathname.endsWith("/role-mappings/realm")) {
      if (method === "GET") return new Response(JSON.stringify(userRoles.map(role)), { status: 200 });
      const names = (body as Array<{ name: string }>).map((entry) => entry.name);
      if (method === "DELETE") names.forEach((name) => userRoles.splice(userRoles.indexOf(name), 1));
      if (method === "POST") userRoles.push(...names);
      return new Response(null, { status: 204 });
    }
    const roleMatch = url.pathname.match(/\/roles\/([^/]+)$/);
    if (roleMatch && method === "GET") {
      const name = decodeURIComponent(roleMatch[1]!);
      return realmRoles.includes(name) ? new Response(JSON.stringify(role(name)), { status: 200 }) : new Response("", { status: 404 });
    }
    if (url.pathname.endsWith("/roles") && method === "GET") {
      return new Response(JSON.stringify(realmRoles.map(role)), { status: 200 });
    }
    if (url.pathname.endsWith("/roles") && method === "POST") {
      realmRoles.push((body as { name: string }).name);
      return new Response(null, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  });
  return { handler, calls, userRoles, realmRoles };
};

describe("Keycloak role sync", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("makes the chosen role the user's only Federis realm role, creating the realm role when missing", async () => {
    const keycloak = fakeKeycloak(["PLATFORM_ADMIN", "default-roles-federis"], ["PLATFORM_ADMIN", "default-roles-federis", "offline_access"]);
    vi.stubGlobal("fetch", keycloak.handler);
    const client = new KeycloakAdminClient(testConfig);

    const previous = await client.setFederisRealmRole("user-1", "RMCB_ADMIN", FEDERIS_ROLE_NAMES);

    expect(previous.map((role) => role.name)).toEqual(["PLATFORM_ADMIN"]);
    expect(keycloak.realmRoles).toContain("RMCB_ADMIN");
    expect(keycloak.userRoles.sort()).toEqual(["RMCB_ADMIN", "default-roles-federis", "offline_access"].sort());
    expect(keycloak.calls.some((call) => call.method === "DELETE" && (call.body as Array<{ name: string }>)[0]?.name === "PLATFORM_ADMIN")).toBe(true);
  });

  it("follows the realm's naming: reuses a lower-case role and creates a missing one in lower case", async () => {
    const keycloak = fakeKeycloak(["platform_admin", "policy_admin", "devops", "default-roles-federis"], ["platform_admin", "policy_admin", "default-roles-federis"]);
    vi.stubGlobal("fetch", keycloak.handler);
    const client = new KeycloakAdminClient(testConfig);

    await client.setFederisRealmRole("user-1", "RMCB_ADMIN", FEDERIS_ROLE_NAMES);
    expect(keycloak.realmRoles).toContain("rmcb_admin");
    expect(keycloak.userRoles.sort()).toEqual(["default-roles-federis", "rmcb_admin"]);

    await client.setFederisRealmRole("user-1", "DEVOPS", FEDERIS_ROLE_NAMES);
    expect(keycloak.userRoles.sort()).toEqual(["default-roles-federis", "devops"]);
    expect(keycloak.realmRoles.filter((name) => name.toUpperCase() === "DEVOPS")).toEqual(["devops"]);
  });

  it("puts the previous roles back when asked (a failed directory write is undone)", async () => {
    const keycloak = fakeKeycloak(["PLATFORM_ADMIN", "RMCB_ADMIN"], ["PLATFORM_ADMIN", "offline_access"]);
    vi.stubGlobal("fetch", keycloak.handler);
    const client = new KeycloakAdminClient(testConfig);
    const previous = await client.setFederisRealmRole("user-1", "RMCB_ADMIN", FEDERIS_ROLE_NAMES);
    await client.restoreFederisRealmRoles("user-1", previous, FEDERIS_ROLE_NAMES);
    expect(keycloak.userRoles.sort()).toEqual(["PLATFORM_ADMIN", "offline_access"].sort());
  });

  it("changes nothing when the user already holds exactly that role", async () => {
    const keycloak = fakeKeycloak(["RMCB_ADMIN"], ["RMCB_ADMIN"]);
    vi.stubGlobal("fetch", keycloak.handler);
    await new KeycloakAdminClient(testConfig).setFederisRealmRole("user-1", "RMCB_ADMIN", FEDERIS_ROLE_NAMES);
    expect(keycloak.calls.filter((call) => call.method === "POST" || call.method === "DELETE").map((call) => call.path)).toEqual([
      "/realms/master/protocol/openid-connect/token"
    ]);
  });

  it("fails loudly when Keycloak refuses, so the directory is not written", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input).endsWith("/openid-connect/token")
          ? new Response(JSON.stringify({ access_token: "t", expires_in: 300 }), { status: 200 })
          : new Response("forbidden", { status: 403 })
      )
    );
    await expect(new KeycloakAdminClient(testConfig).setFederisRealmRole("user-1", "RMCB_ADMIN", FEDERIS_ROLE_NAMES)).rejects.toThrow(/403/);
  });
});

describe("RMCB admin in the directory", () => {
  beforeEach(() => undefined);
  it("maps both ways, and its former name RMCB_MEMBER still lands on RMCB admin", () => {
    expect(directoryRoleForPlatformRole("RMCB_ADMIN")).toBe("RMCB_ADMIN");
    expect(directoryRoleForPlatformRole("RMCB_MEMBER")).toBe("RMCB_ADMIN");
    expect(platformRoleForDirectoryRole("RMCB_ADMIN")).toBe("RMCB_ADMIN");
    expect(platformRoleForDirectoryRole("RMCB_MEMBER")).toBe("RMCB_ADMIN");
    expect(FEDERIS_ROLE_NAMES.has("RMCB_ADMIN")).toBe(true);
  });
});

// The realm's intelligence_reviewer is the model validator (RBI MRMF §§29-33),
// who also reviews the audit trail.
describe("model validator in the directory and the realm", () => {
  it("maps intelligence reviewer to the model validator both ways and syncs the realm's intelligence_reviewer", () => {
    expect(platformRoleForDirectoryRole("INTELLIGENCE_REVIEWER")).toBe("MODEL_VALIDATOR");
    for (const role of ["MODEL_VALIDATOR", "INDEPENDENT_VALIDATOR", "RISK_VALIDATOR", "INTELLIGENCE_REVIEWER"]) {
      expect(directoryRoleForPlatformRole(role), role).toBe("INTELLIGENCE_REVIEWER");
    }
    expect(identityProviderRoleForPlatformRole("MODEL_VALIDATOR")).toBe("INTELLIGENCE_REVIEWER");
    expect(identityProviderRoleForPlatformRole("RMCB_ADMIN")).toBe("RMCB_ADMIN");
  });

  it("gives the validator validation and audit review, not compliance or admin decisions", () => {
    expect(holdsRequiredRole(["MODEL_VALIDATOR"], ["MODEL_VALIDATOR"])).toBe(true);
    expect(holdsRequiredRole(["MODEL_VALIDATOR"], ["AUDITOR"])).toBe(true);
    expect(holdsRequiredRole(["intelligence_reviewer"], ["MODEL_VALIDATOR"])).toBe(true);
    expect(holdsRequiredRole(["MODEL_VALIDATOR"], ["COMPLIANCE"])).toBe(false);
    expect(holdsRequiredRole(["MODEL_VALIDATOR"], ["PLATFORM_ADMIN"])).toBe(false);
  });

  it("syncs the validator to the realm's existing intelligence_reviewer role, creating nothing", async () => {
    const keycloak = fakeKeycloak(["platform_admin", "auditor", "intelligence_reviewer"], ["auditor"]);
    vi.stubGlobal("fetch", keycloak.handler);
    await new KeycloakAdminClient(testConfig).setFederisRealmRole(
      "user-1",
      identityProviderRoleForPlatformRole(platformRoleForDirectoryRole("INTELLIGENCE_REVIEWER")),
      FEDERIS_ROLE_NAMES
    );
    expect(keycloak.userRoles).toEqual(["intelligence_reviewer"]);
    expect(keycloak.calls.some((call) => call.method === "POST" && call.path.endsWith("/roles"))).toBe(false);
    vi.unstubAllGlobals();
  });
});
