/**
 * Push bus for "a model-build operation changed" signals — the backing
 * mechanism for GET /api/admin/model-build-requests/notifications/stream
 * (model-builds.ts), which replaced the admin console's previous approach
 * of polling GET .../notifications every 10 seconds from every open
 * session regardless of role or relevance.
 *
 * Deliberately carries NO notification content itself — a signal only
 * says "something changed for tenant X." Each connected SSE stream reacts
 * by recomputing its OWN personalized notification list via the exact
 * same computeModelBuildNotifications() function the (still-present, kept
 * for compatibility) polling GET endpoint uses — so there is exactly one
 * place that decides what counts as a notification for a given
 * principal, not two implementations that can silently drift apart, and
 * so nothing ever trusts notification *content* carried over the bus
 * itself. This is also why channels are scoped per-tenant rather than
 * per-user even though delivery ends up fully user-scoped in practice:
 * routing a bare "something changed" ping to every session in a tenant,
 * then having each session recompute its own view locally from its own
 * server-verified principal, means there is no code path — a forged
 * payload, a routing bug, a compromised Redis key — through which one
 * user's session could ever end up displaying another user's
 * notification content. A literal per-user channel would need the
 * publish-time code to independently re-derive "who is this relevant
 * to," duplicating (and risking silently diverging from)
 * computeModelBuildNotifications' own role/ownership logic, for a
 * feature that's already cheap enough to recompute on every signal (one
 * listOperations() call, no external calls, no heavy computation).
 *
 * Three implementations, selected the same way every other dual/multi-
 * mode piece of this codebase already is (see model-builds.ts's own
 * repository selection: `app.pg?.pool ? new
 * PostgresDurableRecordRepository(...) : undefined`), in this order of
 * preference:
 *
 *  1. RedisModelBuildNotificationBus (FEDERIS_NOTIFICATIONS_REDIS_URL
 *     configured): Redis Pub/Sub, using the `redis` package already a
 *     first-class dependency here (semantic-cache.ts, rate-limiter.ts).
 *     The standard, expected mechanism for this pattern — a shared event-
 *     distribution layer external to any one instance, so a mutation
 *     handled by pod A reaches an SSE connection held open by pod B, C,
 *     ... regardless of which pod happens to serve either request.
 *
 *  2. PostgresModelBuildNotificationBus (no Redis configured, but
 *     Postgres is): LISTEN/NOTIFY, kept as a real fallback rather than
 *     removed — not every deployment of this app will have Redis
 *     available, and this still solves the identical cross-pod problem
 *     using infrastructure that's already mandatory in that mode.
 *
 *  3. InProcessModelBuildNotificationBus (neither configured — local-
 *     demo/file-backed mode): a plain in-process EventEmitter. Correct
 *     as long as there's exactly one process, which is the only case
 *     this mode ever runs in.
 *
 * Multi-instance correctness is not hypothetical here: the primary AKS cluster's
 * federis-api deployment is currently pinned to replicas: 1 only by
 * accident (a deployment overlay pins it — missing KEDA CRDs + a ReadWriteOnce PVC conflict, with an
 * explicit note to revert to 2 once both are fixed). A broadcaster that
 * only works within one process would work today and silently stop
 * delivering cross-pod notifications the moment that's fixed.
 */
import { EventEmitter } from "node:events";

import { RealtimeTopicSchema, type RealtimeTopic } from "@federis/contracts";
import type { Pool, PoolClient } from "pg";
import { createClient, type RedisClientType } from "redis";
import type { FastifyBaseLogger } from "fastify";

/**
 * Since the realtime WebSocket (routes/realtime.ts) the same bus carries
 * every kind of change, as a topic (@federis/contracts RealtimeTopic); the
 * signal still says only "this kind of thing changed for tenant X".
 */
