import { REALTIME_CLOSE, REALTIME_SUBPROTOCOL } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRealtimeClient, realtimeUrl } from "../src/client.js";

// The console's realtime client: one socket per tab, every screen's topics
// on it, re-reads after a signal, catch-up on reconnect, fresh token after
// expiry, and no socket held when nothing listens.

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** Storage that keeps a tab's client id across "refreshes" of the test. */
const memoryStorage = () => {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
};

const client = (token: string | null = "jwt", refreshToken?: () => Promise<unknown>) =>
  createRealtimeClient({
    coordination: false,
    tabStorage: memoryStorage(),
    baseUrl: () => "https://federis.example",
    getToken: () => token ?? undefined,
    ...(refreshToken ? { refreshToken } : {}),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    random: () => 0,
    minBackoffMs: 100,
    maxBackoffMs: 1000
  });

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
});
afterEach(() => vi.useRealTimers());

describe("realtime client", () => {
  it("builds the socket URL from the API base", () => {
    expect(realtimeUrl("https://federis.example", "http://ignored")).toBe("wss://federis.example/api/realtime");
    expect(realtimeUrl("", "http://localhost:5174")).toBe("ws://localhost:5174/api/realtime");
  });

  it("opens one socket for every screen, offering the token as a subprotocol, and subscribes to their topics", () => {
    const realtime = client();
    realtime.subscribe(["catalog"], vi.fn());
    realtime.subscribe(["handoffs", "catalog"], vi.fn());
    expect(FakeSocket.instances).toHaveLength(1);
    const socket = FakeSocket.instances[0]!;
    expect(socket.protocols[0]).toBe(REALTIME_SUBPROTOCOL);
    expect(socket.protocols[1]).toMatch(/^federis\.client\.[A-Za-z0-9_-]{8,64}$/);
    expect(socket.protocols[2]).toBe("federis.bearer.jwt");
    socket.open();
    expect(socket.sent).toEqual([JSON.stringify({ type: "subscribe", topics: ["catalog", "handoffs"] })]);
    // Screens mounting together send one change, not one each.
    realtime.subscribe(["lifecycle"], vi.fn());
    realtime.subscribe(["access"], vi.fn());
    vi.advanceTimersByTime(50);
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent[1]).toBe(JSON.stringify({ type: "subscribe", topics: ["access", "catalog", "handoffs", "lifecycle"] }));
  });

  it("re-reads the screens of a signalled topic only, once per signal burst", () => {
    const realtime = client();
    const catalog = vi.fn();
    const handoffs = vi.fn();
    realtime.subscribe(["catalog"], catalog);
    realtime.subscribe(["handoffs"], handoffs);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive({ type: "signal", topic: "catalog" });
    socket.receive({ type: "signal", topic: "catalog" });
    vi.runOnlyPendingTimers();
    expect(catalog).toHaveBeenCalledTimes(1);
    expect(handoffs).not.toHaveBeenCalled();
  });

  it("catches up every screen on reconnecting (not on first opening), after a back-off", () => {
    const realtime = client();
    const handler = vi.fn();
    realtime.subscribe(["lifecycle"], handler);
    FakeSocket.instances[0]!.open();
    expect(handler).not.toHaveBeenCalled();
    expect(realtime.isConnected()).toBe(true);
    FakeSocket.instances[0]!.drop(1006);
    expect(realtime.isConnected()).toBe(false);
    vi.advanceTimersByTime(100);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.open();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("refreshes the token after the server closes for expiry, then reconnects with it", async () => {
    let token = "old";
    const refresh = vi.fn(async () => {
      token = "new";
    });
    const realtime = createRealtimeClient({
      coordination: false,
      baseUrl: () => "",
      getToken: () => token,
      refreshToken: refresh,
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      random: () => 0
    });
    realtime.subscribe(["access"], vi.fn());
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.drop(REALTIME_CLOSE.TOKEN_EXPIRED);
    await vi.runAllTimersAsync();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances[1]!.protocols).toContain("federis.bearer.new");
  });

  it("holds no socket when nothing listens", () => {
    const realtime = client(null);
    const unsubscribe = realtime.subscribe(["catalog"], vi.fn());
    const socket = FakeSocket.instances[0]!;
    expect(socket.protocols.some((protocol) => protocol.startsWith("federis.bearer."))).toBe(false);
    socket.open();
    unsubscribe();
    // A screen remounting right away keeps the socket.
    const again = realtime.subscribe(["catalog"], vi.fn());
    vi.advanceTimersByTime(10_000);
    expect(socket.closedWith).toBeUndefined();
    again();
    vi.advanceTimersByTime(10_000);
    expect(socket.closedWith).toBe(1000);
    expect(realtime.isConnected()).toBe(false);
  });
});

// A fake browser for cross-tab coordination: Web Locks hands one lock to one
// tab at a time; BroadcastChannel reaches every other tab with the same name.
const fakeBrowser = () => {
  const channels = new Map<string, Set<{ onmessage: ((event: { data: unknown }) => void) | null }>>();
  const queues = new Map<string, Array<() => void>>();
  const held = new Set<string>();
  const locks = {
    request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) {
      return new Promise<void>((resolve) => {
        const run = () => {
          held.add(name);
          void callback().finally(() => {
            held.delete(name);
            resolve();
            queues.get(name)?.shift()?.();
          });
        };
        options.signal?.addEventListener("abort", () => {
          queues.set(name, (queues.get(name) ?? []).filter((waiting) => waiting !== run));
          resolve();
        });
        if (held.has(name)) queues.set(name, [...(queues.get(name) ?? []), run]);
        else run();
      });
    }
  };
  const createChannel = (name: string) => {
    const members = channels.get(name) ?? new Set();
    channels.set(name, members);
    const channel = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage(message: unknown) {
        for (const other of members) if (other !== channel) queueMicrotask(() => other.onmessage?.({ data: structuredClone(message) }));
      },
      close() {
        members.delete(channel);
      }
    };
    members.add(channel);
    return channel;
  };
  const browserStorage = memoryStorage();
  const tab = (identity = "user-1") =>
    createRealtimeClient({
      coordination: { locks, createChannel },
      browserStorage,
      getIdentity: () => identity,
      baseUrl: () => "",
      getToken: () => "jwt",
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      random: () => 0
    });
  return { tab };
};

describe("one socket per browser and person", () => {
  it("lets one tab hold the socket and shares its signals with the person's other tabs", async () => {
    const browser = fakeBrowser();
    const first = browser.tab();
    const second = browser.tab();
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    first.subscribe(["catalog"], onFirst);
    second.subscribe(["lifecycle"], onSecond);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(1);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "subscribe", topics: ["catalog", "lifecycle"] });
    expect(second.isConnected()).toBe(true);
    socket.receive({ type: "signal", topic: "lifecycle" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onSecond).toHaveBeenCalledTimes(1);
    expect(onFirst).not.toHaveBeenCalled();
  });

  it("hands the socket to another tab when the leader leaves, with the same browser client id", async () => {
    const browser = fakeBrowser();
    const first = browser.tab();
    const second = browser.tab();
    first.subscribe(["catalog"], vi.fn());
    second.subscribe(["catalog"], vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    const leaderSocket = FakeSocket.instances[0]!;
    leaderSocket.open();
    first.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[1]!.protocols[1]).toBe(leaderSocket.protocols[1]);
  });

  it("keeps different people's tabs apart", async () => {
    const browser = fakeBrowser();
    browser.tab("user-1").subscribe(["catalog"], vi.fn());
    browser.tab("user-2").subscribe(["catalog"], vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
