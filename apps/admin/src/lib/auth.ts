import { getRuntimeConfig } from "./runtime-config.js";
import { getSafeCustomApiUrl } from "./api-url.js";

type AuthMode = "disabled" | "keycloak";
type AuthStatus = "anonymous" | "authenticated" | "error";

export type AuthSession = {
  mode: AuthMode;
  status: AuthStatus;
  accessToken?: string;
  idToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  userId?: string;
  displayName?: string;
  role?: string;
  roles?: string[];
  permissions?: string[];
  allowedTabs?: string[];
  issuer?: string;
  error?: string;
  tenantId?: string;
  tenantName?: string;
};

type KeycloakClaims = {
  preferred_username?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  sub?: string;
  iss?: string;
  exp?: number;
  realm_access?: { roles?: string[] };
  roles?: string[];
  tenant_id?: string;
};

type TokenResponse = {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
};

type PendingLogin = {
  state: string;
  verifier: string;
};

type AuthConfig = {
  mode: AuthMode;
  issuer?: string;
  clientId?: string;
  scope: string;
  redirectUri?: string;
  logoutRedirectUri?: string;
};

const AUTH_SESSION_KEY = "federis.admin.auth.session";
const AUTH_PENDING_KEY = "federis.admin.auth.pending";
let memorySession: AuthSession | null = null;

// Changes whenever the stored session is cleared (sign-out, failed state check,
// expiry). A refresh that began before a clear must not save its result: it
// would put the signed-out session back in the browser.
let sessionClearCount = 0;

const getCredentialLoginApiBaseUrl = (): string => {
  const customUrl = getSafeCustomApiUrl();
  if (customUrl) return customUrl;
  return getRuntimeConfig().apiBaseUrl ?? "";
};

const getResolvedAuthConfig = (): AuthConfig => {
  const runtimeConfig = getRuntimeConfig();
  return {
    mode: runtimeConfig.authMode ?? "disabled",
    ...(runtimeConfig.keycloakIssuer ? { issuer: runtimeConfig.keycloakIssuer } : {}),
    ...(runtimeConfig.keycloakClientId ? { clientId: runtimeConfig.keycloakClientId } : {}),
    scope: runtimeConfig.keycloakScope ?? "openid profile email",
    ...(runtimeConfig.keycloakRedirectUri ? { redirectUri: runtimeConfig.keycloakRedirectUri } : {}),
    ...(runtimeConfig.keycloakLogoutRedirectUri ? { logoutRedirectUri: runtimeConfig.keycloakLogoutRedirectUri } : {})
  };
};