export interface ModelBuildNotificationBus {
  /** Signals that tenantId's `topic` changed (Model Factory operations when
   * omitted) — every subscriber for that tenant re-reads what it shows.
   * With `userId`, the signal is for that person's consoles only. */
  publish(tenantId: string, topic?: RealtimeTopic, userId?: string): void;
  /** Registers a handler for tenantId's signals; returns an unsubscribe
   * function. */
  subscribe(tenantId: string, onSignal: (topic: RealtimeTopic, userId?: string) => void): () => void;
  close(): Promise<void>;
}

const DEFAULT_TOPIC: RealtimeTopic = "model-builds";

/** A topic received from another process; anything else is ignored. */
const topicOf = (value: unknown): RealtimeTopic | undefined => {
  const parsed = RealtimeTopicSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

/** Postgres NOTIFY payload: the tenant, the topic and the person it is for, if one. */
const encodePgSignal = (tenantId: string, topic: RealtimeTopic, userId?: string): string =>
  JSON.stringify({ tenantId, topic, ...(userId ? { userId } : {}) });
const decodePgSignal = (payload: string): { tenantId: string; topic: RealtimeTopic; userId?: string } | undefined => {
  try {
    const parsed = JSON.parse(payload) as { tenantId?: unknown; topic?: unknown; userId?: unknown };
    const topic = topicOf(parsed.topic);
    if (typeof parsed.tenantId !== "string" || !topic) return undefined;
    return { tenantId: parsed.tenantId, topic, ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}) };
  } catch {
    return undefined;
  }
};

/** Redis message: the topic alone, or with the person it is for. */
const encodeRedisSignal = (topic: RealtimeTopic, userId?: string): string => (userId ? JSON.stringify({ topic, userId }) : topic);
const decodeRedisSignal = (message: string): { topic: RealtimeTopic; userId?: string } => {
  const plain = topicOf(message);
  if (plain) return { topic: plain };
  try {
    const parsed = JSON.parse(message) as { topic?: unknown; userId?: unknown };
    const topic = topicOf(parsed.topic);
    // "1", from before topics, is Model Factory.
    if (!topic) return { topic: DEFAULT_TOPIC };
    return { topic, ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}) };
  } catch {
    return { topic: DEFAULT_TOPIC };
  }
};

const CHANNEL = "federis_model_build_notifications";
/** Redis pub/sub is channel-per-tenant (not one global channel) so a
 * subscriber connection only receives traffic for tenants it actually has
 * local listeners for — see redisChannelFor below. */
const redisChannelFor = (tenantId: string): string => `${CHANNEL}:${tenantId}`;

