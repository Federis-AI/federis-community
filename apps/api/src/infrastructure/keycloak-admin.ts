import { randomInt } from "node:crypto";
import { validatePasswordStrength, describePasswordViolations } from "@federis/contracts";
import type { ApiConfig } from "./config.js";

export class WeakPasswordError extends Error {
  constructor(public readonly violations: string[]) {
    super(`Password does not meet the platform's security policy: ${violations.join(" ")}`);
    this.name = "WeakPasswordError";
  }
}

// Cryptographically random (node:crypto.randomInt), not Math.random() — used
// wherever the platform itself needs to hand a caller a temporary password
// (createUser/resetPassword below when no explicit password is given).
// Always satisfies PASSWORD_POLICY by construction: one guaranteed
// character from each required class, the rest random, then shuffled so
// the guaranteed characters aren't always in the same leading positions.
export const generateSecurePassword = (length = 20): string => {
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const special = "!@#$%^&*-_=+?";
  const all = lower + upper + digits + special;

  const pick = (charset: string): string => charset[randomInt(charset.length)]!;

  const chars = [pick(lower), pick(upper), pick(digits), pick(special)];
  for (let i = chars.length; i < length; i += 1) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
};

interface KeycloakToken {
  access_token: string;
  expires_in: number;
  fetchedAt: number;
}

export interface KeycloakSession {
  id: string;
  username: string;
  userId: string;
  ipAddress: string;
  start: number;
  lastAccess: number;
  clients: Record<string, string>;
}

export interface KeycloakIdentityProvider {
  alias: string;
  displayName: string;
  providerId: string;
  enabled: boolean;
  config: Record<string, string>;
  firstBrokerLoginFlowAlias?: string;
}

/** A role name as Federis reads it from a token (see normalizeRole in access-control.ts). */
const federisRoleKey = (name: string): string => name.trim().replaceAll("-", "_").toUpperCase();

export interface KeycloakRole {
  id: string;
  name: string;
  description?: string;
  composite?: boolean;
  clientRole?: boolean;
  containerId?: string;
}

export interface KeycloakEvent {
  time: number;
  type: string;
  realmId: string;
  clientId?: string;
  userId?: string;
  ipAddress?: string;
  error?: string;
  details?: Record<string, string>;
}

export interface KeycloakUserSummary {
  id: string;
  username?: string;
  email?: string;
  enabled?: boolean;
  emailVerified?: boolean;
  requiredActions?: string[];
}

export class KeycloakAdminClient {
  private baseUrl: string;
  private realm: string;
  private username: string;
  private password: string;
  private token: KeycloakToken | null = null;

  constructor(config: ApiConfig) {
    const jwksUrl = config.FEDERIS_KEYCLOAK_JWKS_URL;
    const urlMatch = jwksUrl.match(/^(https?:\/\/[^/]+)/);
    this.baseUrl = config.FEDERIS_KEYCLOAK_ADMIN_URL ?? urlMatch?.[1] ?? "http://localhost:8080";
    this.realm = config.FEDERIS_KEYCLOAK_REALM;
    this.username = config.FEDERIS_KEYCLOAK_ADMIN_USERNAME;
    this.password = config.FEDERIS_KEYCLOAK_ADMIN_PASSWORD ?? "";
  }

  get isConfigured(): boolean {
    return !!this.password;
  }

