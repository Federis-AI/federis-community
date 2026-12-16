import { getRuntimeConfig } from "./runtime-config.js";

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
  issuer?: string;
  error?: string;
};

type KeycloakClaims = {
  preferred_username?: string;
  sub?: string;
  iss?: string;
  exp?: number;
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

const AUTH_SESSION_KEY = "federis.chat.auth.session";
const AUTH_PENDING_KEY = "federis.chat.auth.pending";
let memorySession: AuthSession | null = null;

const getResolvedAuthConfig = (): AuthConfig => {
  const runtimeConfig = getRuntimeConfig();

  return {
    mode: runtimeConfig.authMode ?? "disabled",
    ...(runtimeConfig.keycloakIssuer
      ? { issuer: runtimeConfig.keycloakIssuer }
      : {}),
    ...(runtimeConfig.keycloakClientId
      ? { clientId: runtimeConfig.keycloakClientId }
      : {}),
    scope: runtimeConfig.keycloakScope ?? "openid profile email",
    ...(runtimeConfig.keycloakRedirectUri
      ? { redirectUri: runtimeConfig.keycloakRedirectUri }
      : {}),
    ...(runtimeConfig.keycloakLogoutRedirectUri
      ? { logoutRedirectUri: runtimeConfig.keycloakLogoutRedirectUri }
      : {})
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
      ...(session.issuer ? { issuer: session.issuer } : {})
    })
  );
  return session;
};

const clearPendingLogin = (): void => {
  sessionStorage.removeItem(AUTH_PENDING_KEY);
};

const clearStoredSession = (): void => {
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

  if (!raw) {
    return null;
  }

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
  if (!isKeycloakAuthConfigured()) {
    return {
      mode: getAuthConfig().mode,
      status: "anonymous"
    };
  }

  if (memorySession) {
    if (isExpiredWithoutRefresh(memorySession)) {
      clearStoredSession();
      return {
        mode: getAuthConfig().mode,
        status: "anonymous"
      };
    }

    return memorySession;
  }

  const raw = sessionStorage.getItem(AUTH_SESSION_KEY);

  if (!raw) {
    return {
      mode: getAuthConfig().mode,
      status: "anonymous"
    };
  }

  try {
    const session = JSON.parse(raw) as AuthSession;

    if (isExpiredWithoutRefresh(session)) {
      clearStoredSession();
      return {
        mode: getAuthConfig().mode,
        status: "anonymous"
      };
    }

    return {
      mode: getAuthConfig().mode,
      status: session.status,
      ...(session.accessToken ? { accessToken: session.accessToken } : {}),
      ...(session.idToken ? { idToken: session.idToken } : {}),
      ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
      ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.issuer ? { issuer: session.issuer } : {})
    };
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
    throw new Error("Keycloak browser authentication is not configured.");
  }

  const state = randomString(32);
  const verifier = randomString(48);
  const challenge = await sha256(verifier);
  const redirectUri = getRedirectUri();

  sessionStorage.setItem(
    AUTH_PENDING_KEY,
    JSON.stringify({
      state,
      verifier
    } satisfies PendingLogin)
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

const buildSessionFromToken = (tokenResponse: TokenResponse): AuthSession => {
  const claims = parseClaims(tokenResponse.access_token);

  return persistSession({
    mode: "keycloak",
    status: "authenticated",
    accessToken: tokenResponse.access_token,
    ...(tokenResponse.id_token ? { idToken: tokenResponse.id_token } : {}),
    ...(tokenResponse.refresh_token
      ? { refreshToken: tokenResponse.refresh_token }
      : {}),
    ...(tokenResponse.expires_in
      ? { expiresAt: Date.now() + tokenResponse.expires_in * 1000 }
      : {}),
    ...((claims.preferred_username ?? claims.sub)
      ? { userId: claims.preferred_username ?? claims.sub }
      : {}),
    ...(claims.iss ? { issuer: claims.iss } : {})
  });
};

const exchangeToken = async (
  body: URLSearchParams,
  fetcher: typeof fetch
): Promise<AuthSession> => {
  const response = await fetcher(getTokenEndpoint(), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  if (!response.ok) {
    clearStoredSession();
    throw new Error(
      `Keycloak token endpoint returned HTTP ${response.status}.`
    );
  }

  const tokenResponse = (await response.json()) as TokenResponse;
  return buildSessionFromToken(tokenResponse);
};

export const completeKeycloakLogin = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession | null> => {
  if (!isKeycloakAuthConfigured()) {
    return null;
  }

  const url = new URL(globalThis.location.href);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return null;
  }

  const pending = readPendingLogin();

  if (!pending || pending.state !== state) {
    clearStoredSession();
    clearPendingLogin();
    throw new Error("Keycloak sign-in state validation failed.");
  }

  const session = await exchangeToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: getAuthConfig().clientId!,
      code,
      redirect_uri: getRedirectUri(),
      code_verifier: pending.verifier
    }),
    fetcher
  );

  clearPendingLogin();
  url.searchParams.delete("code");
  url.searchParams.delete("state");
  url.searchParams.delete("session_state");
  url.searchParams.delete("iss");
  globalThis.history.replaceState({}, "", url.toString());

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
    fetcher
  );
};

export const ensureFreshAccessToken = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession> => {
  const session = restoreAuthSession();

  if (session.status !== "authenticated") {
    return session;
  }

  if (!session.expiresAt || session.expiresAt - Date.now() > 30_000) {
    return session;
  }

  return (
    (await refreshAuthSession(fetcher)) ?? {
      mode: getAuthConfig().mode,
      status: "anonymous"
    }
  );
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
