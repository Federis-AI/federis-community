/**
 * API Key Management Routes
 *
 * Endpoints:
 * - POST   /api/auth/api-keys         - Create new API key
 * - GET    /api/auth/api-keys         - List user's API keys
 * - GET    /api/auth/api-keys/:key_id - Get specific API key details
 * - POST   /api/auth/api-keys/:key_id/rotate - Rotate API key
 * - DELETE /api/auth/api-keys/:key_id - Revoke API key
 * - GET    /api/auth/api-keys/stats   - Get usage statistics
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod/v3';
import { isPostgresPoolTimeout } from '../infrastructure/postgres-pool.js';
import { APIKeyManager } from '../middleware/api-key-manager.js';

// ============================================================================
// Schemas
// ============================================================================

const CreateAPIKeySchema = z.object({
  key_name: z.string().min(1).max(100),
  tier: z.enum(['STANDARD', 'PREMIUM', 'ENTERPRISE']),
  scopes: z.array(z.string()).min(1),
  expires_in_days: z.number().int().min(1).max(365).optional(),
  rotation_interval_days: z.number().int().min(7).max(365).optional()
});

const RotateAPIKeySchema = z.object({
  reason: z.string().optional()
});

const RevokeAPIKeySchema = z.object({
  reason: z.string().min(1)
});

const ListAPIKeysQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

type FastifyWithPg = FastifyInstance & {
  pg?: {
    pool?: Pool;
  };
};

const getRequestIdentity = (request: FastifyRequest): {
  userId: string;
  tenantId: string;
  role?: string;
} => {
  const user = request.user;
  return {
    userId: user?.id ?? user?.userId ?? "user-unknown",
    tenantId: user?.tenant_id ?? user?.tenantId ?? "tenant-default",
    ...(user?.user_role ? { role: user.user_role } : {})
  };
};

// ============================================================================
// Routes
// ============================================================================

export default async function apiKeyRoutes(app: FastifyInstance) {
  const db = (app as FastifyWithPg).pg?.pool;
  if (!db) {
    app.log.debug("API key routes were not registered because PostgreSQL is not configured");
    return;
  }

  const keyManager = new APIKeyManager(db);

  /**
   * POST /api/auth/api-keys
   * Create new API key
   */
  app.post('/api/auth/api-keys', async (request: FastifyRequest, reply: FastifyReply) => {
    // Parse and validate request body
    const parseResult = CreateAPIKeySchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Invalid request body',
        details: parseResult.error.errors
      });
    }

    const body = parseResult.data;

    // Get user from JWT (assuming auth middleware attached it)
    const { userId, tenantId } = getRequestIdentity(request);

    try {
      const result = await keyManager.createAPIKey({
        user_id: userId,
        tenant_id: tenantId,
        key_name: body.key_name,
        tier: body.tier,
        scopes: body.scopes,
        expires_in_days: body.expires_in_days,
        rotation_interval_days: body.rotation_interval_days
      });

      return reply.code(201).send({
        key_id: result.key_id,
        api_key: result.api_key, // Only shown once!
        key_prefix: result.key_prefix,
        expires_at: result.expires_at,
        warning: 'Save this API key securely. It will not be shown again.',
        tier: body.tier,
        scopes: body.scopes
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to create API key',
        details: error.message
      });
    }
  });

  /**
   * GET /api/auth/api-keys
   * List user's API keys
   */
  app.get('/api/auth/api-keys', async (request: FastifyRequest, reply: FastifyReply) => {
    const queryResult = ListAPIKeysQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Invalid query parameters',
        details: queryResult.error.errors
      });
    }

    const query = queryResult.data;
    const { userId, tenantId } = getRequestIdentity(request);

    try {
      const keys = await keyManager.listAPIKeys(userId, tenantId);

      // Filter by status if provided
      let filteredKeys = query.status
        ? keys.filter(k => k.status === query.status)
        : keys;

      // Paginate
      const total = filteredKeys.length;
      const paginatedKeys = filteredKeys.slice(query.offset, query.offset + query.limit);

      // Remove sensitive fields
      const safeKeys = paginatedKeys.map(key => ({
        key_id: key.key_id,
        key_name: key.key_name,
        key_prefix: key.key_prefix,
        tier: key.tier,
        status: key.status,
        scopes: key.scopes,
        created_at: key.created_at,
        expires_at: key.expires_at,
        last_used_at: key.last_used_at,
        usage_count: key.usage_count,
        rotation_required: key.rotation_required,
        rotation_due_at: key.rotation_due_at
      }));

      return reply.code(200).send({
        keys: safeKeys,
        total,
        limit: query.limit,
        offset: query.offset
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to list API keys',
        details: error.message
      });
    }
  });

  /**
   * GET /api/auth/api-keys/:key_id
   * Get specific API key details
   */
  app.get('/api/auth/api-keys/:key_id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { key_id } = request.params as { key_id: string };
    const { userId, tenantId } = getRequestIdentity(request);

    try {
      const result = await db.query(
        `SELECT * FROM federis_api_keys
         WHERE key_id = $1 AND user_id = $2 AND tenant_id = $3`,
        [key_id, userId, tenantId]
      );

      if (result.rows.length === 0) {
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: 'API key not found'
        });
      }

      const key = result.rows[0];

      // Get recent audit events
      const auditResult = await db.query(
        `SELECT event_type, event_details, event_timestamp
         FROM federis_api_key_audit_log
         WHERE key_id = $1
         ORDER BY event_timestamp DESC
         LIMIT 10`,
        [key_id]
      );

      return reply.code(200).send({
        key_id: key.key_id,
        key_name: key.key_name,
        key_prefix: key.key_prefix,
        tier: key.tier,
        status: key.status,
        scopes: key.scopes,
        created_at: key.created_at,
        expires_at: key.expires_at,
        last_used_at: key.last_used_at,
        usage_count: key.usage_count,
        rotation_required: key.rotation_required,
        rotation_due_at: key.rotation_due_at,
        revoked_at: key.revoked_at,
        revoked_reason: key.revoked_reason,
        recent_events: auditResult.rows
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to get API key details',
        details: error.message
      });
    }
  });

  /**
   * POST /api/auth/api-keys/:key_id/rotate
   * Rotate API key
   */
  app.post('/api/auth/api-keys/:key_id/rotate', async (request: FastifyRequest, reply: FastifyReply) => {
    const { key_id } = request.params as { key_id: string };
    const parseResult = RotateAPIKeySchema.safeParse(request.body || {});
    if (!parseResult.success) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Invalid request body',
        details: parseResult.error.errors
      });
    }

    const body = parseResult.data;
    const { userId } = getRequestIdentity(request);

    try {
      const result = await keyManager.rotateAPIKey({
        key_id,
        user_id: userId,
        reason: body.reason
      });

      return reply.code(200).send({
        message: 'API key rotated successfully',
        old_key_id: result.old_key_id,
        new_key_id: result.new_key_id,
        new_api_key: result.new_api_key, // Only shown once!
        new_key_prefix: result.new_key_prefix,
        warning: 'Save the new API key securely. It will not be shown again. Update your applications to use the new key.'
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to rotate API key',
        details: error.message
      });
    }
  });

  /**
   * DELETE /api/auth/api-keys/:key_id
   * Revoke API key
   */
  app.delete('/api/auth/api-keys/:key_id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { key_id } = request.params as { key_id: string };
    const parseResult = RevokeAPIKeySchema.safeParse(request.body || {});
    if (!parseResult.success) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Reason required for revocation',
        details: parseResult.error.errors
      });
    }

    const body = parseResult.data;
    const { userId } = getRequestIdentity(request);

    try {
      await keyManager.revokeAPIKey({
        key_id,
        user_id: userId,
        reason: body.reason
      });

      return reply.code(200).send({
        message: 'API key revoked successfully',
        key_id,
        revoked_at: new Date().toISOString()
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to revoke API key',
        details: error.message
      });
    }
  });

  /**
   * GET /api/auth/api-keys/stats
   * Get API key usage statistics
   */
  app.get('/api/auth/api-keys/stats', async (request: FastifyRequest, reply: FastifyReply) => {
    const { userId } = getRequestIdentity(request);
    const { days = 30 } = request.query as { days?: number };

    try {
      const result = await db.query(
        `SELECT * FROM get_key_usage_stats($1, $2)`,
        [userId, days]
      );

      return reply.code(200).send({
        stats: result.rows,
        period_days: days
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to get usage statistics',
        details: error.message
      });
    }
  });

  /**
   * GET /api/auth/api-keys/security-events
   * Get security events (admin only)
   */
  app.get('/api/auth/api-keys/security-events', async (request: FastifyRequest, reply: FastifyReply) => {
    const { role: userRole } = getRequestIdentity(request);
    if (!userRole || !['platform-admin', 'security-admin'].includes(userRole)) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Admin access required'
      });
    }

    const { days = 7 } = request.query as { days?: number };

    try {
      const result = await db.query(
        `SELECT * FROM get_security_events_summary($1)`,
        [days]
      );

      return reply.code(200).send({
        summary: result.rows,
        period_days: days
      });
    } catch (error: any) {
      if (isPostgresPoolTimeout(error)) throw error;
      return reply.code(500).send({
        error: 'INTERNAL_ERROR',
        message: 'Failed to get security events',
        details: error.message
      });
    }
  });
}