  private async getAccessToken(): Promise<string> {
    if (this.token && Date.now() - this.token.fetchedAt < (this.token.expires_in - 30) * 1000) {
      return this.token.access_token;
    }

    const response = await fetch(
      `${this.baseUrl}/realms/master/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          client_id: "admin-cli",
          username: this.username,
          password: this.password,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );

    if (!response.ok) {
      throw new Error(`Keycloak admin token request failed: ${response.status}`);
    }

    const data = (await response.json()) as { access_token: string; expires_in: number };
    this.token = {
      access_token: data.access_token,
      expires_in: data.expires_in,
      fetchedAt: Date.now(),
    };

    return this.token.access_token;
  }

  private async adminGet<T>(path: string): Promise<T> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      throw new Error(`Keycloak admin GET ${path} failed: ${response.status}`);
    }

    return response.json() as Promise<T>;
  }

  // Returns the response so callers that need the Location header (Keycloak
  // returns 201 + Location on user creation, no body) or a JSON payload can
  // each handle it appropriately — unlike adminGet, one shape doesn't fit
  // every POST here.
  private async adminPost(path: string, body: unknown): Promise<Response> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Keycloak admin POST ${path} failed: ${response.status}${detail ? ` — ${detail}` : ""}`);
    }
    return response;
  }

  private async adminPut(path: string, body: unknown): Promise<void> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Keycloak admin PUT ${path} failed: ${response.status}${detail ? ` — ${detail}` : ""}`);
    }
  }

  private async adminDelete(path: string, body?: unknown): Promise<void> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      throw new Error(`Keycloak admin DELETE ${path} failed: ${response.status}`);
    }
  }

  /** The user's realm roles. */
  async getRealmRoles(keycloakUserId: string): Promise<KeycloakRole[]> {
    return this.adminGet<KeycloakRole[]>(`/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/role-mappings/realm`);
  }

  /**
   * Makes `roleName` the user's only Federis realm role: removes the other
   * roles in `managedRoles` and grants `roleName`. Role names are compared
   * the way Federis reads them (case-insensitive, "-" as "_"); an existing
   * realm role is reused, and a missing one is created in the realm's own
   * naming style (lower-case when its Federis roles are). Roles outside
   * `managedRoles` (Keycloak's own, other applications') are left as they
   * are. Returns the Federis roles the user held before, so a caller can
   * restore them.
   */
  async setFederisRealmRole(keycloakUserId: string, roleName: string, managedRoles: ReadonlySet<string>): Promise<KeycloakRole[]> {
    const userPath = `/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/role-mappings/realm`;
    const held = await this.getRealmRoles(keycloakUserId);
    const previous = held.filter((role) => managedRoles.has(federisRoleKey(role.name)));
    const target = await this.resolveRealmRole(roleName, managedRoles);
    const toRemove = previous.filter((role) => role.name !== target.name);
    if (toRemove.length > 0) await this.adminDelete(userPath, toRemove);
    if (!held.some((role) => role.name === target.name)) await this.adminPost(userPath, [target]);
    return previous;
  }

  /** Restores a user's Federis realm roles to `roles` (undoing setFederisRealmRole). */
  async restoreFederisRealmRoles(keycloakUserId: string, roles: KeycloakRole[], managedRoles: ReadonlySet<string>): Promise<void> {
    const userPath = `/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/role-mappings/realm`;
    const current = (await this.getRealmRoles(keycloakUserId)).filter((role) => managedRoles.has(federisRoleKey(role.name)));
    const extra = current.filter((role) => !roles.some((kept) => kept.name === role.name));
    if (extra.length > 0) await this.adminDelete(userPath, extra);
    const missing = roles.filter((role) => !current.some((held) => held.name === role.name));
    if (missing.length > 0) await this.adminPost(userPath, missing);
  }

  /** The realm role Federis reads as `roleName`, created when the realm has none. */
  private async resolveRealmRole(roleName: string, managedRoles: ReadonlySet<string>): Promise<KeycloakRole> {
    const realmRoles = await this.adminGet<KeycloakRole[]>(`/admin/realms/${this.realm}/roles?max=1000`);
    const federisRoles = realmRoles.filter((role) => managedRoles.has(federisRoleKey(role.name)));
    const lowerCase = federisRoles.filter((role) => role.name === role.name.toLowerCase()).length > federisRoles.length / 2;
    const preferred = lowerCase ? roleName.toLowerCase() : roleName.toUpperCase();
    const matches = realmRoles.filter((role) => federisRoleKey(role.name) === federisRoleKey(roleName));
    const existing = matches.find((role) => role.name === preferred) ?? matches[0];
    if (existing) return existing;
    await this.adminPost(`/admin/realms/${this.realm}/roles`, { name: preferred, description: `Federis role ${federisRoleKey(roleName)}` });
    return this.adminGet<KeycloakRole>(`/admin/realms/${this.realm}/roles/${encodeURIComponent(preferred)}`);
  }

  async getSessions(): Promise<KeycloakSession[]> {
    return this.adminGet<KeycloakSession[]>(
      `/admin/realms/${this.realm}/client-session-stats`
    ).then(async () => {
      const users = await this.adminGet<Array<{ id: string; username: string }>>(
        `/admin/realms/${this.realm}/users?briefRepresentation=true&max=100`
      );
      const allSessions: KeycloakSession[] = [];
      for (const user of users.slice(0, 20)) {
        try {
          const userSessions = await this.adminGet<KeycloakSession[]>(
            `/admin/realms/${this.realm}/users/${user.id}/sessions`
          );
          allSessions.push(...userSessions);
        } catch {
          // user may have no sessions
        }
      }
      return allSessions;
    });
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.adminDelete(`/admin/realms/${this.realm}/sessions/${sessionId}`);
  }

  /**
   * Permanently deletes a Keycloak user. `userId` must be Keycloak's
   * internal user id (the JWT `sub` claim — federis_employee_ai_users.
   * identity_subject), not the Federis directory row's own user_id.
   * A 404 (already gone) is treated as success, not an error, since the
   * caller's goal — "this identity can no longer authenticate" — already
   * holds.
   */
  async deleteUser(keycloakUserId: string): Promise<void> {
    const token = await this.getAccessToken();
    const response = await fetch(
      `${this.baseUrl}/admin/realms/${this.realm}/users/${keycloakUserId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!response.ok && response.status !== 404) {
      throw new Error(`Keycloak admin DELETE user ${keycloakUserId} failed: ${response.status}`);
    }
  }

  /**
   * Creates a new Keycloak user with a TEMPORARY password — `temporary:
   * true` on the credential is what makes Keycloak's hosted login flow
   * force the UPDATE_PASSWORD required action on first login (see
   * deploy/keycloak/themes/federis/login/login-update-password.ftl),
   * rather than silently accepting whatever the admin typed as a
   * permanent password nobody but them ever knew.
   *
   * `password` is validated against PASSWORD_POLICY before this ever
   * reaches Keycloak (defense in depth — the realm's own passwordPolicy,
   * see federis-realm*.json, is the real unconditional enforcement point
   * and rejects a weak password regardless of this check, but failing
   * fast here gives the caller a clear WeakPasswordError instead of a raw
   * Keycloak 400). Pass no `password` at all to have one generated
   * server-side with generateSecurePassword — the returned
   * `temporaryPassword` is the ONLY time it's available in plaintext; it
   * is never stored or logged.
   */
  async createUser(input: {
    username: string;
    email: string;
    firstName?: string;
    enabled?: boolean;
    password?: string;
  }): Promise<{ keycloakUserId: string; temporaryPassword: string }> {
    const temporaryPassword = input.password ?? generateSecurePassword();
    const strength = validatePasswordStrength(temporaryPassword, {
      username: input.username,
      email: input.email
    });
    if (!strength.valid) {
      throw new WeakPasswordError(describePasswordViolations(strength.violations));
    }

    const response = await this.adminPost(`/admin/realms/${this.realm}/users`, {
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      enabled: input.enabled ?? true,
      emailVerified: false,
      credentials: [{ type: "password", value: temporaryPassword, temporary: true }]
    });

    // Keycloak returns 201 + a Location header (".../users/{id}"), never a
    // body, on successful creation.
    const location = response.headers.get("Location");
    const keycloakUserId = location?.split("/").pop();
    if (!keycloakUserId) {
      throw new Error("Keycloak user creation succeeded but returned no user id in its Location header.");
    }

    return { keycloakUserId, temporaryPassword };
  }

  /**
   * Admin-triggered password reset. Same temporary-by-default posture as
   * createUser: unless a caller explicitly passes `temporary: false` (there
   * is no legitimate reason to for an admin-initiated reset — it exists
   * only so a test can exercise the non-default path), the user is forced
   * through Keycloak's UPDATE_PASSWORD screen on next login rather than an
   * admin being able to silently set someone else's permanent password.
   */
  async resetPassword(
    keycloakUserId: string,
    input: { password?: string; temporary?: boolean; username?: string; email?: string }
  ): Promise<{ temporaryPassword: string }> {
    const password = input.password ?? generateSecurePassword();
    const strength = validatePasswordStrength(password, {
      username: input.username,
      email: input.email
    });
    if (!strength.valid) {
      throw new WeakPasswordError(describePasswordViolations(strength.violations));
    }

    await this.adminPut(`/admin/realms/${this.realm}/users/${keycloakUserId}/reset-password`, {
      type: "password",
      value: password,
      temporary: input.temporary ?? true
    });

    return { temporaryPassword: password };
  }

  /**
   * Creates a Keycloak user for an invitation: no password at all, e-mail not
   * yet verified, and the required actions the invitation e-mail walks the
   * user through. Nobody — not the admin either — ever knows a password.
   */
  async inviteUser(input: {
    username: string;
    email: string;
    firstName?: string;
    lastName?: string;
    requiredActions: string[];
  }): Promise<{ keycloakUserId: string }> {
    const response = await this.adminPost(`/admin/realms/${this.realm}/users`, {
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      enabled: true,
      emailVerified: false,
      requiredActions: input.requiredActions
    });
    const keycloakUserId = response.headers.get("Location")?.split("/").pop();
    if (!keycloakUserId) {
      throw new Error("Keycloak user creation succeeded but returned no user id in its Location header.");
    }
    return { keycloakUserId };
  }

  /**
   * Has Keycloak e-mail the user a link that runs `actions` (verify e-mail,
   * set a password). The link stays valid for `lifespanSeconds`.
   */
  async sendExecuteActionsEmail(keycloakUserId: string, actions: string[], lifespanSeconds: number): Promise<void> {
    const qs = new URLSearchParams({ lifespan: String(Math.max(60, Math.floor(lifespanSeconds))) });
    await this.adminPut(
      `/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}/execute-actions-email?${qs}`,
      actions
    );
  }

  /** One user, or null when Keycloak has no such user. */
  async getUser(keycloakUserId: string): Promise<KeycloakUserSummary | null> {
    const token = await this.getAccessToken();
    const response = await fetch(
      `${this.baseUrl}/admin/realms/${this.realm}/users/${encodeURIComponent(keycloakUserId)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Keycloak admin GET user ${keycloakUserId} failed: ${response.status}`);
    }
    return (await response.json()) as KeycloakUserSummary;
  }

  /** The user with exactly this e-mail address, if any. */
  async findUserByEmail(email: string): Promise<KeycloakUserSummary | null> {
    const qs = new URLSearchParams({ email, exact: "true" });
    const users = await this.adminGet<KeycloakUserSummary[]>(`/admin/realms/${this.realm}/users?${qs}`);
    return users.find((user) => user.email?.toLowerCase() === email.toLowerCase()) ?? null;
  }

  async getIdentityProviders(): Promise<KeycloakIdentityProvider[]> {
    return this.adminGet<KeycloakIdentityProvider[]>(
      `/admin/realms/${this.realm}/identity-provider/instances`
    );
  }

  async getEvents(params: { type?: string; first?: number; max?: number; dateFrom?: string }): Promise<KeycloakEvent[]> {
    const qs = new URLSearchParams();
    if (params.type) qs.set("type", params.type);
    if (params.first !== undefined) qs.set("first", String(params.first));
    if (params.max !== undefined) qs.set("max", String(params.max));
    if (params.dateFrom) qs.set("dateFrom", params.dateFrom);
    return this.adminGet<KeycloakEvent[]>(
      `/admin/realms/${this.realm}/events?${qs.toString()}`
    );
  }

  async getLoginEventCounts(daysBack: number): Promise<{ total: number; failed: number }> {
    const dateFrom = new Date(Date.now() - daysBack * 86_400_000).toISOString().split("T")[0]!;
    const [logins, failures] = await Promise.all([
      this.getEvents({ type: "LOGIN", dateFrom, max: 10000 }),
      this.getEvents({ type: "LOGIN_ERROR", dateFrom, max: 10000 }),
    ]);
    return { total: logins.length, failed: failures.length };
  }

  async getRealmInfo(): Promise<{ realm: string; displayName?: string; enabled: boolean }> {
    return this.adminGet(`/admin/realms/${this.realm}`);
  }
}

let clientInstance: KeycloakAdminClient | null = null;

export const initKeycloakAdmin = (config: ApiConfig): KeycloakAdminClient | null => {
  const client = new KeycloakAdminClient(config);
  if (!client.isConfigured) return null;
  clientInstance = client;
  return client;
};

export const getKeycloakAdmin = (): KeycloakAdminClient | null => clientInstance;
