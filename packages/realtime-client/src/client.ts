import {
  REALTIME_CLIENT_SUBPROTOCOL_PREFIX,
  REALTIME_CLOSE,
  REALTIME_REFETCH_JITTER_MS,
  REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_SUBPROTOCOL_PREFIX,
  RealtimeServerMessageSchema,
  RealtimeTopicSchema,
  type RealtimeTopic
} from "@federis/contracts";

// Realtime signals in the browser (GET /api/realtime), one socket per
// browser and person:
//  - Within a page, every screen registers the topics it shows and a
//    handler that re-reads them; the page has one client (sharedRealtimeClient).
//  - Across tabs, the tabs of one signed-in person elect a leader (Web
//    Locks); only the leader holds the socket, and the others subscribe and
//    receive signals through it (BroadcastChannel). When the leader closes,
//    another tab takes over at once.
//  - The socket carries a client id stable for the browser, so the server
//    replaces the socket of a refreshed page at once instead of holding two.
// Where Web Locks or BroadcastChannel are missing, each tab holds its own
// socket, with an id stable across that tab's refreshes.
//
// After a signal the handlers run after a small random delay, so a tenant's
// consoles do not all re-read in the same instant; after a reconnect (not
// the first open) every handler runs once to catch up.

export type LockManagerLike = {
  request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>): Promise<unknown>;
};
export type ChannelLike = {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
};
export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type RealtimeClientOptions = {
  /** The API's base URL ("" for the page's own origin). */
  baseUrl: () => string;
  /** The current bearer token, if signed in (none in a local stack without auth). */
  getToken: () => string | undefined;
  /** Gets a fresh token after the server closed the socket for an expired one. */
  refreshToken?: () => Promise<unknown>;
  /** The signed-in person: only their tabs share a socket. */
  getIdentity?: () => string | undefined;
  /** WebSocket constructor (tests). */
  WebSocketImpl?: typeof WebSocket;
  /** Cross-tab coordination; the browser's own when omitted, none when false. */
  coordination?: { locks: LockManagerLike; createChannel: (name: string) => ChannelLike } | false;
  /** Where the browser's client id is kept (localStorage when omitted). */
  browserStorage?: StorageLike;
  /** Where a tab's own client id is kept without coordination (sessionStorage when omitted). */
  tabStorage?: StorageLike;
  random?: () => number;
  /** Reconnect back-off bounds. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** How long a socket nothing listens on stays open (screens remount on navigation). */
  idleCloseMs?: number;
};

type Handler = () => void;

export type RealtimeClient = {
  /** Calls `handler` when any of `topics` changes; returns the unsubscribe. */
  subscribe(topics: readonly RealtimeTopic[], handler: Handler): () => void;
  /** Whether signals are flowing (screens poll only while they are not). */
  isConnected(): boolean;
  onConnectionChange(listener: (connected: boolean) => void): () => void;
  /** Stops for good (sign-out): closes the socket and leaves the tab group. */
  stop(): void;
};

/** Screens mounting together change the subscription once, not once each. */
const SUBSCRIBE_DEBOUNCE_MS = 25;
/** After the server replaced this socket with a newer one, wait this long before trying again. */
const REPLACED_RETRY_MS = 30_000;