const encodeBase64Url = (value: Uint8Array): string =>
  btoa(String.fromCharCode(...value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

const randomString = (size = 32): string => {
  const bytes = new Uint8Array(size);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
};

const sha256 = async (value: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return encodeBase64Url(new Uint8Array(digest));
};

const getRedirectUri = (): string =>
  getResolvedAuthConfig().redirectUri ??
  globalThis.location.href.split("?")[0]!;

const getLogoutRedirectUri = (): string =>
  getResolvedAuthConfig().logoutRedirectUri ?? globalThis.location.origin;

const getAuthorizeEndpoint = (): string =>
  `${getResolvedAuthConfig().issuer}/protocol/openid-connect/auth`;

const getTokenEndpoint = (): string =>
  `${getResolvedAuthConfig().issuer}/protocol/openid-connect/token`;

const parseClaims = (token: string): KeycloakClaims => {
  const [, payload] = token.split(".");
  if (!payload) {
    throw new Error("Malformed access token.");
  }
  return JSON.parse(
    atob(payload.replace(/-/g, "+").replace(/_/g, "/"))
  ) as KeycloakClaims;
};

const inferLocalRoleFromUserId = (userId?: string): string | undefined => {
  const value = userId?.toLowerCase() ?? "";
  if (!value) return undefined;
  if (value.includes("devops")) return "devops";
  if (value.includes("developer")) return "developer";
  if (value.includes("analyst")) return "end-user";
  if (value.includes("compliance")) return "compliance";
  if (value.includes("admin")) return "platform-admin";
  return undefined;
};

const localTokenForRole = (role?: string): string | undefined => {
  switch (role) {
    case "platform-admin":
      return "local-token-platform-admin";
    case "devops":
      return "local-token-devops";
    case "developer":
      return "local-token-developer";
    case "end-user":
      return "local-token-analyst";
    case "compliance":
      return "local-token-compliance";
    default:
      return undefined;
  }
};

const hydrateStoredSession = (session: AuthSession): AuthSession => {
  if (session.status !== "authenticated" || session.mode !== "disabled") {
    return session;
  }

  const role = session.role ?? inferLocalRoleFromUserId(session.userId);
  const accessToken = session.accessToken ?? localTokenForRole(role);

  return {
    ...session,
    ...(role ? { role } : {}),
    ...(accessToken ? { accessToken } : {})
  };
};

const persistSession = (session: AuthSession): AuthSession => {
  memorySession = session;
  sessionStorage.setItem(
    AUTH_SESSION_KEY,
    JSON.stringify({
      mode: session.mode,
      status: session.status,
      ...(session.accessToken ? { accessToken: session.accessToken } : {}),
      ...(session.idToken ? { idToken: session.idToken } : {}),
      ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
      ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.displayName ? { displayName: session.displayName } : {}),
      ...(session.tenantId ? { tenantId: session.tenantId } : {}),
      ...(session.tenantName ? { tenantName: session.tenantName } : {}),
      ...(session.role ? { role: session.role } : {}),
      ...(session.roles ? { roles: session.roles } : {}),
      ...(session.permissions ? { permissions: session.permissions } : {}),
      ...(session.allowedTabs ? { allowedTabs: session.allowedTabs } : {}),
      ...(session.issuer ? { issuer: session.issuer } : {})
    })
  );
  return session;
};

const clearPendingLogin = (): void => {
  sessionStorage.removeItem(AUTH_PENDING_KEY);
};

const clearStoredSession = (): void => {
  sessionClearCount += 1;
  memorySession = null;
  sessionStorage.removeItem(AUTH_SESSION_KEY);
};

const canRefreshExpiredSession = (session: AuthSession): boolean =>
  session.mode === "keycloak" &&
  session.status === "authenticated" &&
  Boolean(session.refreshToken) &&
  isKeycloakAuthConfigured();

const isExpiredWithoutRefresh = (session: AuthSession): boolean =>
  Boolean(session.expiresAt && session.expiresAt <= Date.now()) &&
  !canRefreshExpiredSession(session);

const readPendingLogin = (): PendingLogin | null => {
  const raw = sessionStorage.getItem(AUTH_PENDING_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingLogin;
  } catch {
    clearPendingLogin();
    return null;
  }
};

export const getAuthConfig = (): AuthConfig => getResolvedAuthConfig();

export const isKeycloakAuthConfigured = (): boolean =>
  getAuthConfig().mode === "keycloak" &&
  Boolean(getAuthConfig().issuer) &&
  Boolean(getAuthConfig().clientId);

export const restoreAuthSession = (): AuthSession => {
  const raw =
    typeof sessionStorage !== "undefined"
      ? sessionStorage.getItem(AUTH_SESSION_KEY)
      : null;
  if (raw) {
    try {
      const session = JSON.parse(raw) as AuthSession;
      if (isExpiredWithoutRefresh(session)) {
        clearStoredSession();
        return { mode: getAuthConfig().mode, status: "anonymous" };
      }
      const hydratedSession = hydrateStoredSession(session);
      if (
        hydratedSession.accessToken !== session.accessToken ||
        hydratedSession.role !== session.role
      ) {
        return persistSession(hydratedSession);
      }
      return hydratedSession;
    } catch {
      clearStoredSession();
    }
  }

  if (!isKeycloakAuthConfigured()) {
    // If Keycloak is disabled, show login screen by returning anonymous state
    return {
      mode: "disabled",
      status: "anonymous"
    };
  }

  if (memorySession) {
    if (isExpiredWithoutRefresh(memorySession)) {
      clearStoredSession();
      return { mode: getAuthConfig().mode, status: "anonymous" };
    }
    return memorySession;
  }

  const rawKeycloak =
    typeof sessionStorage !== "undefined"
      ? sessionStorage.getItem(AUTH_SESSION_KEY)
      : null;
  if (!rawKeycloak) {
    return { mode: getAuthConfig().mode, status: "anonymous" };
  }

  try {
    const session = JSON.parse(rawKeycloak) as AuthSession;
    if (isExpiredWithoutRefresh(session)) {
      clearStoredSession();
      return { mode: getAuthConfig().mode, status: "anonymous" };
    }
    return hydrateStoredSession({
      mode: getAuthConfig().mode,
      status: "authenticated",
      ...(session.accessToken ? { accessToken: session.accessToken } : {}),
      ...(session.idToken ? { idToken: session.idToken } : {}),
      ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.displayName ? { displayName: session.displayName } : {}),
      ...(session.tenantId ? { tenantId: session.tenantId } : {}),
      ...(session.tenantName ? { tenantName: session.tenantName } : {}),
      ...(session.role ? { role: session.role } : {}),
      ...(session.roles ? { roles: session.roles } : {}),
      ...(session.permissions ? { permissions: session.permissions } : {}),
      ...(session.allowedTabs ? { allowedTabs: session.allowedTabs } : {}),
      ...(session.issuer ? { issuer: session.issuer } : {})
    });
  } catch {
    clearStoredSession();
    return {
      mode: getAuthConfig().mode,
      status: "error",
      error: "Stored authentication session is unreadable."
    };
  }
};

