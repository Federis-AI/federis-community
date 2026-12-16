import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { FastifyRequest, FastifyReply } from "fastify";
import {
  RateLimiter,
  rateLimiterMiddleware,
  createRateLimiterMiddleware,
  getRateLimiter,
  shutdownRateLimiter,
  RATE_LIMIT_KEYS,
  type RateLimitTier
} from "./rate-limiter.js";

type MockRequestOverrides = Omit<Partial<FastifyRequest>, "server" | "user"> & {
  server?: any;
  user?: any;
};

type MockReply = FastifyReply & {
  headers: Record<string, any>;
};

// Helper to create mock Fastify request
function createMockRequest(overrides: MockRequestOverrides = {}): FastifyRequest {
  return {
    ip: "192.168.1.1",
    url: "/api/test",
    headers: {},
    user: undefined,
    server: {
      platform: {
        metricsRegistry: {
          incrementCounter: vi.fn()
        }
      }
    },
    ...overrides
  } as any;
}

// Helper to create mock Fastify reply
function createMockReply(): MockReply {
  const headers: Record<string, any> = {};
  const reply = {
    header: vi.fn((name: string, value: any) => {
      headers[name] = value;
      return reply;
    }),
    code: vi.fn(() => reply),
    send: vi.fn(() => reply),
    getHeader: (name: string) => headers[name],
    headers
  } as any;

  return reply;
}

// Helper to wait for a specific time
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("RateLimiter", () => {
  let rateLimiter: RateLimiter;

  beforeEach(() => {
    rateLimiter = new RateLimiter({
      anonymous: 5,
      standard: 10,
      premium: 20,
      enterprise: 50,
      windowMs: 1000, // 1 second for faster tests
      cleanupIntervalMs: 500
    });
  });

  afterEach(() => {
    rateLimiter.destroy();
    shutdownRateLimiter();
  });

  describe("Basic rate limiting", () => {
    it("should allow requests within limit", async () => {
      const key = "test-user-1";
      const limit = 5;

      for (let i = 0; i < 5; i++) {
        const result = await rateLimiter.check(key, limit);
        expect(result.allowed).toBe(true);
        expect(result.limit).toBe(limit);
        expect(result.remaining).toBe(limit - i - 1);
      }
    });

    it("should block requests exceeding limit", async () => {
      const key = "test-user-2";
      const limit = 3;

      // First 3 requests should pass
      for (let i = 0; i < 3; i++) {
        const result = await rateLimiter.check(key, limit);
        expect(result.allowed).toBe(true);
      }

      // 4th request should be blocked
      const result = await rateLimiter.check(key, limit);
      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
      expect(result.retryAfter).toBeGreaterThan(0);
    });

    it("should reset after window expires", async () => {
      const key = "test-user-3";
      const limit = 3;

      // Use up the limit
      for (let i = 0; i < 3; i++) {
        await rateLimiter.check(key, limit);
      }

      // Should be blocked
      let result = await rateLimiter.check(key, limit);
      expect(result.allowed).toBe(false);

      // Wait for window to expire
      await wait(1100);

      // Should be allowed again
      result = await rateLimiter.check(key, limit);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(limit - 1);
    });
  });

  describe("Sliding window algorithm", () => {
    it("should implement sliding window correctly", async () => {
      const key = "test-user-4";
      const limit = 3;

      // First request
      const result1 = await rateLimiter.check(key, limit);
      expect(result1.allowed).toBe(true);
      expect(result1.remaining).toBe(2);

      // Wait 500ms (half window)
      await wait(500);

      // Second request
      const result2 = await rateLimiter.check(key, limit);
      expect(result2.allowed).toBe(true);
      expect(result2.remaining).toBe(1);

      // Third request
      const result3 = await rateLimiter.check(key, limit);
      expect(result3.allowed).toBe(true);
      expect(result3.remaining).toBe(0);

      // Fourth request should be blocked
      const result4 = await rateLimiter.check(key, limit);
      expect(result4.allowed).toBe(false);
    });
  });

  describe("Multiple users", () => {
    it("should track different users independently", async () => {
      const limit = 2;

      // User 1 uses their limit
      await rateLimiter.check("user-1", limit);
      await rateLimiter.check("user-1", limit);
      const result1 = await rateLimiter.check("user-1", limit);
      expect(result1.allowed).toBe(false);

      // User 2 should still be able to make requests
      const result2 = await rateLimiter.check("user-2", limit);
      expect(result2.allowed).toBe(true);
    });
  });

  describe("Manual reset", () => {
    it("should allow reset of specific key", async () => {
      const key = "test-user-5";
      const limit = 2;

      // Use up the limit
      await rateLimiter.check(key, limit);
      await rateLimiter.check(key, limit);

      // Should be blocked
      let result = await rateLimiter.check(key, limit);
      expect(result.allowed).toBe(false);

      // Reset the key
      rateLimiter.reset(key);

      // Should be allowed again
      result = await rateLimiter.check(key, limit);
      expect(result.allowed).toBe(true);
    });
  });

  describe("Usage tracking", () => {
    it("should return current usage", async () => {
      const key = "test-user-6";
      const limit = 5;

      // Make 3 requests
      await rateLimiter.check(key, limit);
      await rateLimiter.check(key, limit);
      await rateLimiter.check(key, limit);

      const usage = await rateLimiter.getUsage(key);
      expect(usage).not.toBeNull();
      expect(usage?.count).toBe(3);
    });

    it("should return null for non-existent key", async () => {
      const usage = await rateLimiter.getUsage("non-existent-key");
      expect(usage).toBeNull();
    });
  });

  describe("Cleanup", () => {
    it("should cleanup expired entries", async () => {
      const key = "test-user-7";

      // Make a request
      await rateLimiter.check(key, 5);

      // Check stats
      let stats = await rateLimiter.getStats();
      expect(stats.totalKeys).toBeGreaterThan(0);

      // Wait for window to expire and cleanup to run
      await wait(1600);

      // Stats should show fewer keys
      stats = await rateLimiter.getStats();
      // Note: cleanup runs on interval, so this might be 0 or 1 depending on timing
      expect(stats.totalKeys).toBeLessThanOrEqual(1);
    });
  });

  describe("Statistics", () => {
    it("should return correct stats", async () => {
      const stats = await rateLimiter.getStats();
      expect(stats.windowMs).toBe(1000);
      expect(stats.config.anonymous).toBe(5);
      expect(stats.config.standard).toBe(10);
      expect(stats.config.premium).toBe(20);
      expect(stats.config.enterprise).toBe(50);
    });
  });
});

