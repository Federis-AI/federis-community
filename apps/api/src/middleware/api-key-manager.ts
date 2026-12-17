import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual
} from "node:crypto";
import { promisify } from "node:util";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

import { isAutoModel } from "@federis/contracts";

const scrypt = promisify(scryptCallback);
const HASH_VERSION = "scrypt:v1";
const KEY_LENGTH = 32;

export interface APIKey {
  key_id: string;
  user_id: string;
  tenant_id: string;
  key_name: string;
  key_prefix: string;
  key_hash: string;
  tier: "ANONYMOUS" | "STANDARD" | "PREMIUM" | "ENTERPRISE";
  status: "ACTIVE" | "REVOKED" | "EXPIRED";
  scopes: string[];
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  usage_count: number;
  rotation_required: boolean;
  rotation_due_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  metadata: Record<string, unknown>;
}

export interface CreateAPIKeyRequest {
  user_id: string;
  tenant_id: string;
  key_name: string;
  tier: "STANDARD" | "PREMIUM" | "ENTERPRISE";
  scopes: string[];
  expires_in_days?: number;
  rotation_interval_days?: number;
}

export interface RotateAPIKeyRequest {
  key_id: string;
  user_id: string;
  reason?: string;
}

export interface RevokeAPIKeyRequest {
  key_id: string;
  user_id: string;
  reason: string;
}

export interface ValidateAPIKeyResult {
  valid: boolean;
  key?: APIKey;
  error?: string;
  should_rotate?: boolean;
}

export class APIKeyManager {
  constructor(private readonly db: Pool) {}

  private generateAPIKey(tier: string): string {
    return `sk_${tier.toLowerCase()}_${randomBytes(32).toString("hex")}`;
  }

  private getKeyPrefix(apiKey: string): string {
    return apiKey.substring(0, 12);
  }

  private async hashAPIKey(apiKey: string): Promise<string> {
    const salt = randomBytes(16).toString("hex");
    const derived = (await scrypt(apiKey, salt, KEY_LENGTH)) as Buffer;
    return `${HASH_VERSION}:${salt}:${derived.toString("hex")}`;
  }

