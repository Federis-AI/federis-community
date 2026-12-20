import type { FastifyRequest, FastifyReply } from "fastify";
import { createClient, type RedisClientType } from "redis";

/**
 * Rate limit tier for different user types
 */
export type RateLimitTier = "anonymous" | "standard" | "premium" | "enterprise";

/**
 * Result of a rate limit check
 */
export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number; // Unix timestamp in seconds
  retryAfter: number; // Seconds until limit resets
}

/**
 * Configuration for rate limiter
 */
export interface RateLimiterConfig {
  anonymous: number;
  standard: number;
  premium: number;
  enterprise: number;
  windowMs: number; // Default window duration in milliseconds
  cleanupIntervalMs: number; // How often to cleanup expired entries (in-memory store only)
}

/**
 * Options for constructing a RateLimiter beyond the per-tier limits.
 */
export interface RateLimiterOptions extends Partial<RateLimiterConfig> {
  /** Redis connection string. When set, counters are stored in Redis so all
   * replicas of this service share the same rate-limit state. When unset,
   * falls back to a per-process in-memory store (fine for a single replica,
   * silently wrong — each pod enforces its own limit independently — with
   * more than one). */
  redisUrl?: string;
  /** Reuse an already-connected Redis client instead of creating a new one. */
  redisClient?: RedisClientType;
  /** Prefix applied to every Redis key this limiter writes, so multiple
   * independently-configured limiters (e.g. a stricter one for admin
   * routes) sharing the same Redis instance don't collide. */
  keyPrefix?: string;
  /** Called when the backing store throws (e.g. Redis unreachable). The
   * limiter fails OPEN on store errors — an infra hiccup on the rate
   * limiter should not take down the API — but callers get a chance to
   * observe/alert on it. */
  onStoreError?: (error: unknown, key: string) => void;
}

/**
 * Default rate limits (requests per minute)
 */
const DEFAULT_CONFIG: RateLimiterConfig = {
  anonymous: parseInt(process.env.RATE_LIMIT_ANON ?? "10", 10),
  standard: parseInt(process.env.RATE_LIMIT_STANDARD ?? "100", 10),
  premium: parseInt(process.env.RATE_LIMIT_PREMIUM ?? "1000", 10),
  enterprise: parseInt(process.env.RATE_LIMIT_ENTERPRISE ?? "10000", 10),
  windowMs: 60000, // 1 minute
  cleanupIntervalMs: 60000 // Cleanup every minute
};

/**
 * A counter store a RateLimiter delegates to. `increment` must be atomic —
 * concurrent callers incrementing the same key must never both observe the
 * same pre-increment count.
 */
interface RateLimiterStore {
  /** Increments the fixed-window counter for `key`, starting a new
   * `windowMs`-long window if none is active, and returns the post-increment
   * count plus how many ms remain in the current window. */
  increment(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
  /** Reads the current window's count without incrementing it. Returns null
   * if there's no active window for `key`. */
  peek(key: string): Promise<{ count: number; ttlMs: number } | null>;
  /** Clears any active window for `key`. */
  reset(key: string): Promise<void>;
  /** Number of keys currently tracked, or null when not cheaply knowable
   * (Redis: would require a SCAN). Used for `getStats()` only. */
  size(): Promise<number | null>;
  /** Releases any resources (timers, connections) held by the store. */
  close(): Promise<void>;
}

/**
 * In-memory fixed-window store — a `Map` on this process's heap. Not shared
 * across replicas and doesn't survive a restart, which is fine for a single
 * instance and is also the fallback when no Redis URL is configured (local
 * dev, tests).
 */
class InMemoryRateLimiterStore implements RateLimiterStore {
  private readonly store = new Map<string, { count: number; firstRequestAt: number; windowMs: number }>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(private readonly cleanupIntervalMs: number) {
    this.startCleanup();
  }

  async increment(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }> {
    const now = Date.now();
    let entry = this.store.get(key);

    if (!entry || now - entry.firstRequestAt >= entry.windowMs) {
      entry = { count: 1, firstRequestAt: now, windowMs };
      this.store.set(key, entry);
      return { count: 1, ttlMs: windowMs };
    }

    entry.count += 1;
    this.store.set(key, entry);
    return { count: entry.count, ttlMs: entry.windowMs - (now - entry.firstRequestAt) };
  }

  async peek(key: string): Promise<{ count: number; ttlMs: number } | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    const now = Date.now();
    const elapsed = now - entry.firstRequestAt;
    if (elapsed >= entry.windowMs) return null;