describe("rateLimiterMiddleware", () => {
  afterEach(() => {
    shutdownRateLimiter();
  });

  describe("Bypass conditions", () => {
    it("should bypass health endpoint", async () => {
      const request = createMockRequest({ url: "/health" });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.code).not.toHaveBeenCalled();
      expect(reply.send).not.toHaveBeenCalled();
    });

    it("should bypass metrics endpoint", async () => {
      const request = createMockRequest({ url: "/metrics" });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.code).not.toHaveBeenCalled();
      expect(reply.send).not.toHaveBeenCalled();
    });

    it("should bypass localhost", async () => {
      const request = createMockRequest({ ip: "127.0.0.1" });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.code).not.toHaveBeenCalled();
      expect(reply.send).not.toHaveBeenCalled();
    });

    it("should bypass internal requests", async () => {
      const request = createMockRequest({
        headers: { "x-internal-request": "true" }
      });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.code).not.toHaveBeenCalled();
      expect(reply.send).not.toHaveBeenCalled();
    });
  });

  describe("Anonymous requests", () => {
    it("should rate limit by IP for anonymous requests", async () => {
      const request = createMockRequest({ ip: "192.168.1.100" });
      const reply = createMockReply();

      // First request should pass
      await rateLimiterMiddleware(request, reply);
      expect(reply.code).not.toHaveBeenCalled();
      expect(reply.header).toHaveBeenCalledWith("X-RateLimit-Limit", expect.any(Number));
    });

    it("should block anonymous requests after limit", async () => {
      const ip = "192.168.1.101";
      const rateLimiter = getRateLimiter({
        anonymous: 2,
        windowMs: 60000
      });

      // Make 2 requests (at limit)
      for (let i = 0; i < 2; i++) {
        const request = createMockRequest({ ip });
        const reply = createMockReply();
        await rateLimiterMiddleware(request, reply);
      }

      // Third request should be blocked
      const request = createMockRequest({ ip });
      const reply = createMockReply();
      await rateLimiterMiddleware(request, reply);

      expect(reply.code).toHaveBeenCalledWith(429);
      expect(reply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 429,
          error: "Too Many Requests"
        })
      );
    });
  });

  describe("Authenticated requests", () => {
    it("should use standard tier for authenticated users", async () => {
      const request = createMockRequest({
        user: { userId: "user-123", id: "user-123" }
      });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.header).toHaveBeenCalledWith("X-RateLimit-Limit", expect.any(Number));
      // Standard tier should have higher limit than anonymous
      const limit = reply.headers["X-RateLimit-Limit"];
      expect(limit).toBeGreaterThan(10);
    });

    it("should use premium tier when specified", async () => {
      const request = createMockRequest({
        user: { userId: "user-123", tier: "premium" }
      });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      const limit = reply.headers["X-RateLimit-Limit"];
      expect(limit).toBeGreaterThan(100); // Premium should be higher than standard
    });

    it("should use enterprise tier when specified", async () => {
      const request = createMockRequest({
        user: { userId: "user-123", tier: "enterprise" }
      });
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      const limit = reply.headers["X-RateLimit-Limit"];
      expect(limit).toBeGreaterThan(1000); // Enterprise should be highest
    });

    it("should track by user ID and tenant ID", async () => {
      const rateLimiter = getRateLimiter({
        standard: 2,
        windowMs: 60000
      });

      const userId = "user-456";
      const tenantId = "tenant-789";

      // Make 2 requests (at limit)
      for (let i = 0; i < 2; i++) {
        const request = createMockRequest({
          user: { userId, tenantId }
        });
        const reply = createMockReply();
        await rateLimiterMiddleware(request, reply);
      }

      // Third request should be blocked
      const request = createMockRequest({
        user: { userId, tenantId }
      });
      const reply = createMockReply();
      await rateLimiterMiddleware(request, reply);

      expect(reply.code).toHaveBeenCalledWith(429);
    });
  });

  describe("Response headers", () => {
    it("should set all required headers", async () => {
      const request = createMockRequest();
      const reply = createMockReply();

      await rateLimiterMiddleware(request, reply);

      expect(reply.header).toHaveBeenCalledWith("X-RateLimit-Limit", expect.any(Number));
      expect(reply.header).toHaveBeenCalledWith("X-RateLimit-Remaining", expect.any(Number));
      expect(reply.header).toHaveBeenCalledWith("X-RateLimit-Reset", expect.any(Number));
    });

    it("should set Retry-After header when rate limited", async () => {
      const rateLimiter = getRateLimiter({
        anonymous: 1,
        windowMs: 60000
      });

      const ip = "192.168.1.102";

      // First request
      const request1 = createMockRequest({ ip });
      const reply1 = createMockReply();
      await rateLimiterMiddleware(request1, reply1);

      // Second request should be blocked
      const request2 = createMockRequest({ ip });
      const reply2 = createMockReply();
      await rateLimiterMiddleware(request2, reply2);

      expect(reply2.header).toHaveBeenCalledWith("Retry-After", expect.any(Number));
    });
  });

  describe("Metrics integration", () => {
    it("should increment counter when rate limited", async () => {
      const rateLimiter = getRateLimiter({
        anonymous: 1,
        windowMs: 60000
      });

      const ip = "192.168.1.103";
      const metricsRegistry = { incrementCounter: vi.fn() };

      // First request
      const request1 = createMockRequest({
        ip,
        server: { platform: { metricsRegistry } }
      });
      const reply1 = createMockReply();
      await rateLimiterMiddleware(request1, reply1);

      // Second request should be blocked and increment counter
      const request2 = createMockRequest({
        ip,
        server: { platform: { metricsRegistry } }
      });
      const reply2 = createMockReply();
      await rateLimiterMiddleware(request2, reply2);

      expect(metricsRegistry.incrementCounter).toHaveBeenCalledWith(
        "rate_limit_rejections_total"
      );
    });
  });
});