  private async verifyAPIKey(apiKey: string, storedHash: string): Promise<boolean> {
    const [algorithm, version, salt, digest] = storedHash.split(":");
    if (`${algorithm}:${version}` !== HASH_VERSION || !salt || !digest) {
      return false;
    }

    const expected = Buffer.from(digest, "hex");
    const actual = (await scrypt(apiKey, salt, expected.length)) as Buffer;
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async createAPIKey(request: CreateAPIKeyRequest): Promise<{
    key_id: string;
    api_key: string;
    key_prefix: string;
    expires_at: Date | null;
  }> {
    const apiKey = this.generateAPIKey(request.tier);
    const keyPrefix = this.getKeyPrefix(apiKey);
    const keyHash = await this.hashAPIKey(apiKey);
    const keyId = `key_${randomBytes(16).toString("hex")}`;
    const expiresAt = request.expires_in_days
      ? new Date(Date.now() + request.expires_in_days * 24 * 60 * 60 * 1000)
      : null;
    const rotationDueAt = request.rotation_interval_days
      ? new Date(Date.now() + request.rotation_interval_days * 24 * 60 * 60 * 1000)
      : null;

    await this.db.query(
      `INSERT INTO federis_api_keys (
        key_id, user_id, tenant_id, key_name, key_prefix, key_hash,
        tier, status, scopes, expires_at, rotation_due_at, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, $9, $10, $11)`,
      [
        keyId,
        request.user_id,
        request.tenant_id,
        request.key_name,
        keyPrefix,
        keyHash,
        request.tier,
        request.scopes,
        expiresAt,
        rotationDueAt,
        JSON.stringify({
          hash_algorithm: HASH_VERSION,
          created_via: "api",
          rotation_interval_days: request.rotation_interval_days
        })
      ]
    );

    await this.logKeyEvent(keyId, request.user_id, "KEY_CREATED", {
      key_name: request.key_name,
      tier: request.tier,
      scopes: request.scopes,
      expires_at: expiresAt
    });

    return {
      key_id: keyId,
      api_key: apiKey,
      key_prefix: keyPrefix,
      expires_at: expiresAt
    };
  }

  async validateAPIKey(apiKey: string): Promise<ValidateAPIKeyResult> {
    const keyPrefix = this.getKeyPrefix(apiKey);
    const result = await this.db.query<APIKey>(
      `SELECT * FROM federis_api_keys
       WHERE key_prefix = $1 AND status = 'ACTIVE'`,
      [keyPrefix]
    );

    for (const row of result.rows) {
      if (!(await this.verifyAPIKey(apiKey, row.key_hash))) {
        continue;
      }

      const now = new Date();
      if (row.expires_at && now > new Date(row.expires_at)) {
        await this.db.query(
          `UPDATE federis_api_keys SET status = 'EXPIRED' WHERE key_id = $1`,
          [row.key_id]
        );
        return { valid: false, error: "API key expired" };
      }

      const shouldRotate = Boolean(row.rotation_due_at && now > new Date(row.rotation_due_at));
      await this.db.query(
        `UPDATE federis_api_keys
         SET usage_count = usage_count + 1,
             last_used_at = CURRENT_TIMESTAMP,
             rotation_required = $2
         WHERE key_id = $1`,
        [row.key_id, shouldRotate]
      );

      return {
        valid: true,
        key: {
          ...row,
          usage_count: Number(row.usage_count) + 1,
          rotation_required: shouldRotate
        },
        should_rotate: shouldRotate
      };
    }

    return { valid: false, error: "API key not found or inactive" };
  }

  async listAPIKeys(userId: string, tenantId: string): Promise<APIKey[]> {
    const result = await this.db.query<APIKey>(
      `SELECT * FROM federis_api_keys
       WHERE user_id = $1 AND tenant_id = $2
       ORDER BY created_at DESC`,
      [userId, tenantId]
    );
    return result.rows;
  }

  async rotateAPIKey(request: RotateAPIKeyRequest): Promise<{
    old_key_id: string;
    new_key_id: string;
    new_api_key: string;
    new_key_prefix: string;
  }> {
    const existingResult = await this.db.query<APIKey>(
      `SELECT * FROM federis_api_keys WHERE key_id = $1 AND user_id = $2`,
      [request.key_id, request.user_id]
    );
    const existing = existingResult.rows[0];
    if (!existing) {
      throw new Error("API key not found");
    }

    const created = await this.createAPIKey({
      user_id: existing.user_id,
      tenant_id: existing.tenant_id,
      key_name: `${existing.key_name} (rotated)`,
      tier: existing.tier === "ANONYMOUS" ? "STANDARD" : existing.tier,
      scopes: existing.scopes
    });

    await this.revokeAPIKey({
      key_id: existing.key_id,
      user_id: existing.user_id,
      reason: request.reason ? `Key rotated: ${request.reason}` : "Key rotated"
    });

    await this.logKeyEvent(existing.key_id, request.user_id, "KEY_ROTATED", {
      new_key_id: created.key_id,
      reason: request.reason
    });

    return {
      old_key_id: existing.key_id,
      new_key_id: created.key_id,
      new_api_key: created.api_key,
      new_key_prefix: created.key_prefix
    };
  }

  async revokeAPIKey(request: RevokeAPIKeyRequest): Promise<void> {
    const result = await this.db.query(
      `UPDATE federis_api_keys
       SET status = 'REVOKED',
           revoked_at = CURRENT_TIMESTAMP,
           revoked_reason = $3
       WHERE key_id = $1 AND user_id = $2`,
      [request.key_id, request.user_id, request.reason]
    );

    if (result.rowCount === 0) {
      throw new Error("API key not found");
    }

    await this.logKeyEvent(request.key_id, request.user_id, "KEY_REVOKED", {
      reason: request.reason
    });
  }

  async getKeysDueForRotation(): Promise<APIKey[]> {
    const result = await this.db.query<APIKey>(
      `SELECT * FROM federis_api_keys
       WHERE status = 'ACTIVE'
         AND rotation_due_at IS NOT NULL
         AND rotation_due_at <= CURRENT_TIMESTAMP
       ORDER BY rotation_due_at ASC`
    );
    return result.rows;
  }

  private async logKeyEvent(
    keyId: string,
    userId: string,
    eventType: string,
    details: Record<string, unknown>
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO federis_api_key_audit_log (
        event_id, key_id, user_id, event_type, event_details, event_timestamp
      ) VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
      [
        randomBytes(16).toString("hex"),
        keyId,
        userId,
        eventType,
        JSON.stringify(details)
      ]
    );
  }
}