    return { count: entry.count, ttlMs: entry.windowMs - elapsed };
  }

  async reset(key: string): Promise<void> {
    this.store.delete(key);
  }

  async size(): Promise<number> {
    return this.store.size;
  }

  private startCleanup(): void {
    this.cleanupTimer = setInterval(() => this.cleanup(), this.cleanupIntervalMs);
    // Prevent the timer from keeping the process alive
    this.cleanupTimer.unref();
  }

  private cleanup(): void {
    const now = Date.now();
    const keysToDelete: string[] = [];

    for (const [key, entry] of this.store.entries()) {
      if (now - entry.firstRequestAt >= entry.windowMs) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      this.store.delete(key);
    }

    if (process.env.NODE_ENV === "development" && keysToDelete.length > 0) {
      console.log(
        `[RateLimiter] Cleaned up ${keysToDelete.length} expired entries. ` +
        `Active entries: ${this.store.size}`
      );
    }
  }

  async close(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.store.clear();
  }
}

// Every Redis store operation (connect + command) must resolve or reject
// within this bound, so a down/unreachable Redis fails RateLimiter.check()
// fast instead of hanging the request — see RedisRateLimiterStore.withTimeout.
const RATE_LIMIT_REDIS_TIMEOUT_MS = 750;

// Atomic fixed-window increment: bump the counter, and on the very first
// increment in a window, set its expiry. Single round trip, no race between
// separate INCR/PEXPIRE calls under concurrent requests for the same key.
const INCREMENT_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return {current, ttl}
`;

/**
 * Redis-backed fixed-window store — shared across every replica of this
 * service, so a client can't get N times its intended limit by spreading
 * requests across N pods.
 */
class RedisRateLimiterStore implements RateLimiterStore {
  private readonly client: RedisClientType;
  private readonly ownsClient: boolean;

  constructor(
    options: { redisUrl?: string; redisClient?: RedisClientType },
    private readonly keyPrefix: string
  ) {
    if (options.redisClient) {
      this.client = options.redisClient;
      this.ownsClient = false;
    } else {
      if (!options.redisUrl) {
        throw new Error("RedisRateLimiterStore requires redisUrl or redisClient");
      }
      this.client = createClient({
        url: options.redisUrl,
        socket: {
          // node-redis's default reconnect strategy retries forever with
          // backoff — including on the very first connect() call, which
          // means a down Redis would hang every check() indefinitely
          // (worse than failing open) rather than rejecting. Cap it so a
          // connect attempt fails fast and the RateLimiter.check() fail-open
          // path actually gets a chance to run.
          connectTimeout: RATE_LIMIT_REDIS_TIMEOUT_MS,
          reconnectStrategy: (retries) => (retries > 2 ? new Error("Redis unavailable — giving up reconnecting") : Math.min(retries * 50, 200))
        }
      }) as RedisClientType;
      this.ownsClient = true;
    }

    // Also register an error listener so a connection-level error event
    // does not crash the process — callers observe failures through the
    // increment()/peek() promises (via the timeout race below) instead.
    this.client.on("error", () => undefined);
  }

  private async connectIfNeeded(): Promise<void> {
    if (!this.client.isOpen) {
      await this.client.connect();
    }
  }

  private prefixed(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  // Belt-and-suspenders against the client hanging for any reason beyond
  // the connectTimeout above (e.g. a command sent on a half-open socket) —
  // every store operation is bounded so RateLimiter.check() can never block
  // a request indefinitely waiting on Redis.
  private withTimeout<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([
      operation,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Redis rate-limit store timed out after ${RATE_LIMIT_REDIS_TIMEOUT_MS}ms`)),
          RATE_LIMIT_REDIS_TIMEOUT_MS
        )
      )
    ]);
  }

  async increment(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }> {
    return this.withTimeout(this.incrementUnbounded(key, windowMs));
  }

  private async incrementUnbounded(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }> {
    await this.connectIfNeeded();
    const result = (await this.client.eval(INCREMENT_SCRIPT, {
      keys: [this.prefixed(key)],
      arguments: [String(windowMs)]
    })) as [number, number];
    const [count, ttlMs] = result;
    // A just-expired key can report a negative PTTL for one tick; treat it
    // as a fresh full window rather than propagating a nonsensical ttl.
    return { count, ttlMs: ttlMs >= 0 ? ttlMs : windowMs };
  }

  async peek(key: string): Promise<{ count: number; ttlMs: number } | null> {
    return this.withTimeout(this.peekUnbounded(key));
  }

  private async peekUnbounded(key: string): Promise<{ count: number; ttlMs: number } | null> {
    await this.connectIfNeeded();
    const redisKey = this.prefixed(key);
    const [value, ttlMs] = await Promise.all([
      this.client.get(redisKey),
      this.client.pTTL(redisKey)
    ]);
    if (value === null || ttlMs < 0) return null;
    return { count: Number(value), ttlMs };
  }

  async reset(key: string): Promise<void> {
    return this.withTimeout(this.resetUnbounded(key));
  }

  private async resetUnbounded(key: string): Promise<void> {
    await this.connectIfNeeded();
    await this.client.del(this.prefixed(key));
  }

  async size(): Promise<null> {
    // Not cheaply knowable without a SCAN across the whole keyspace; only
    // used for informational stats, so we don't pay that cost.
    return null;
  }

  async close(): Promise<void> {
    if (this.ownsClient && this.client.isOpen) {
      try {
        await this.withTimeout(this.client.quit());
      } catch {
        // quit() can hang/fail the same way any other command can if Redis
        // is unreachable; force-disconnect rather than let app shutdown
        // block on it indefinitely.
        await this.client.disconnect().catch(() => undefined);
      }
    }
  }
}