export const beginKeycloakLogin = async (): Promise<void> => {
  if (!isKeycloakAuthConfigured()) {
    // Treat as instant mock login
    persistSession({
      mode: "disabled",
      status: "authenticated",
      userId: "policy_admin"
    });
    globalThis.location.reload();
    return;
  }

  const state = randomString(32);
  const verifier = randomString(48);
  const challenge = await sha256(verifier);
  const redirectUri = getRedirectUri();

  sessionStorage.setItem(
    AUTH_PENDING_KEY,
    JSON.stringify({ state, verifier } satisfies PendingLogin)
  );

  const params = new URLSearchParams({
    client_id: getAuthConfig().clientId!,
    response_type: "code",
    scope: getAuthConfig().scope,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state
  });

  globalThis.location.assign(`${getAuthorizeEndpoint()}?${params.toString()}`);
};

const mapKeycloakRolesToAppRole = (realmRoles: string[]): string => {
  const normalizedRoles = new Set(
    realmRoles.map((role) =>
      role.trim().toUpperCase().replace(/^[A-Z0-9]+[._-]/, "").replaceAll("-", "_")
    )
  );
  if (normalizedRoles.has("PLATFORM_ADMIN") || normalizedRoles.has("POLICY_ADMIN") || normalizedRoles.has("ADMIN")) return "platform-admin";
  if (normalizedRoles.has("DEVOPS")) return "devops";
  if (normalizedRoles.has("COMPLIANCE") || normalizedRoles.has("AUDIT_OFFICER")) return "compliance";
  if (normalizedRoles.has("DEVELOPER")) return "developer";
  if (normalizedRoles.has("COMMANDER_OPS") || normalizedRoles.has("OPERATOR")) return "operator";
  return "end-user";
};