export class InProcessModelBuildNotificationBus implements ModelBuildNotificationBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Many SSE connections can subscribe to the same tenant at once
    // (several admins, each with several open tabs) — the default
    // 10-listener cap would log a spurious MaxListenersExceededWarning
    // for perfectly normal usage, not an actual leak.
    this.emitter.setMaxListeners(0);
  }

  publish(tenantId: string, topic: RealtimeTopic = DEFAULT_TOPIC, userId?: string): void {
    this.emitter.emit(tenantId, topic, userId);
  }

  subscribe(tenantId: string, onSignal: (topic: RealtimeTopic, userId?: string) => void): () => void {
    this.emitter.on(tenantId, onSignal);
    return () => this.emitter.off(tenantId, onSignal);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class PostgresModelBuildNotificationBus implements ModelBuildNotificationBus {
  private readonly emitter = new EventEmitter();
  private listenClient: PoolClient | null = null;
  private closed = false;

  constructor(
    private readonly pool: Pool,
    private readonly log: FastifyBaseLogger
  ) {
    this.emitter.setMaxListeners(0);
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      const listener = client;
      await listener.query(`LISTEN ${CHANNEL}`);
      if (this.closed) {
        listener.release(true);
        return;
      }
      this.listenClient = listener;
      listener.on("notification", (msg) => {
        const signal = msg.channel === CHANNEL && msg.payload ? decodePgSignal(msg.payload) : undefined;
        if (signal) this.emitter.emit(signal.tenantId, signal.topic, signal.userId);
      });
      // A dropped LISTEN connection (network blip, the pooled connection
      // recycled out from under it) silently stops delivering NOTIFYs
      // forever unless reconnected — exactly the kind of failure that's
      // easy to miss until someone notices the notification stream just
      // quietly stopped updating.
      listener.once("error", (error) => {
        if (this.listenClient !== listener) return; // close() already let it go
        this.log.warn({ error }, "Model-build notification LISTEN connection dropped — reconnecting.");
        this.listenClient = null;
        // Give its place in the pool back; kept, every drop would use up one.
        listener.release(true);
        setTimeout(() => void this.connect(), 2000);
      });
    } catch (error) {
      client?.release(true);
      this.log.warn({ error }, "Failed to establish model-build notification LISTEN connection — retrying.");
      setTimeout(() => void this.connect(), 2000);
    }
  }

  publish(tenantId: string, topic: RealtimeTopic = DEFAULT_TOPIC, userId?: string): void {
    // Any pooled connection can NOTIFY — it doesn't have to be the
    // dedicated LISTEN client above. pg_notify() (not a bare `NOTIFY
    // channel, 'payload'` string) so tenantId is passed as a
    // parameterized value, never interpolated into SQL text.
    void this.pool.query("SELECT pg_notify($1, $2)", [CHANNEL, encodePgSignal(tenantId, topic, userId)]).catch((error) => {
      this.log.warn({ error }, "Failed to publish model-build notification signal.");
    });
  }

  subscribe(tenantId: string, onSignal: (topic: RealtimeTopic, userId?: string) => void): () => void {
    this.emitter.on(tenantId, onSignal);
    return () => this.emitter.off(tenantId, onSignal);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.emitter.removeAllListeners();
    if (this.listenClient) {
      const listener = this.listenClient;
      this.listenClient = null;
      // Closed, not returned: the session is still subscribed to the channel.
      listener.release(true);
    }
  }
}

const REDIS_CONNECT_TIMEOUT_MS = 2000;

export class RedisModelBuildNotificationBus implements ModelBuildNotificationBus {
  private readonly emitter = new EventEmitter();
  private readonly publisher: RedisClientType;
  private readonly subscriber: RedisClientType;
  // Per-tenant ref count of LOCAL (in this process) listeners — used so
  // the shared subscriber connection subscribes to a tenant's Redis
  // channel only while at least one local SSE connection actually cares
  // about it (on the 0→1 transition) and unsubscribes again once none do
  // (1→0), rather than either subscribing to every tenant unconditionally
  // or opening a new Redis subscription per SSE connection — this is the
  // "one shared connection, many local fan-out listeners" shape the
  // requirement to avoid a per-user Redis subscription actually means.
  private readonly localListenerCount = new Map<string, number>();
  private closed = false;

  constructor(redisUrl: string, private readonly log: FastifyBaseLogger) {
    // Pub/Sub needs two separate connections in node-redis: a client that
    // has ever issued SUBSCRIBE enters a dedicated mode and can no longer
    // run ordinary commands (including PUBLISH) on that same connection.
    // `duplicate()` shares the same connection options without a second
    // manual createClient() call to keep in sync.
    this.publisher = createClient({
      url: redisUrl,
      socket: {
        connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        reconnectStrategy: (retries) => Math.min(retries * 200, 5000)
      }
    }) as RedisClientType;
    this.subscriber = this.publisher.duplicate();

    // node-redis emits 'error' on the client itself for connection-level
    // failures; an unhandled one crashes the process. Logged, not
    // swallowed silently — this is the one thing that should be loud, per
    // requirement 4's "handle Redis connection failures gracefully" (own
    // reconnectStrategy above keeps retrying automatically; this is just
    // visibility while that's happening).
    this.publisher.on("error", (error) => {
      this.log.warn({ error }, "Model-build notification Redis publisher connection error.");
    });
    this.subscriber.on("error", (error) => {
      this.log.warn({ error }, "Model-build notification Redis subscriber connection error.");
    });

    void this.connect();
  }