/**
 * Fixed-window rate limiter. Backed by Redis when `redisUrl`/`redisClient`
 * is supplied (shared across every replica of this service); falls back to
 * an in-memory store otherwise (single-process only — fine for one replica,
 * a gap with more than one).
 *
 * Originally an in-memory-only implementation; consolidated with the
 * previously-separate inline rate limiters in app.ts (IP+URL sliding
 * window, per-user RPM fallback) so there's one rate-limiting engine
 * instead of two. See RATE_LIMITER_KEYS below for the key shapes those two
 * checks use.
 */
export class RateLimiter {
  private readonly store: RateLimiterStore;
  private readonly config: RateLimiterConfig;
  private readonly onStoreError?: (error: unknown, key: string) => void;

  constructor(options?: RateLimiterOptions) {
    const { redisUrl, redisClient, keyPrefix, onStoreError, ...tierConfig } = options ?? {};
    this.config = { ...DEFAULT_CONFIG, ...tierConfig };
    this.onStoreError = onStoreError;

    this.store =
      redisUrl || redisClient
        ? new RedisRateLimiterStore({ redisUrl, redisClient }, keyPrefix ?? "federis:ratelimit:")
        : new InMemoryRateLimiterStore(this.config.cleanupIntervalMs);
  }

  /**
   * Check if a request is within rate limits using a fixed-window algorithm.
   *
   * @param key - Unique identifier for the rate limit bucket (IP, user ID, or a compound key — see RATE_LIMIT_KEYS)
   * @param limit - Maximum requests allowed in the window
   * @param windowMs - Window duration for this check; defaults to the limiter's configured windowMs
   * @returns Rate limit result with allowed status and headers
   */
  async check(key: string, limit: number, windowMs: number = this.config.windowMs): Promise<RateLimitResult> {
    const now = Date.now();

    let count: number;
    let ttlMs: number;
    try {
      ({ count, ttlMs } = await this.store.increment(key, windowMs));
    } catch (error) {
      // The store (Redis) is unreachable. Rate limiting is best-effort abuse
      // protection, not a correctness-critical decision — failing closed
      // here would mean a Redis blip takes the whole API down with it, which
      // is worse than temporarily not rate-limiting. Fail open and let the
      // caller observe/alert on it instead.
      this.onStoreError?.(error, key);
      return {
        allowed: true,
        limit,
        remaining: limit,
        resetAt: Math.floor((now + windowMs) / 1000),
        retryAfter: 0
      };
    }

    const resetAt = Math.floor((now + ttlMs) / 1000);
    const exceeded = count > limit;
    const remaining = Math.max(0, limit - count);
    const retryAfter = exceeded ? Math.ceil(ttlMs / 1000) : 0;

    return { allowed: !exceeded, limit, remaining, resetAt, retryAfter };
  }

  /**
   * Manually reset rate limit for a specific key
   * Useful for testing or administrative actions
   */
  reset(key: string): void {
    void this.store.reset(key);
  }