const buildSessionFromToken = (tokenResponse: TokenResponse): AuthSession => {
  const claims = parseClaims(tokenResponse.access_token);
  const realmRoles: string[] = claims.realm_access?.roles ?? claims.roles ?? [];
  const role = mapKeycloakRolesToAppRole(realmRoles);
  // Best-effort human-readable name from the token itself, so the sidebar
  // shows something better than a raw subject id before the authoritative
  // directory-resolved displayName arrives via refreshSessionAuthorization().
  const claimedName =
    claims.name ||
    [claims.given_name, claims.family_name].filter(Boolean).join(" ").trim() ||
    claims.preferred_username;
  return persistSession({
    mode: "keycloak",
    status: "authenticated",
    accessToken: tokenResponse.access_token,
    ...(tokenResponse.id_token ? { idToken: tokenResponse.id_token } : {}),
    ...(tokenResponse.refresh_token ? { refreshToken: tokenResponse.refresh_token } : {}),
    ...(tokenResponse.expires_in ? { expiresAt: Date.now() + tokenResponse.expires_in * 1000 } : {}),
    ...((claims.preferred_username ?? claims.sub) ? { userId: claims.preferred_username ?? claims.sub } : {}),
    ...(claimedName ? { displayName: claimedName } : {}),
    ...(claims.iss ? { issuer: claims.iss } : {}),
    role,
    roles: realmRoles,
    ...(claims.tenant_id ? { permissions: [`tenant:${claims.tenant_id}`] } : {})
  });
};

const SIGNED_OUT_SESSION = (): AuthSession => ({ mode: getAuthConfig().mode, status: "anonymous" });

const exchangeToken = async (
  body: URLSearchParams,
  fetcher: typeof fetch,
  /** For a refresh: the clear count when it began; a clear since then discards the result. */
  refreshStartedAt?: number
): Promise<AuthSession> => {
  const response = await fetcher(getTokenEndpoint(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });

  if (!response.ok) {
    clearStoredSession();
    throw new Error(`Keycloak token endpoint returned HTTP ${response.status}.`);
  }

  const tokenResponse = (await response.json()) as TokenResponse;
  if (refreshStartedAt !== undefined && refreshStartedAt !== sessionClearCount) return SIGNED_OUT_SESSION();
  return buildSessionFromToken(tokenResponse);
};

/** Whether the identity provider has just sent the browser back here, with a code or an error. */
export const hasLoginCallback = (): boolean => {
  const params = new URL(globalThis.location.href).searchParams;
  return params.has("state") && (params.has("code") || params.has("error"));
};

// Our own words for the provider's error codes. Its error_description is
// never shown: anyone can put text in a link to this page.
const callbackErrorMessage = (code: string): string => {
  switch (code) {
    case "access_denied":
      return "Sign-in was cancelled or not allowed. Try again, or contact your administrator.";
    case "server_error":
    case "temporarily_unavailable":
      return "The identity provider is not available right now. Try again in a few minutes.";
    default:
      return "The identity provider could not sign you in. Try again.";
  }
};

let loginInProgress: Promise<AuthSession | null> | null = null;

/**
 * Finishes a sign-in the identity provider sent back. Resolves to null when
 * this page load is not one; rejects with a message to show the person. A
 * code works once, so a second call while the first runs shares its result.
 */
export const completeKeycloakLogin = (
  fetcher: typeof fetch = fetch
): Promise<AuthSession | null> => {
  loginInProgress ??= finishKeycloakLogin(fetcher).finally(() => {
    loginInProgress = null;
  });
  return loginInProgress;
};

const finishKeycloakLogin = async (fetcher: typeof fetch): Promise<AuthSession | null> => {
  if (!isKeycloakAuthConfigured() || !hasLoginCallback()) return null;

  const url = new URL(globalThis.location.href);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  const pending = readPendingLogin();
  const stateMatches = pending !== null && pending.state === url.searchParams.get("state");

  // Used up either way: a reload must not repeat this callback or its error.
  clearPendingLogin();
  for (const name of ["code", "state", "session_state", "iss", "error", "error_description", "error_uri"]) {
    url.searchParams.delete(name);
  }
  globalThis.history.replaceState({}, "", url.toString());

  if (!stateMatches) {
    clearStoredSession();
    throw new Error("This sign-in has expired or was started in another tab. Try again.");
  }
  if (error !== null || !code) {
    clearStoredSession();
    throw new Error(callbackErrorMessage(error ?? ""));
  }

  let session: AuthSession;
  try {
    session = await exchangeToken(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: getAuthConfig().clientId!,
        code,
        redirect_uri: getRedirectUri(),
        code_verifier: pending.verifier
      }),
      fetcher
    );
  } catch (cause) {
    throw new Error("Sign-in could not be completed. Try again.", { cause });
  }
  const subject = subjectOf(session);
  tellOtherTabs({ type: "signed-in", ...(subject ? { subject } : {}) });
  return session;
};