export interface APIKeyAuthRequest extends FastifyRequest {
  apiKey?: APIKey;
  shouldRotateKey?: boolean;
}

export async function apiKeyAuthPlugin(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Pool
): Promise<void> {
  const authHeader = request.headers.authorization;
  const apiKeyHeader = request.headers["x-api-key"];
  const apiKey =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.substring(7)
      : Array.isArray(apiKeyHeader)
        ? apiKeyHeader[0]
        : apiKeyHeader;

  if (!apiKey) {
    await reply.code(401).send({
      error: "UNAUTHORIZED",
      message: "API key required"
    });
    return;
  }

  const validation = await new APIKeyManager(db).validateAPIKey(apiKey);
  if (!validation.valid || !validation.key) {
    await reply.code(401).send({
      error: "UNAUTHORIZED",
      message: validation.error || "Invalid API key"
    });
    return;
  }

  const requiredScopes = (request.routeOptions.config as { scopes?: string[] }).scopes;
  if (requiredScopes?.some((scope) => !validation.key!.scopes.includes(scope))) {
    await reply.code(403).send({
      error: "FORBIDDEN",
      message: `Insufficient scopes. Required: ${requiredScopes.join(", ")}`
    });
    return;
  }

  (request as APIKeyAuthRequest).apiKey = validation.key;
  (request as APIKeyAuthRequest).shouldRotateKey = validation.should_rotate;

  if (validation.should_rotate) {
    reply.header("X-API-Key-Rotation-Due", "true");
    reply.header(
      "X-API-Key-Rotation-Message",
      "API key rotation recommended. Call POST /api/auth/api-keys/:key_id/rotate"
    );
  }
}

export async function runKeyRotationReminders(db: Pool): Promise<void> {
  const keyManager = new APIKeyManager(db);
  const dueKeys = await keyManager.getKeysDueForRotation();

  for (const key of dueKeys) {
    await db.query(
      `UPDATE federis_api_keys
       SET rotation_required = true
       WHERE key_id = $1`,
      [key.key_id]
    );
  }
}

// ---------------------------------------------------------------------------
// Entitlements of platform and personal keys (federis_platform_api_keys, 0151)
// ---------------------------------------------------------------------------

/** What a key may reach. null/undefined = not restricted. */
export type ApiKeyEntitlementSubject = {
  keyId: string;
  allowedModels?: string[] | null | undefined;
  allowedWorkspaceIds?: string[] | null | undefined;
  /** Set for a personal key: it acts only as this user. */
  ownerUserId?: string | undefined;
};

/** What one request asks for. */
export type ApiKeyEntitlementRequest = {
  /** The model named by the request; undefined when routing picks it. */
  model?: string | undefined;
  workspaceId?: string | undefined;
  /** The user the request names itself as (body.userId on /api/query). */
  userId?: string | undefined;
  /** Whether the route invokes a model (query, chat, embeddings, …). */
  invokesModel: boolean;
  /** A personal key's owner as the directory knows them now. */
  owner?: { exists: boolean; workspaceIds: string[] } | undefined;
};