  /**
   * Get current usage for a key without incrementing
   */
  async getUsage(key: string): Promise<{ count: number; resetAt: number } | null> {
    const entry = await this.store.peek(key);
    if (!entry) return null;
    return { count: entry.count, resetAt: Math.floor((Date.now() + entry.ttlMs) / 1000) };
  }

  /**
   * Stop the cleanup timer / close the store connection.
   * Should be called when shutting down the application.
   */
  async close(): Promise<void> {
    await this.store.close();
  }

  /** Synchronous alias for close(), kept for existing call sites/tests that
   * don't await teardown (in-memory store only needs to clear a timer and a
   * Map, which is synchronous in practice even though close() is typed
   * async for the Redis case). */
  destroy(): void {
    void this.store.close();
  }

  /**
   * Get statistics about the rate limiter
   */
  async getStats(): Promise<{
    totalKeys: number | null;
    windowMs: number;
    config: RateLimiterConfig;
  }> {
    return {
      totalKeys: await this.store.size(),
      windowMs: this.config.windowMs,
      config: this.config
    };
  }
}

/**
 * Key shapes for the rate-limit checks consolidated into this module.
 * Consolidating app.ts's two previously-inline, leaking in-memory Map
 * checks here — same semantics, but backed by whichever store this
 * RateLimiter instance was constructed with (Redis in production).
 */
export const RATE_LIMIT_KEYS = {
  /** Anonymous/tiered request, scoped globally per IP (used by
   * rateLimiterMiddleware). */
  ip: (ip: string): string => `ip:${ip}`,
  /** Authenticated request, scoped globally per user+tenant (used by
   * rateLimiterMiddleware). */
  user: (userId: string, tenantId?: string): string =>
    tenantId ? `user:${tenantId}:${userId}` : `user:${userId}`,
  /** The sovereign control-plane query-lane limiter — scoped per IP *and*
   * route, so a client's usage of one route doesn't eat into another's
   * budget. Matches the check previously inlined in app.ts's onRequest hook. */
  ipRoute: (ip: string, url: string): string => `ip-route:${ip}:${url}`,
  /** The management API (/api/* outside the query lane) — one shared bucket
   * per IP, since a console page fans out across many routes. */
  ipManagement: (ip: string): string => `ip-mgmt:${ip}`,
  /** The legacy per-user RPM override (`user.rateLimit`) — scoped per user
   * *and* route. Matches the check previously inlined in app.ts's
   * preHandler hook. */
  userRoute: (userId: string, url: string): string => `user-route:${userId}:${url}`
};

/**
 * Extract user tier from request
 * Checks multiple sources in order of priority:
 * 1. request.user.tier (from JWT or session)
 * 2. request.user.subscription_tier
 * 3. request.user.plan
 * 4. Defaults to "standard" if authenticated
 * 5. Defaults to "anonymous" if not authenticated
 */
function getUserTier(request: FastifyRequest): RateLimitTier {
  // Use type assertion since request.user is added via middleware
  const user = (request as any).user;

  if (!user) {
    return "anonymous";
  }

  // Check various possible tier field names
  const tier =
    user.tier ||
    user.subscription_tier ||
    user.subscriptionTier ||
    user.plan;

  if (typeof tier === "string") {
    const normalized = tier.toLowerCase();
    if (normalized === "enterprise") return "enterprise";
    if (normalized === "premium") return "premium";
    if (normalized === "standard") return "standard";
  }

  // Default to standard for authenticated users
  return "standard";
}

/**
 * Get rate limit based on tier
 */
function getRateLimit(tier: RateLimitTier, config: RateLimiterConfig): number {
  return config[tier];
}

/**
 * Generate unique rate limit key for the request
 * - For authenticated users: use user ID and tenant ID
 * - For anonymous users: use IP address
 */
function getRateLimitKey(request: FastifyRequest, tier: RateLimitTier): string {
  if (tier === "anonymous") {
    // Use IP address for anonymous requests
    return RATE_LIMIT_KEYS.ip(request.ip);
  }

  // For authenticated users, combine user ID and tenant ID
  const user = (request as any).user;
  const userId = user?.userId || user?.id || user?.sub;
  const tenantId = user?.tenantId || user?.tenant_id;

  return RATE_LIMIT_KEYS.user(userId, tenantId);
}

/**
 * Check if request should bypass rate limiting
 * - Health and metrics endpoints
 * - Localhost requests
 * - Internal service requests
 */
