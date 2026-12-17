import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ChatAuth from "../../chat/src/lib/auth.js";

// Both web apps finish a sign-in, and keep their tabs in step, the same way:
// every case runs against the admin console's and the chat workspace's auth.

type AuthModule = Pick<
  typeof ChatAuth,
  | "beginKeycloakLogin"
  | "completeKeycloakLogin"
  | "hasLoginCallback"
  | "restoreAuthSession"
  | "signOutFederisSession"
  | "syncAuthAcrossTabs"
>;

const apps = {
  admin: (): Promise<AuthModule> => import("../src/lib/auth.js"),
  chat: (): Promise<AuthModule> => import("../../chat/src/lib/auth.js")
};
type AppName = keyof typeof apps;

const runtimeConfig = { getRuntimeConfig: () => ({ authMode: "keycloak", keycloakIssuer: "https://id.test/realms/bank", keycloakClientId: "federis" }) };
vi.mock("../src/lib/runtime-config.js", () => runtimeConfig);
vi.mock("../../chat/src/lib/runtime-config.js", () => runtimeConfig);

const jwt = (claims: Record<string, unknown>): string =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const tokens = (sub: string) =>
  vi.fn(async () => new Response(JSON.stringify({ access_token: jwt({ sub }), refresh_token: "r", expires_in: 300 }))) as unknown as typeof fetch;

/** The tabs of one browser: each message reaches every open channel of the same name but the sender's. */
const channels = new Set<FakeChannel>();
class FakeChannel {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(private readonly name: string) {
    channels.add(this);
  }
  postMessage(data: unknown): void {
    for (const other of channels) if (other !== this && other.name === this.name) other.onmessage?.({ data });
  }
}

/** One browser tab: its own storage, address and copy of the auth module. */
const openTab = async (app: AppName) => {
  const store = new Map<string, string>();
  const location = { href: "https://app.test/", origin: "https://app.test", assign: vi.fn(), reload: vi.fn() };
  const globals = {
    location,
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key)
    },
    history: { replaceState: (_state: unknown, _title: string, url: string) => void (location.href = url) }
  };
  const focus = () => Object.entries(globals).forEach(([name, value]) => vi.stubGlobal(name, value));
  focus();
  vi.resetModules();
  const auth = await apps[app]();
  auth.syncAuthAcrossTabs();
  // A message is handled with the receiving tab's own globals, which then
  // stay in place: focus() another tab before using it again.
  const channel = [...channels].at(-1)!;
  const handle = channel.onmessage!;
  channel.onmessage = (event) => {
    focus();
    handle(event);
  };
  const begin = async () => {
    focus();
    await auth.beginKeycloakLogin();
    return new URL(location.assign.mock.lastCall![0] as string).searchParams.get("state")!;
  };
  const signIn = async (sub: string) => {
    location.href = `https://app.test/?code=c&state=${await begin()}`;
    return auth.completeKeycloakLogin(tokens(sub));
  };
  return { auth, location, store, focus, begin, signIn };
};

describe.each(["admin", "chat"] as const)("%s sign-in", (app) => {
  beforeEach(() => vi.stubGlobal("BroadcastChannel", FakeChannel));
  afterEach(() => {
    channels.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    ["access_denied", "Sign-in was cancelled or not allowed. Try again, or contact your administrator."],
    ["temporarily_unavailable", "The identity provider is not available right now. Try again in a few minutes."],
    ["invalid_scope", "The identity provider could not sign you in. Try again."]
  ])("explains the callback error %s in its own words, once, and can retry", async (code, message) => {
    const tab = await openTab(app);
    tab.location.href = `https://app.test/?error=${code}&error_description=Call+555-0100&state=${await tab.begin()}`;
    expect(tab.auth.hasLoginCallback()).toBe(true);
    await expect(tab.auth.completeKeycloakLogin()).rejects.toThrow(message);
    expect(tab.location.href).toBe("https://app.test/");
    expect(tab.auth.restoreAuthSession().status).toBe("anonymous");
    expect(await tab.auth.completeKeycloakLogin()).toBeNull();
    expect((await tab.signIn("ana"))?.status).toBe("authenticated");
  });

  it("refuses a state mismatch without sending the code, and can retry", async () => {
    const tab = await openTab(app);
    await tab.begin();
    tab.location.href = "https://app.test/?code=stolen&state=other";
    const fetcher = tokens("mallory");
    await expect(tab.auth.completeKeycloakLogin(fetcher)).rejects.toThrow("expired or was started in another tab");
    expect(fetcher).not.toHaveBeenCalled();
    expect(tab.location.href).toBe("https://app.test/");
    expect((await tab.signIn("ana"))?.status).toBe("authenticated");
  });

  it("gives a clear message when the code cannot be exchanged", async () => {
    const tab = await openTab(app);
    tab.location.href = `https://app.test/?code=c&state=${await tab.begin()}`;
    const refused = vi.fn(async () => new Response("", { status: 400 })) as unknown as typeof fetch;
    await expect(tab.auth.completeKeycloakLogin(refused)).rejects.toThrow("Sign-in could not be completed. Try again.");
  });

  it("exchanges the code once when the page asks twice", async () => {
    const tab = await openTab(app);
    tab.location.href = `https://app.test/?code=c&state=${await tab.begin()}`;
    const fetcher = tokens("ana");
    const [first, second] = await Promise.all([tab.auth.completeKeycloakLogin(fetcher), tab.auth.completeKeycloakLogin(fetcher)]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(second).toEqual(first);
  });

  it("signs out every other tab when one signs out", async () => {
    const one = await openTab(app);
    await one.signIn("ana");
    const two = await openTab(app);
    await two.signIn("ana");
    expect(one.location.reload).not.toHaveBeenCalled();

    two.focus();
    two.auth.signOutFederisSession();

    one.focus();
    expect(one.auth.restoreAuthSession().status).toBe("anonymous");
    expect([...one.store.keys()]).toEqual([]);
    expect(one.location.reload).toHaveBeenCalledOnce();
  });

  it("signs in a waiting tab through Keycloak, without sending it tokens", async () => {
    const waiting = await openTab(app);
    const signingIn = await openTab(app);
    const sent = vi.spyOn(FakeChannel.prototype, "postMessage");
    await signingIn.signIn("ana");
    expect(sent.mock.calls).toEqual([[{ type: "signed-in", subject: "ana" }]]);
    await vi.waitFor(() => expect(waiting.location.assign).toHaveBeenCalledOnce());
    expect(waiting.location.assign.mock.lastCall![0]).toContain("https://id.test/realms/bank/protocol/openid-connect/auth?");
    sent.mockRestore();
  });
});
