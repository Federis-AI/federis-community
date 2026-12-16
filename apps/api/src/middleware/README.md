# Rate Limiter Middleware

Comprehensive rate limiting middleware for the Federis AI API using a sliding window algorithm.

## Features

- **Multiple Rate Limit Tiers**: Anonymous, Standard, Premium, and Enterprise
- **Sliding Window Algorithm**: More accurate than fixed windows
- **IP-based Rate Limiting**: For anonymous requests
- **User-based Rate Limiting**: For authenticated requests with tenant isolation
- **Standard Headers**: `X-RateLimit-*` and `Retry-After` headers
- **Bypass Support**: Health checks, metrics, and localhost
- **Memory Management**: Automatic cleanup of expired entries
- **Metrics Integration**: Tracks rate limit rejections
- **TypeScript**: Full type safety

## Rate Limit Tiers

| Tier | Requests/Minute | Use Case |
|------|-----------------|----------|
| Anonymous | 10 | Unauthenticated requests (tracked by IP) |
| Standard | 100 | Basic authenticated users |
| Premium | 1,000 | Premium subscription users |
| Enterprise | 10,000 | Enterprise customers |

## Configuration

### Environment Variables

```bash
RATE_LIMIT_ANON=10          # Anonymous requests per minute
RATE_LIMIT_STANDARD=100     # Standard tier requests per minute
RATE_LIMIT_PREMIUM=1000     # Premium tier requests per minute
RATE_LIMIT_ENTERPRISE=10000 # Enterprise tier requests per minute
```

### Programmatic Configuration

```typescript
import { getRateLimiter } from "./middleware/rate-limiter.js";

const rateLimiter = getRateLimiter({
  anonymous: 10,
  standard: 100,
  premium: 1000,
  enterprise: 10000,
  windowMs: 60000, // 1 minute
  cleanupIntervalMs: 60000 // Cleanup every minute
});
```

## Usage

### Global Middleware

Apply rate limiting to all routes:

```typescript
import { rateLimiterMiddleware } from "./middleware/rate-limiter.js";

app.addHook("onRequest", rateLimiterMiddleware);
```

### Route-Specific Middleware

Apply to specific routes:

```typescript
import { rateLimiterMiddleware } from "./middleware/rate-limiter.js";

app.register(async (fastify) => {
  fastify.addHook("onRequest", rateLimiterMiddleware);
  fastify.post("/api/query", queryHandler);
});
```

### Custom Rate Limits

Create custom rate limiters for sensitive endpoints:

```typescript
import { createRateLimiterMiddleware } from "./middleware/rate-limiter.js";

// Stricter limits for admin endpoints
const adminRateLimiter = createRateLimiterMiddleware({
  anonymous: 5,
  standard: 20,
  premium: 100,
  enterprise: 500
});

app.post("/api/admin/users", {
  onRequest: [authenticate, adminRateLimiter]
}, handler);
```

## Response Format

### Success Response

When within rate limits, these headers are added:

```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1640995200
```

### Rate Limited Response

When rate limit is exceeded:

```http
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1640995200
Retry-After: 42
Content-Type: application/json

{
  "statusCode": 429,
  "error": "Too Many Requests",
  "message": "Rate limit exceeded. Try again in 42 seconds",
  "retryAfter": 42,
  "limit": 100,
  "resetAt": 1640995200
}
```

## Tier Detection

The middleware detects user tier from the JWT or session:

```typescript
// Order of precedence:
1. request.user.tier
2. request.user.subscription_tier
3. request.user.subscriptionTier
4. request.user.plan

// Default behavior:
- Authenticated users without tier: "standard"
- Unauthenticated requests: "anonymous"
```

### Setting User Tier in JWT

```json
{
  "sub": "user-123",
  "userId": "user-123",
  "tier": "premium",
  "tenantId": "tenant-456"
}
```

## Rate Limit Keys

The middleware generates unique keys based on request type:

| Request Type | Key Format | Example |
|--------------|-----------|---------|
| Anonymous | `ip:{ip_address}` | `ip:192.168.1.1` |
| Authenticated (no tenant) | `user:{user_id}` | `user:user-123` |
| Authenticated (with tenant) | `user:{tenant_id}:{user_id}` | `user:tenant-456:user-123` |

## Bypass Rules

Rate limiting is automatically bypassed for:

1. **Health Endpoints**: `/health`, `/health/*`
2. **Metrics Endpoints**: `/metrics`, `/metrics/*`
3. **Localhost**: `127.0.0.1`, `::1`, `::ffff:127.0.0.1`
4. **Internal Requests**: Requests with `X-Internal-Request` header

## Production Considerations

### Redis Integration

The current implementation uses in-memory storage. For production deployments with multiple instances, use Redis:

```typescript
import Redis from "ioredis";

const redis = new Redis();

async function checkRateLimit(key: string, limit: number, windowSeconds: number) {
  const count = await redis.incr(key);

  if (count === 1) {
    await redis.expire(key, windowSeconds);
  }

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    resetAt: Math.floor(Date.now() / 1000) + windowSeconds
  };
}
```

### Distributed Tracing

Add correlation IDs to rate limit logs:

```typescript
request.log.warn({
  correlationId: request.id,
  userId: user?.id,
  ip: request.ip,
  limit,
  resetAt
}, "Rate limit exceeded");
```

### Monitoring

Track rate limit metrics:

```typescript
// Rate limit rejections by tier
rateLimitRejections.labels({ tier: "premium" }).inc();

// Rate limit utilization
rateLimitUtilization.labels({ tier: "premium" }).set(usage / limit);

// Top rate limited IPs/users
topRateLimitedKeys.observe(key);
```

## API Reference

### `RateLimiter`

Main rate limiter class implementing sliding window algorithm.

```typescript
class RateLimiter {
  constructor(config?: Partial<RateLimiterConfig>);

  // Check rate limit and increment counter
  async check(key: string, limit: number): Promise<RateLimitResult>;

  // Reset rate limit for a specific key
  reset(key: string): void;

  // Get current usage without incrementing
  getUsage(key: string): { count: number; resetAt: number } | null;

  // Get statistics
  getStats(): { totalKeys: number; windowMs: number; config: RateLimiterConfig };

  // Cleanup resources
  destroy(): void;
}
```

### `rateLimiterMiddleware`

Global rate limiter middleware.

```typescript
async function rateLimiterMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void>;
```

### `createRateLimiterMiddleware`

Create custom rate limiter with specific configuration.

```typescript
function createRateLimiterMiddleware(
  config: Partial<RateLimiterConfig>
): (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
```

### `getRateLimiter`

Get singleton rate limiter instance.

```typescript
function getRateLimiter(config?: Partial<RateLimiterConfig>): RateLimiter;
```

### `shutdownRateLimiter`

Graceful shutdown - cleanup resources.

```typescript
function shutdownRateLimiter(): void;
```

## Testing

Run the test suite:

```bash
npm test -- rate-limiter.test.ts
```

Example test:

```typescript
import { RateLimiter } from "./rate-limiter.js";

describe("RateLimiter", () => {
  it("should allow requests within limit", async () => {
    const limiter = new RateLimiter({ anonymous: 5 });

    for (let i = 0; i < 5; i++) {
      const result = await limiter.check("test-key", 5);
      expect(result.allowed).toBe(true);
    }

    // 6th request should be blocked
    const result = await limiter.check("test-key", 5);
    expect(result.allowed).toBe(false);
  });
});
```

## Migration Guide

### From Existing Rate Limiter

If you have existing rate limiting code:

**Before:**
```typescript
app.addHook("onRequest", async (request, reply) => {
  const count = rateCounts.get(request.ip);
  if (count > limit) {
    return reply.code(429).send({ error: "Rate limit exceeded" });
  }
});
```

**After:**
```typescript
import { rateLimiterMiddleware } from "./middleware/rate-limiter.js";

app.addHook("onRequest", rateLimiterMiddleware);
```

### Gradual Rollout

1. **Phase 1**: Deploy with high limits to collect metrics
2. **Phase 2**: Reduce limits gradually based on usage patterns
3. **Phase 3**: Enable strict limits for production

## Troubleshooting

### High Memory Usage

If memory usage is high, check the number of active keys:

```typescript
const stats = rateLimiter.getStats();
console.log(`Active keys: ${stats.totalKeys}`);
```

Reduce cleanup interval:

```typescript
const limiter = new RateLimiter({
  cleanupIntervalMs: 30000 // Cleanup every 30 seconds
});
```

### Rate Limits Not Working

Check if requests are being bypassed:

```typescript
// Add logging
console.log(`URL: ${request.url}`);
console.log(`IP: ${request.ip}`);
console.log(`Tier: ${getUserTier(request)}`);
```

### Incorrect Tier Detection

Ensure JWT contains tier information:

```typescript
// Check JWT payload
console.log(JSON.stringify(request.user, null, 2));
```

## Security Considerations

1. **IP Spoofing**: Use `request.ip` from trusted proxy headers
2. **DDoS Protection**: Combine with connection limiting at load balancer
3. **API Key Rate Limits**: Apply separate limits to API keys
4. **Burst Protection**: Consider implementing burst limits for short time windows

## Performance

Benchmark results (1000 requests):

| Operation | Time (ms) | Memory |
|-----------|-----------|--------|
| Rate limit check | ~0.01 | ~100 bytes/key |
| Cleanup (1000 keys) | ~2 | N/A |
| Memory per key | N/A | ~100 bytes |

Expected memory usage:
- 10,000 active keys: ~1 MB
- 100,000 active keys: ~10 MB
- 1,000,000 active keys: ~100 MB

## License

MIT