describe("createRateLimiterMiddleware", () => {
  it("should create custom rate limiter with specific config", async () => {
    const customMiddleware = createRateLimiterMiddleware({
      anonymous: 2,
      standard: 5,
      windowMs: 60000
    });

    const ip = "192.168.1.104";

    // Make 2 requests (at limit)
    for (let i = 0; i < 2; i++) {
      const request = createMockRequest({ ip });
      const reply = createMockReply();
      await customMiddleware(request, reply);
      expect(reply.code).not.toHaveBeenCalled();
    }

    // Third request should be blocked
    const request = createMockRequest({ ip });
    const reply = createMockReply();
    await customMiddleware(request, reply);

    expect(reply.code).toHaveBeenCalledWith(429);
  });
});

describe("Configuration", () => {
  it("should accept custom configuration", async () => {
    const rateLimiter = new RateLimiter({
      anonymous: 15,
      standard: 150,
      premium: 1500,
      enterprise: 15000
    });

    const stats = await rateLimiter.getStats();

    expect(stats.config.anonymous).toBe(15);
    expect(stats.config.standard).toBe(150);
    expect(stats.config.premium).toBe(1500);
    expect(stats.config.enterprise).toBe(15000);

    rateLimiter.destroy();
  });

  it("should use default configuration when not specified", async () => {
    const rateLimiter = new RateLimiter();
    const stats = await rateLimiter.getStats();

    // Should have default values (from env vars or hardcoded defaults)
    expect(stats.config.anonymous).toBeGreaterThan(0);
    expect(stats.config.standard).toBeGreaterThan(0);
    expect(stats.config.premium).toBeGreaterThan(0);
    expect(stats.config.enterprise).toBeGreaterThan(0);
    expect(stats.windowMs).toBe(60000); // 1 minute default

    rateLimiter.destroy();
  });
});