export const refreshAuthSession = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession | null> => {
  const session = restoreAuthSession();
  if (session.status !== "authenticated" || !session.refreshToken) {
    return null;
  }

  return exchangeToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: getAuthConfig().clientId!,
      refresh_token: session.refreshToken
    }),
    fetcher,
    sessionClearCount
  );
};

export const ensureFreshAccessToken = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession> => {
  const session = restoreAuthSession();
  if (session.status !== "authenticated") return session;
  if (!session.expiresAt || session.expiresAt - Date.now() > 120_000) return session;

  return (await refreshAuthSession(fetcher)) ?? {
    mode: getAuthConfig().mode,
    status: "anonymous"
  };
};

/**
 * End the Federis and Keycloak sessions without ending the upstream IdP
 * session. The Microsoft broker must not have a logoutUrl configured, or
 * Keycloak will propagate this request to Microsoft/Entra ID.
 */
export const signOutFederisSession = (): void => {
  const session = restoreAuthSession();
  clearStoredSession();
  clearPendingLogin();
  tellOtherTabs({ type: "signed-out" });

  if (!isKeycloakAuthConfigured()) {
    globalThis.location.reload();
    return;
  }

  const logoutUrl = new URL(`${getAuthConfig().issuer}/protocol/openid-connect/logout`);
  logoutUrl.searchParams.set("post_logout_redirect_uri", getLogoutRedirectUri());
  logoutUrl.searchParams.set("client_id", getAuthConfig().clientId!);
  if (session.idToken) logoutUrl.searchParams.set("id_token_hint", session.idToken);
  globalThis.location.assign(logoutUrl.toString());
};

/**
 * Sign-out that asks first: Keycloak's own sign-out page (no id_token_hint,
 * so it confirms), whose Return goes back to this page. Nothing is cleared
 * until the user confirms; Keycloak then returns to /signed-out, where
 * finishFederisSignOut clears this app's sign-in.
 */
export const beginFederisSignOut = (): void => {
  if (!isKeycloakAuthConfigured()) {
    signOutFederisSession();
    return;
  }
  const logoutUrl = new URL(`${getAuthConfig().issuer}/protocol/openid-connect/logout`);
  logoutUrl.searchParams.set("post_logout_redirect_uri", `${globalThis.location.origin}${SIGNED_OUT_PATH}`);
  logoutUrl.searchParams.set("client_id", getAuthConfig().clientId!);
  globalThis.location.assign(logoutUrl.toString());
};

/** Where Keycloak returns after a confirmed sign-out. */
export const SIGNED_OUT_PATH = "/signed-out";

/** Keycloak has ended the session: forget this app's copy of it. */
export const finishFederisSignOut = (): void => {
  clearStoredSession();
  clearPendingLogin();
  tellOtherTabs({ type: "signed-out" });
};

