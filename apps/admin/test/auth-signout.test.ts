import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  finishFederisSignOut,
  loginWithCredentials,
  refreshAuthSession,
  refreshSessionAuthorization,
  restoreAuthSession
} from "../src/lib/auth.js";

// Signing out must leave nothing of the old session in the browser, even when
// a refresh that began before it finishes after it (the page returns from
// Keycloak to /signed-out still holding the old session, and starts refreshing
// it before the clear runs). bdd-specs/mrmf/lifecycle-workflows.feature.

const SESSION_KEY = "federis.admin.auth.session";

const jwt = (claims: Record<string, unknown>): string => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.signature`;
};

const stubBrowser = () => {
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key)
  });
  vi.stubGlobal("location", { href: "http://localhost:5174/signed-out", origin: "http://localhost:5174", assign: vi.fn(), reload: vi.fn() });
  return store;
};

const signedIn = (store: Map<string, string>, overrides: Record<string, unknown> = {}) =>
  store.set(
    SESSION_KEY,
    JSON.stringify({
      mode: "keycloak",
      status: "authenticated",
      accessToken: jwt({ preferred_username: "federis-admin", realm_access: { roles: ["PLATFORM_ADMIN"] } }),
      refreshToken: "refresh-1",
      expiresAt: Date.now() + 10 * 60_000,
      userId: "federis-admin",
      role: "platform-admin",
      ...overrides
    })
  );

/** A fetch that answers only when the test says so. */
const deferredFetch = () => {
  let release: (response: Response) => void = () => undefined;
  const fetcher = vi.fn(() => new Promise<Response>((resolve) => (release = resolve))) as unknown as typeof fetch;
  return { fetcher, release: (body: unknown) => release(new Response(JSON.stringify(body), { status: 200 })) };
};

describe("sign-out clears the browser session for good", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = stubBrowser();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("does not write the session back when its authorization refresh finishes after sign-out", async () => {
    signedIn(store);
    const api = deferredFetch();
    const refreshing = refreshSessionAuthorization(api.fetcher);
    await Promise.resolve();
    finishFederisSignOut();
    expect(store.get(SESSION_KEY)).toBeUndefined();

    api.release({ userId: "federis-admin", displayName: "Federis Admin", role: "platform-admin", tenantId: "federis-bank" });
    await refreshing.catch(() => undefined);
    expect(store.get(SESSION_KEY)).toBeUndefined();
    expect(restoreAuthSession().status).toBe("anonymous");
  });

  it("does not store a refreshed token that arrives after sign-out", async () => {
    signedIn(store, { expiresAt: Date.now() + 30_000 });
    const keycloak = deferredFetch();
    const refreshing = refreshAuthSession(keycloak.fetcher);
    await Promise.resolve();
    finishFederisSignOut();

    keycloak.release({ access_token: jwt({ preferred_username: "federis-admin" }), refresh_token: "refresh-2", expires_in: 300 });
    await refreshing.catch(() => undefined);
    expect(store.get(SESSION_KEY)).toBeUndefined();
  });

  it("drops Keycloak tokens an earlier version left in browser storage", () => {
    signedIn(store);
    expect(restoreAuthSession().status).toBe("anonymous");
    expect(store.get(SESSION_KEY)).toBeUndefined();
  });

  it("still keeps a refresh that finishes with no sign-out in between", async () => {
    // A local-demo session: Keycloak tokens are never written to storage.
    signedIn(store, { mode: "disabled" });
    const api = deferredFetch();
    const refreshing = refreshSessionAuthorization(api.fetcher);
    await Promise.resolve();
    api.release({ userId: "federis-admin", displayName: "Federis Admin", role: "platform-admin", tenantId: "federis-bank" });
    await refreshing;
    expect(JSON.parse(store.get(SESSION_KEY)!).displayName).toBe("Federis Admin");
  });

  it("lets a person sign in again after signing out", async () => {
    signedIn(store);
    finishFederisSignOut();
    expect(store.get(SESSION_KEY)).toBeUndefined();
    const login = vi.fn(async () => new Response(JSON.stringify({ accessToken: "t", role: "platform-admin", userId: "federis-admin" }), { status: 200 })) as unknown as typeof fetch;
    await loginWithCredentials("federis-admin", "pw", login);
    expect(JSON.parse(store.get(SESSION_KEY)!).status).toBe("authenticated");
  });
});