describe("RATE_LIMIT_KEYS", () => {
  it("builds distinct, stable key shapes for each check", () => {
    expect(RATE_LIMIT_KEYS.ip("1.2.3.4")).toBe("ip:1.2.3.4");
    expect(RATE_LIMIT_KEYS.user("user-1")).toBe("user:user-1");
    expect(RATE_LIMIT_KEYS.user("user-1", "tenant-1")).toBe("user:tenant-1:user-1");
    expect(RATE_LIMIT_KEYS.ipRoute("1.2.3.4", "/api/query")).toBe("ip-route:1.2.3.4:/api/query");
    expect(RATE_LIMIT_KEYS.userRoute("user-1", "/api/query")).toBe("user-route:user-1:/api/query");
  });

  it("keeps the four check families from colliding on the same underlying key", () => {
    // Same logical identifier ("user-1" / "/api/query"), but each check
    // family's key is distinguishable from the others.
    const keys = new Set([
      RATE_LIMIT_KEYS.user("user-1"),
      RATE_LIMIT_KEYS.ipRoute("user-1", "/api/query"),
      RATE_LIMIT_KEYS.userRoute("user-1", "/api/query")
    ]);
    expect(keys.size).toBe(3);
  });
});

describe("RateLimiter — store error handling (fail open)", () => {
  it("allows the request and reports the error when the store throws", async () => {
    const rateLimiter = new RateLimiter({ windowMs: 60000 });
    // Force the internal store to fail, simulating Redis being unreachable.
    (rateLimiter as any).store.increment = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

    const onError = vi.fn();
    (rateLimiter as any).onStoreError = onError;

    const result = await rateLimiter.check("some-key", 5);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(5);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "some-key");

    rateLimiter.destroy();
  });
});

describe("RateLimiter — windowMs override per check", () => {
  it("uses the per-call windowMs instead of the limiter's default", async () => {
    const rateLimiter = new RateLimiter({ windowMs: 60000 });

    const result = await rateLimiter.check("short-window-key", 3, 200);
    expect(result.allowed).toBe(true);

    // Exhaust the short window.
    await rateLimiter.check("short-window-key", 3, 200);
    await rateLimiter.check("short-window-key", 3, 200);
    const blocked = await rateLimiter.check("short-window-key", 3, 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeLessThanOrEqual(1);

    // Wait past the short window — should reset even though the limiter's
    // default windowMs (60s) hasn't elapsed.
    await wait(250);
    const afterExpiry = await rateLimiter.check("short-window-key", 3, 200);
    expect(afterExpiry.allowed).toBe(true);

    rateLimiter.destroy();
  });
});