function shouldBypassRateLimiting(request: FastifyRequest): boolean {
  const url = request.url;

  // Skip monitoring endpoints
  if (url.startsWith("/health") || url.startsWith("/metrics")) {
    return true;
  }

  // Skip localhost ONLY in local-demo mode (in production, sidecar-proxied traffic appears as localhost)
  const config = request.server?.config;
  if (
    (!config || config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo") &&
    (request.ip === "127.0.0.1" || request.ip === "::1" || request.ip === "::ffff:127.0.0.1")
  ) {
    return true;
  }

  return false;
}

/**
 * Create singleton rate limiter instance
 */
let rateLimiterInstance: RateLimiter | null = null;

export function getRateLimiter(options?: RateLimiterOptions): RateLimiter {
  if (!rateLimiterInstance) {
    rateLimiterInstance = new RateLimiter(options);
  }
  return rateLimiterInstance;
}

/**
 * Fastify middleware for rate limiting
 *
 * Usage:
 * ```typescript
 * import { rateLimiterMiddleware } from "./middleware/rate-limiter.js";
 *
 * // Apply globally
 * app.addHook("onRequest", rateLimiterMiddleware);
 *
 * // Or apply to specific routes
 * app.register(async (fastify) => {
 *   fastify.addHook("onRequest", rateLimiterMiddleware);
 *   fastify.post("/api/query", queryHandler);
 * });
 * ```
 */
export const rateLimiterMiddleware = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> => {
  // Check if should bypass rate limiting
  if (shouldBypassRateLimiting(request)) {
    return;
  }

  // Get rate limiter instance
  const rateLimiter = getRateLimiter();
  const config = (await rateLimiter.getStats()).config;

  // Determine tier and key
  const tier = getUserTier(request);
  const key = getRateLimitKey(request, tier);
  const limit = getRateLimit(tier, config);

  // Check rate limit
  const result = await rateLimiter.check(key, limit);

  // Set rate limit headers
  reply.header("X-RateLimit-Limit", limit);
  reply.header("X-RateLimit-Remaining", result.remaining);
  reply.header("X-RateLimit-Reset", result.resetAt);

  // If rate limit exceeded, return 429
  if (!result.allowed) {
    reply.header("Retry-After", result.retryAfter);

    // Increment metrics if available
    const server = request.server as any;
    if (server.platform?.metricsRegistry) {
      server.platform.metricsRegistry.incrementCounter(
        "rate_limit_rejections_total"
      );
    }

    return reply.code(429).send({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Rate limit exceeded. Try again in ${result.retryAfter} seconds`,
      retryAfter: result.retryAfter,
      limit,
      resetAt: result.resetAt
    });
  }
};

/**
 * Create a custom rate limiter middleware with specific configuration
 *
 * @param config - Custom rate limiter configuration
 * @returns Fastify middleware function
 *
 * @example
 * ```typescript
 * // Create a stricter rate limiter for sensitive endpoints
 * const strictRateLimiter = createRateLimiterMiddleware({
 *   anonymous: 5,
 *   standard: 20,
 *   premium: 100,
 *   enterprise: 500
 * });
 *
 * app.post("/api/admin/users", {
 *   onRequest: [authenticate, strictRateLimiter]
 * }, handler);
 * ```
 */
export function createRateLimiterMiddleware(
  options: RateLimiterOptions
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const customLimiter = new RateLimiter(options);

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (shouldBypassRateLimiting(request)) {
      return;
    }

    const tier = getUserTier(request);
    const key = getRateLimitKey(request, tier);
    const limit = getRateLimit(tier, (await customLimiter.getStats()).config);

    const result = await customLimiter.check(key, limit);

    reply.header("X-RateLimit-Limit", limit);
    reply.header("X-RateLimit-Remaining", result.remaining);
    reply.header("X-RateLimit-Reset", result.resetAt);

    if (!result.allowed) {
      reply.header("Retry-After", result.retryAfter);

      const server = request.server as any;
      if (server.platform?.metricsRegistry) {
        server.platform.metricsRegistry.incrementCounter(
          "rate_limit_rejections_total"
        );
      }

      return reply.code(429).send({
        statusCode: 429,
        error: "Too Many Requests",
        message: `Rate limit exceeded. Try again in ${result.retryAfter} seconds`,
        retryAfter: result.retryAfter,
        limit,
        resetAt: result.resetAt
      });
    }
  };
}

/**
 * Graceful shutdown - cleanup rate limiter resources
 */
export function shutdownRateLimiter(): void {
  if (rateLimiterInstance) {
    rateLimiterInstance.destroy();
    rateLimiterInstance = null;
  }
}