export type ApiKeyEntitlementDecision =
  | { allowed: true }
  | { allowed: false; status: 403 | 503; code: string; reason: string };


const deny = (code: string, reason: string, status: 403 | 503 = 403): ApiKeyEntitlementDecision => ({
  allowed: false,
  status,
  code,
  reason
});

/** Whether a key may invoke this (routed or named) model. */
export const apiKeyModelEntitled = (
  subject: Pick<ApiKeyEntitlementSubject, "allowedModels">,
  modelId: string
): boolean => !subject.allowedModels || subject.allowedModels.includes(modelId);

/**
 * Check one key-authenticated request against the key's entitlements. Pure,
 * so a caller that cannot gather its inputs denies with 503 instead
 * (failClosedEntitlementDecision) — a key is never let through unchecked.
 */
export const evaluateApiKeyEntitlements = (
  subject: ApiKeyEntitlementSubject,
  request: ApiKeyEntitlementRequest
): ApiKeyEntitlementDecision => {
  if (subject.ownerUserId) {
    if (request.userId && request.userId !== subject.ownerUserId) {
      return deny("API_KEY_USER_MISMATCH", "A personal API key can only act as its owner.");
    }
    if (!request.owner) {
      return deny("API_KEY_ENTITLEMENT_UNAVAILABLE", "The personal API key's owner could not be checked.", 503);
    }
    if (!request.owner.exists) {
      return deny("API_KEY_OWNER_INACTIVE", "The personal API key's owner is no longer an active user.");
    }
    if (request.workspaceId && !request.owner.workspaceIds.includes(request.workspaceId)) {
      return deny(
        "API_KEY_WORKSPACE_NOT_ENTITLED",
        `The personal API key's owner is not a member of workspace ${request.workspaceId}.`
      );
    }
  }

  if (subject.allowedWorkspaceIds) {
    if (!request.workspaceId) {
      return deny(
        "API_KEY_WORKSPACE_REQUIRED",
        "This API key is restricted to specific workspaces: name one (workspaceId or x-federis-workspace-id)."
      );
    }
    if (!subject.allowedWorkspaceIds.includes(request.workspaceId)) {
      return deny("API_KEY_WORKSPACE_NOT_ENTITLED", `This API key is not entitled to workspace ${request.workspaceId}.`);
    }
  }

  if (
    request.invokesModel &&
    subject.allowedModels &&
    request.model &&
    // The auto model asks the router to choose: checked after routing instead.
    !isAutoModel(request.model) &&
    !apiKeyModelEntitled(subject, request.model)
  ) {
    return deny("API_KEY_MODEL_NOT_ENTITLED", `This API key is not entitled to model ${request.model}.`);
  }

  return { allowed: true };
};

export const failClosedEntitlementDecision = (): ApiKeyEntitlementDecision =>
  deny("API_KEY_ENTITLEMENT_UNAVAILABLE", "The API key's entitlements could not be checked; the request is denied.", 503);

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    const candidate = Array.isArray(value) ? value[0] : value;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
};

/** The model, workspace and user a request names, from its body and headers. */
export const entitlementRequestFrom = (input: {
  body: unknown;
  headers: Record<string, unknown>;
  invokesModel: boolean;
  path: string;
}): Omit<ApiKeyEntitlementRequest, "owner"> => {
  const body =
    input.body && typeof input.body === "object" && !Array.isArray(input.body)
      ? (input.body as Record<string, unknown>)
      : {};
  const metadata =
    body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : {};
  return {
    model: firstString(body.model, body.requestedModel),
    workspaceId: firstString(
      body.workspaceId,
      body.workspace_id,
      metadata.workspaceId,
      metadata.workspace_id,
      input.headers["x-federis-workspace-id"]
    ),
    userId: input.path === "/api/query" ? firstString(body.userId) : undefined,
    invokesModel: input.invokesModel
  };
};
