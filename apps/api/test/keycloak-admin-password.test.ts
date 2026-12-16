import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PASSWORD_POLICY } from "@federis/contracts";
import { generateSecurePassword, KeycloakAdminClient, WeakPasswordError } from "../src/infrastructure/keycloak-admin.js";
import type { ApiConfig } from "../src/infrastructure/config.js";

// KeycloakAdminClient only reads these specific fields off ApiConfig (see
// its constructor) — a minimal stand-in avoids pulling in the full config
// loader just to exercise the Keycloak-specific methods under test here.
const testConfig = {
  FEDERIS_KEYCLOAK_JWKS_URL: "http://keycloak.test/realms/federis/protocol/openid-connect/certs",
  FEDERIS_KEYCLOAK_ADMIN_URL: "http://keycloak.test",
  FEDERIS_KEYCLOAK_REALM: "federis",
  FEDERIS_KEYCLOAK_ADMIN_USERNAME: "admin",
  FEDERIS_KEYCLOAK_ADMIN_PASSWORD: "test-admin-password"
} as unknown as ApiConfig;

describe("generateSecurePassword", () => {
  it("always produces a password that satisfies PASSWORD_POLICY", () => {
    for (let i = 0; i < 50; i += 1) {
      const password = generateSecurePassword();
      expect(password.length).toBeGreaterThanOrEqual(PASSWORD_POLICY.minLength);
      expect(password).toMatch(/[A-Z]/u);
      expect(password).toMatch(/[a-z]/u);
      expect(password).toMatch(/[0-9]/u);
      expect(password).toMatch(/[^A-Za-z0-9]/u);
    }
  });

  it("honors a custom length", () => {
    expect(generateSecurePassword(24)).toHaveLength(24);
  });

  it("is not deterministic across calls", () => {
    const passwords = new Set(Array.from({ length: 20 }, () => generateSecurePassword()));
    expect(passwords.size).toBe(20);
  });
});

describe("KeycloakAdminClient — createUser / resetPassword", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const mockTokenResponse = () =>
    new Response(JSON.stringify({ access_token: "test-token", expires_in: 300 }), { status: 200 });

  it("createUser rejects a weak explicit password WITHOUT calling Keycloak at all", async () => {
    const client = new KeycloakAdminClient(testConfig);
    await expect(
      client.createUser({ username: "analyst1", email: "analyst1@bank.example", password: "weak" })
    ).rejects.toThrow(WeakPasswordError);
    // Not even the token request should have fired — validation happens
    // before any network call.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("createUser sends a temporary:true credential and returns the Keycloak-assigned user id from the Location header", async () => {
    fetchMock
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: { Location: "http://keycloak.test/admin/realms/federis/users/kc-user-123" }
        })
      );

    const client = new KeycloakAdminClient(testConfig);
    const result = await client.createUser({
      username: "analyst1",
      email: "analyst1@bank.example",
      password: "Tr0ub4dor&Zebra!"
    });

    expect(result.keycloakUserId).toBe("kc-user-123");
    expect(result.temporaryPassword).toBe("Tr0ub4dor&Zebra!");

    const createCall = fetchMock.mock.calls[1]!;
    expect(createCall[0]).toBe("http://keycloak.test/admin/realms/federis/users");
    const body = JSON.parse(createCall[1].body as string);
    expect(body.credentials).toEqual([{ type: "password", value: "Tr0ub4dor&Zebra!", temporary: true }]);
  });

  it("createUser generates a secure password server-side when none is given, and never logs/returns anything else in its place", async () => {
    fetchMock
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: { Location: "http://keycloak.test/admin/realms/federis/users/kc-user-456" }
        })
      );

    const client = new KeycloakAdminClient(testConfig);
    const result = await client.createUser({ username: "analyst2", email: "analyst2@bank.example" });

    expect(result.temporaryPassword.length).toBeGreaterThanOrEqual(PASSWORD_POLICY.minLength);
    const createCall = fetchMock.mock.calls[1]!;
    const body = JSON.parse(createCall[1].body as string);
    expect(body.credentials[0].value).toBe(result.temporaryPassword);
    expect(body.credentials[0].temporary).toBe(true);
  });

  it("resetPassword defaults temporary to true even when the caller doesn't say so", async () => {
    fetchMock.mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = new KeycloakAdminClient(testConfig);
    await client.resetPassword("kc-user-123", { password: "Tr0ub4dor&Zebra!" });

    const resetCall = fetchMock.mock.calls[1]!;
    expect(resetCall[0]).toBe("http://keycloak.test/admin/realms/federis/users/kc-user-123/reset-password");
    expect(resetCall[1].method).toBe("PUT");
    const body = JSON.parse(resetCall[1].body as string);
    expect(body).toEqual({ type: "password", value: "Tr0ub4dor&Zebra!", temporary: true });
  });

  it("resetPassword rejects a password equal to the account's own username, without calling Keycloak", async () => {
    const client = new KeycloakAdminClient(testConfig);
    await expect(
      client.resetPassword("kc-user-123", { password: "analyst1", username: "analyst1" })
    ).rejects.toThrow(WeakPasswordError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