export const loginWithCredentials = async (
  username: string,
  password: string,
  fetcher: typeof fetch = fetch
): Promise<AuthSession> => {
  const response = await fetcher(`${getCredentialLoginApiBaseUrl()}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username.trim(), password: password.trim() })
  });

  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(errorBody?.error ?? "Invalid username or password.");
  }

  const data = (await response.json()) as {
    accessToken: string;
    role: string;
    roles?: string[];
    permissions?: string[];
    allowedTabs?: string[];
    userId: string;
  };

  const session: AuthSession = {
    mode: "disabled",
    status: "authenticated",
    accessToken: data.accessToken,
    role: data.role,
    ...(data.roles ? { roles: data.roles } : {}),
    ...(data.permissions ? { permissions: data.permissions } : {}),
    ...(data.allowedTabs ? { allowedTabs: data.allowedTabs } : {}),
    userId: data.userId
  };

  persistSession(session);
  const subject = subjectOf(session);
  tellOtherTabs({ type: "signed-in", localSession: session, ...(subject ? { subject } : {}) });
  return session;
};

export const refreshSessionAuthorization = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession> => {
  const startedAt = sessionClearCount;
  const session = await ensureFreshAccessToken(fetcher);
  if (session.status !== "authenticated" || !session.accessToken) {
    return session;
  }

  const response = await fetcher(`${getCredentialLoginApiBaseUrl()}/api/auth/session`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${session.accessToken}`
    }
  });

  if (!response.ok) {
    throw new Error("Unable to refresh session permissions.");
  }

  const data = (await response.json()) as {
    userId?: string;
    displayName?: string;
    tenantId?: string;
    tenantName?: string;
    role?: string;
    roles?: string[];
    permissions?: string[];
    allowedTabs?: string[];
  };

  // Signed out while this was in flight: leave the browser clear.
  if (startedAt !== sessionClearCount) return SIGNED_OUT_SESSION();

  return persistSession({
    ...session,
    ...(data.userId ? { userId: data.userId } : {}),
    // The directory-resolved displayName is authoritative over whatever
    // best-effort name (if any) was pulled from the raw JWT at login time.
    ...(data.displayName ? { displayName: data.displayName } : {}),
    ...(data.tenantId ? { tenantId: data.tenantId } : {}),
    ...(data.tenantName ? { tenantName: data.tenantName } : {}),
    ...(data.role ? { role: data.role } : {}),
    ...(data.roles ? { roles: data.roles } : {}),
    ...(data.permissions ? { permissions: data.permissions } : {}),
    ...(data.allowedTabs ? { allowedTabs: data.allowedTabs } : {})
  });
};

// Sign-in state is kept per tab (sessionStorage); this channel tells the
// app's other open tabs when it changes. Keycloak tokens are never sent: a
// tab told of a sign-in gets its own from Keycloak's session.
type TabMessage =
  | { type: "signed-out" }
  | { type: "signed-in"; subject?: string; localSession?: AuthSession };

const AUTH_CHANNEL = "federis.admin.auth";
let tabChannel: BroadcastChannel | null = null;

const tellOtherTabs = (message: TabMessage): void => tabChannel?.postMessage(message);

const subjectOf = (session: AuthSession): string | undefined => {
  try {
    return parseClaims(session.accessToken ?? "").sub ?? session.userId;
  } catch {
    return session.userId; // a local-demo token carries no claims
  }
};

/**
 * Keeps this tab's sign-in in step with the app's other tabs: a sign-out in
 * one signs out all of them, and a sign-in signs in those waiting on the
 * sign-in screen. Call once, before the app renders.
 */
export const syncAuthAcrossTabs = (): void => {
  if (tabChannel || typeof BroadcastChannel === "undefined") return;
  tabChannel = new BroadcastChannel(AUTH_CHANNEL);
  tabChannel.onmessage = ({ data }: MessageEvent<TabMessage>) => {
    if (data.type === "signed-out") {
      clearStoredSession();
      clearPendingLogin();
      // A fresh page, so nothing the signed-out person loaded stays on it.
      globalThis.location.reload();
      return;
    }
    // This tab is finishing its own sign-in.
    if (loginInProgress || hasLoginCallback()) return;
    const current = restoreAuthSession();
    if (current.status === "authenticated" && subjectOf(current) === data.subject) return;
    if (isKeycloakAuthConfigured()) {
      void beginKeycloakLogin().catch(() => undefined); // the sign-in screen stays
    } else if (data.localSession) {
      persistSession(data.localSession);
      globalThis.location.reload();
    }
  };
};