export const realtimeUrl = (baseUrl: string, origin: string): string => {
  const url = new URL("/api/realtime", baseUrl || origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

const randomId = (random: () => number): string =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.floor(random() * 1e12).toString(36)}`;

/** A client id kept in `storage` under `key` (a fresh one when storage is unavailable). */
const storedId = (storage: StorageLike | undefined, key: string, random: () => number): string => {
  try {
    const existing = storage?.getItem(key);
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    const created = randomId(random);
    storage?.setItem(key, created);
    return created;
  } catch {
    return randomId(random);
  }
};

const browserCoordination = (): RealtimeClientOptions["coordination"] => {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  if (!locks || typeof globalThis.BroadcastChannel !== "function") return false;
  return { locks, createChannel: (name) => new globalThis.BroadcastChannel(name) as unknown as ChannelLike };
};

const storageOf = (name: "localStorage" | "sessionStorage"): StorageLike | undefined => {
  try {
    return (globalThis as unknown as Record<string, StorageLike | undefined>)[name];
  } catch {
    return undefined;
  }
};

type SocketCallbacks = {
  topics: () => RealtimeTopic[];
  onSignal: (topic: RealtimeTopic) => void;
  onConnected: (connected: boolean) => void;
  /** The socket reopened after having been open: whatever was missed is re-read. */
  onReconnected: () => void;
};

/** One WebSocket for the topics `callbacks.topics()` returns, with reconnects. */
const createSocket = (options: RealtimeClientOptions, clientId: string, callbacks: SocketCallbacks) => {
  const Impl = options.WebSocketImpl ?? globalThis.WebSocket;
  const random = options.random ?? Math.random;
  const minBackoff = options.minBackoffMs ?? 1_000;
  const maxBackoff = options.maxBackoffMs ?? 30_000;
  const idleCloseMs = options.idleCloseMs ?? 5_000;
  let socket: WebSocket | undefined;
  let stopped = false;
  let attempt = 0;
  let everConnected = false;
  let sentTopics = "";
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let subscribeTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const sendSubscription = () => {
    const topics = callbacks.topics();
    const key = topics.join(",");
    if (!socket || socket.readyState !== Impl.OPEN || topics.length === 0 || key === sentTopics) return;
    sentTopics = key;
    socket.send(JSON.stringify({ type: "subscribe", topics }));
  };

  const close = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const open = socket;
    socket = undefined;
    open?.close(1000);
    callbacks.onConnected(false);
  };

  const scheduleReconnect = (delayMs?: number) => {
    if (stopped || reconnectTimer || callbacks.topics().length === 0) return;
    const backoff = Math.min(maxBackoff, minBackoff * 2 ** attempt);
    attempt += 1;
    // Full jitter: a restart's clients don't all come back at once.
    const delay = delayMs ?? Math.floor(backoff / 2 + random() * (backoff / 2));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  const connect = () => {
    if (stopped || socket || callbacks.topics().length === 0) return;
    const token = options.getToken();
    const protocols = [REALTIME_SUBPROTOCOL, `${REALTIME_CLIENT_SUBPROTOCOL_PREFIX}${clientId}`];
    if (token) protocols.push(`${REALTIME_TOKEN_SUBPROTOCOL_PREFIX}${token}`);
    let opened: WebSocket;
    try {
      opened = new Impl(realtimeUrl(options.baseUrl(), globalThis.location?.origin ?? "http://localhost"), protocols);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = opened;
    sentTopics = "";
    let wasOpen = false;
    opened.onopen = () => {
      wasOpen = true;
      attempt = 0;
      callbacks.onConnected(true);
      sendSubscription();
      if (everConnected) callbacks.onReconnected();
      everConnected = true;
    };
    opened.onmessage = (event) => {
      try {
        const message = RealtimeServerMessageSchema.parse(JSON.parse(String(event.data)));
        if (message.type === "signal") callbacks.onSignal(message.topic);
      } catch {
        // An unknown message is ignored; the next signal or reconnect catches up.
      }
    };
    opened.onclose = (event) => {
      if (socket !== opened) return;
      socket = undefined;
      callbacks.onConnected(false);
      if (stopped) return;
      if (event.code === REALTIME_CLOSE.TOKEN_EXPIRED && options.refreshToken) {
        void options.refreshToken().finally(() => scheduleReconnect(0));
        return;
      }
      // This browser's newer socket took over: not a reason to fight for it.
      if (event.code === REALTIME_CLOSE.REPLACED) {
        scheduleReconnect(REPLACED_RETRY_MS);
        return;
      }
      // A refusal before opening (capacity, limits, auth) backs off fully.
      if (!wasOpen) attempt = Math.max(attempt, 3);
      scheduleReconnect();
    };
  };

  return {
    /** The wanted topics changed: (re)subscribe, open, or close once idle. */
    topicsChanged() {
      if (callbacks.topics().length === 0) {
        if (idleTimer || !socket) return;
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          if (callbacks.topics().length === 0) close();
        }, idleCloseMs);
        return;
      }
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
      if (!socket) {
        connect();
        return;
      }
      if (subscribeTimer) return;
      subscribeTimer = setTimeout(() => {
        subscribeTimer = undefined;
        sendSubscription();
      }, SUBSCRIBE_DEBOUNCE_MS);
    },
    stop() {
      stopped = true;
      if (subscribeTimer) clearTimeout(subscribeTimer);
      if (idleTimer) clearTimeout(idleTimer);
      close();
    }
  };
};

type TabMessage =
  | { t: "topics"; tabId: string; topics: RealtimeTopic[] }
  | { t: "bye"; tabId: string }
  | { t: "leader" }
  | { t: "signal"; topic: RealtimeTopic }
  | { t: "connected"; value: boolean }
  | { t: "catchup" };

/** A message from another tab of this browser (anything malformed is ignored). */
const asTabMessage = (data: unknown): TabMessage | undefined => {
  if (!data || typeof data !== "object") return undefined;
  const message = data as Record<string, unknown>;
  const topic = RealtimeTopicSchema.safeParse(message["topic"]);
  switch (message["t"]) {
    case "topics":
      return typeof message["tabId"] === "string" && Array.isArray(message["topics"])
        ? {
            t: "topics",
            tabId: message["tabId"],
            topics: message["topics"].flatMap((value) => {
              const parsed = RealtimeTopicSchema.safeParse(value);
              return parsed.success ? [parsed.data] : [];
            })
          }
        : undefined;
    case "bye":
      return typeof message["tabId"] === "string" ? { t: "bye", tabId: message["tabId"] } : undefined;
    case "leader":
      return { t: "leader" };
    case "signal":
      return topic.success ? { t: "signal", topic: topic.data } : undefined;
    case "connected":
      return typeof message["value"] === "boolean" ? { t: "connected", value: message["value"] } : undefined;
    case "catchup":
      return { t: "catchup" };
    default:
      return undefined;
  }
};

export const createRealtimeClient = (options: RealtimeClientOptions): RealtimeClient => {
  const random = options.random ?? Math.random;
  const subscriptions = new Map<Handler, readonly RealtimeTopic[]>();
  const connectionListeners = new Set<(connected: boolean) => void>();
  const pendingTopics = new Map<RealtimeTopic, ReturnType<typeof setTimeout>>();
  let connected = false;
  let stopped = false;
  /** Set up on the first subscription, when the signed-in person is known. */
  let engine: { localTopicsChanged(): void; stop(): void } | undefined;

  const localTopics = (): RealtimeTopic[] => [...new Set([...subscriptions.values()].flat())].sort();

  const setConnected = (value: boolean) => {
    if (connected === value) return;
    connected = value;
    connectionListeners.forEach((listener) => listener(value));
  };

  const runHandlers = (topic: RealtimeTopic | undefined) => {
    for (const [handler, topics] of subscriptions) {
      if (topic === undefined || topics.includes(topic)) handler();
    }
  };

  const onSignal = (topic: RealtimeTopic) => {
    if (!localTopics().includes(topic) || pendingTopics.has(topic)) return;
    pendingTopics.set(
      topic,
      setTimeout(() => {
        pendingTopics.delete(topic);
        runHandlers(topic);
      }, Math.floor(random() * REALTIME_REFETCH_JITTER_MS))
    );
  };

  /** This tab holds its own socket. */
  const ownSocket = (clientId: string) => {
    const socket = createSocket(options, clientId, {
      topics: localTopics,
      onSignal,
      onConnected: setConnected,
      onReconnected: () => runHandlers(undefined)
    });
    return { localTopicsChanged: () => socket.topicsChanged(), stop: () => socket.stop() };
  };

  /** The person's tabs share one socket, held by the elected leader. */
  const sharedAcrossTabs = (
    identity: string,
    coordination: Exclude<RealtimeClientOptions["coordination"], false | undefined>
  ) => {
    const tabId = randomId(random);
    const name = `federis-realtime:${identity}`;
    const channel = coordination.createChannel(name);
    const followerTopics = new Map<string, RealtimeTopic[]>();
    const abort = new AbortController();
    let leaderSocket: ReturnType<typeof createSocket> | undefined;
    let releaseLeadership: (() => void) | undefined;
    let announceTimer: ReturnType<typeof setTimeout> | undefined;

    const allTopics = (): RealtimeTopic[] =>
      [...new Set([...localTopics(), ...[...followerTopics.values()].flat()])].sort();

    const post = (message: TabMessage) => channel.postMessage(message);

    /** A follower tells the leader what this tab shows. */
    const announce = () => {
      if (leaderSocket || announceTimer) return;
      announceTimer = setTimeout(() => {
        announceTimer = undefined;
        if (!leaderSocket) post({ t: "topics", tabId, topics: localTopics() });
      }, SUBSCRIBE_DEBOUNCE_MS);
    };

    channel.onmessage = (event) => {
      const message = asTabMessage(event.data);
      if (!message) return;
      if (leaderSocket) {
        if (message.t === "topics") {
          if (message.topics.length > 0) followerTopics.set(message.tabId, message.topics);
          else followerTopics.delete(message.tabId);
          leaderSocket.topicsChanged();
          post({ t: "connected", value: connected });
        } else if (message.t === "bye") {
          followerTopics.delete(message.tabId);
          leaderSocket.topicsChanged();
        }
        return;
      }
      if (message.t === "leader") announce();
      else if (message.t === "signal") onSignal(message.topic);
      else if (message.t === "connected") setConnected(message.value);
      else if (message.t === "catchup") runHandlers(undefined);
    };

    // Waits for leadership, then holds it (and the socket) until this page
    // goes or stops; the browser hands the lock to the next tab at once.
    void coordination.locks
      .request(name, { signal: abort.signal }, async () => {
        if (stopped) return;
        const browserClientId = storedId(
          options.browserStorage ?? storageOf("localStorage"),
          `federis.realtime.client.${identity}`,
          random
        );
        leaderSocket = createSocket(options, browserClientId, {
          topics: allTopics,
          onSignal: (topic) => {
            onSignal(topic);
            post({ t: "signal", topic });
          },
          onConnected: (value) => {
            setConnected(value);
            post({ t: "connected", value });
          },
          onReconnected: () => {
            runHandlers(undefined);
            post({ t: "catchup" });
          }
        });
        // The other tabs say what they show.
        post({ t: "leader" });
        leaderSocket.topicsChanged();
        await new Promise<void>((resolve) => {
          releaseLeadership = resolve;
        });
        leaderSocket.stop();
        leaderSocket = undefined;
      })
      .catch(() => undefined);

    const leave = () => post({ t: "bye", tabId });
    globalThis.addEventListener?.("pagehide", leave);

    return {
      localTopicsChanged: () => (leaderSocket ? leaderSocket.topicsChanged() : announce()),
      stop: () => {
        globalThis.removeEventListener?.("pagehide", leave);
        if (announceTimer) clearTimeout(announceTimer);
        if (!leaderSocket) leave();
        abort.abort();
        releaseLeadership?.();
        channel.close();
      }
    };
  };

  const start = () => {
    const coordination = options.coordination ?? browserCoordination();
    const identity = options.getIdentity?.();
    if (coordination && identity) return sharedAcrossTabs(identity, coordination);
    return ownSocket(storedId(options.tabStorage ?? storageOf("sessionStorage"), "federis.realtime.tab-client", random));
  };

  return {
    subscribe(topics, handler) {
      subscriptions.set(handler, topics);
      if (!stopped) {
        engine ??= start();
        engine.localTopicsChanged();
      }
      return () => {
        subscriptions.delete(handler);
        engine?.localTopicsChanged();
      };
    },
    isConnected: () => connected,
    onConnectionChange(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    stop() {
      stopped = true;
      pendingTopics.forEach((timer) => clearTimeout(timer));
      pendingTopics.clear();
      engine?.stop();
      engine = undefined;
      setConnected(false);
    }
  };
};

const SHARED_KEY = Symbol.for("federis.realtime-client");
type SharedHolder = { [SHARED_KEY]?: RealtimeClient };

/**
 * The page's one realtime client: the admin console and the chat it embeds,
 * and every remount of either (React's double effects, hot reloads), share
 * it instead of opening sockets of their own. The first caller's options
 * are used (every caller's token source reads the same signed-in session).
 */
export const sharedRealtimeClient = (options: RealtimeClientOptions): RealtimeClient => {
  const holder = globalThis as SharedHolder;
  holder[SHARED_KEY] ??= createRealtimeClient(options);
  return holder[SHARED_KEY]!;
};

/** Stops and forgets the page's client (sign-out). */
export const stopSharedRealtimeClient = (): void => {
  const holder = globalThis as SharedHolder;
  holder[SHARED_KEY]?.stop();
  delete holder[SHARED_KEY];
};
