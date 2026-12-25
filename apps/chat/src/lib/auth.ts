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
// Changes whenever the stored session is cleared. A refresh that began before
// a clear must not save its result: it would undo the sign-out.
let sessionClearCount = 0;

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

  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as KeycloakClaims;
};

// Keycloak tokens (access, ID, refresh) live in memory only, so a script that
// runs on this origin cannot read them out of browser storage. A reload signs
// in again through Keycloak's own session. Local-demo sessions carry no real
// credentials and are still kept per tab.
const persistSession = (session: AuthSession): AuthSession => {
  memorySession = session;
  if (session.mode === "keycloak") {
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    return session;
  }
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

  let raw = sessionStorage.getItem(AUTH_SESSION_KEY);
  // Tokens stored by an earlier version: drop them instead of restoring them.
  if (raw) {
    try {
      if ((JSON.parse(raw) as { mode?: string }).mode === "keycloak") {
        sessionStorage.removeItem(AUTH_SESSION_KEY);
        raw = null;
      }
    } catch {
      // unreadable: handled by the parse below
    }
  }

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
  fetcher: typeof fetch,
  /** For a refresh: the clear count when it began; a clear since then discards the result. */
  refreshStartedAt?: number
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
  if (refreshStartedAt !== undefined && refreshStartedAt !== sessionClearCount) {
    return { mode: getAuthConfig().mode, status: "anonymous" };
  }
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

let refreshInProgress: Promise<AuthSession | null> | null = null;

export const refreshAuthSession = async (
  fetcher: typeof fetch = fetch
): Promise<AuthSession | null> => {
  if (refreshInProgress) {
    return refreshInProgress;
  }

  const session = restoreAuthSession();

  if (session.status !== "authenticated" || !session.refreshToken) {
    return null;
  }

  const promise = exchangeToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: getAuthConfig().clientId!,
      refresh_token: session.refreshToken
    }),
    fetcher,
    sessionClearCount
  ).finally(() => {
    if (refreshInProgress === promise) {
      refreshInProgress = null;
    }
  });

  refreshInProgress = promise;
  return promise;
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

// Sign-in state is kept per tab (sessionStorage); this channel tells the
// app's other open tabs when it changes. Keycloak tokens are never sent: a
// tab told of a sign-in gets its own from Keycloak's session.
type TabMessage =
  | { type: "signed-out" }
  | { type: "signed-in"; subject?: string };

const AUTH_CHANNEL = "federis.chat.auth";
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
    }
  };
};