  private async connect(): Promise<void> {
    try {
      await Promise.all([
        this.publisher.isOpen ? Promise.resolve() : this.publisher.connect(),
        this.subscriber.isOpen ? Promise.resolve() : this.subscriber.connect()
      ]);
      // Deliberately NOT re-issuing subscribe() for existing
      // localListenerCount entries here. node-redis already re-establishes
      // every active channel subscription internally after ITS OWN
      // automatic reconnect (triggered by the client's own
      // reconnectStrategy above) — see @redis/client's internal
      // `resubscribe()` on its command queue. Doing it again here raced
      // with subscribe()'s own resubscribe() call for a listener that
      // registers during this same initial-connect window (confirmed by
      // running two real, separate processes against a real local Redis:
      // one mutation was delivered as TWO SSE pushes, from two listener
      // closures both registered against node-redis for the same
      // channel) — this method's only real job is the very first
      // connection; every subscription after that is subscribe()'s
      // responsibility alone.
    } catch (error) {
      this.log.warn({ error }, "Failed to establish model-build notification Redis connection — will keep retrying.");
    }
  }

  private async resubscribe(tenantId: string): Promise<void> {
    try {
      await this.subscriber.subscribe(redisChannelFor(tenantId), (message) => {
        const signal = decodeRedisSignal(message);
        this.emitter.emit(tenantId, signal.topic, signal.userId);
      });
    } catch (error) {
      this.log.warn({ error, tenantId }, "Failed to (re)subscribe to model-build notification Redis channel.");
    }
  }

  publish(tenantId: string, topic: RealtimeTopic = DEFAULT_TOPIC, userId?: string): void {
    // Fail open: the actual business mutation (approve/reject/deploy/...)
    // that triggered this must never fail or block because the real-time
    // notification side-channel happens to be unavailable — the polling
    // GET .../notifications endpoint (kept for compatibility) and the
    // next successful SSE reconnect both still recompute the correct,
    // current state directly from the persisted operations regardless.
    void (async () => {
      try {
        if (!this.publisher.isOpen) await this.publisher.connect();
        // The payload is only the topic — this channel only ever signals
        // "something changed," never notification content (see the module
        // doc-comment on why that's a deliberate security/consistency
        // property, not just a size optimization).
        await this.publisher.publish(redisChannelFor(tenantId), encodeRedisSignal(topic, userId));
      } catch (error) {
        this.log.warn({ error, tenantId }, "Failed to publish model-build notification signal to Redis.");
      }
    })();
  }

  subscribe(tenantId: string, onSignal: (topic: RealtimeTopic, userId?: string) => void): () => void {
    this.emitter.on(tenantId, onSignal);
    const previousCount = this.localListenerCount.get(tenantId) ?? 0;
    this.localListenerCount.set(tenantId, previousCount + 1);
    if (previousCount === 0) void this.resubscribe(tenantId);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return; // guards against a double-call ever double-decrementing the ref count
      unsubscribed = true;
      this.emitter.off(tenantId, onSignal);
      const remaining = (this.localListenerCount.get(tenantId) ?? 1) - 1;
      if (remaining <= 0) {
        this.localListenerCount.delete(tenantId);
        if (this.subscriber.isOpen) {
          void this.subscriber.unsubscribe(redisChannelFor(tenantId)).catch((error) => {
            this.log.warn({ error, tenantId }, "Failed to unsubscribe from model-build notification Redis channel.");
          });
        }
      } else {
        this.localListenerCount.set(tenantId, remaining);
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.emitter.removeAllListeners();
    this.localListenerCount.clear();
    // .disconnect() (immediate socket teardown), not .quit() (graceful —
    // waits for the connection to be ready, then round-trips an actual
    // QUIT command). Confirmed by real testing: when Redis is down and
    // this bus's reconnectStrategy is mid-retry, .quit() waits on that
    // retry loop before it can do anything, stalling app shutdown for as
    // long as Redis stays unreachable. .disconnect() tears the socket
    // down unconditionally regardless of connection state, so shutdown is
    // never held hostage by Redis's own availability.
    await Promise.allSettled([this.subscriber.disconnect(), this.publisher.disconnect()]);
  }
}
