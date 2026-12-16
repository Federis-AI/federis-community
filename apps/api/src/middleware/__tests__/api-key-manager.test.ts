/**
 * API Key Manager Tests
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Pool } from 'pg';
import { APIKeyManager } from '../api-key-manager';

const describeWithDatabase = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeWithDatabase('APIKeyManager', () => {
  let db: Pool;
  let keyManager: APIKeyManager;

  beforeAll(async () => {
    vi.useRealTimers();
    // Setup test database connection
    db = new Pool({
      connectionString: process.env.TEST_DATABASE_URL
    });
    keyManager = new APIKeyManager(db);

    // Create test tables
    await db.query(`
      CREATE TABLE IF NOT EXISTS federis_api_keys (
        key_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        key_name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        tier TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        scopes TEXT[],
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP,
        last_used_at TIMESTAMP,
        usage_count INTEGER DEFAULT 0,
        rotation_required BOOLEAN DEFAULT FALSE,
        rotation_due_at TIMESTAMP,
        revoked_at TIMESTAMP,
        revoked_reason TEXT,
        metadata JSONB DEFAULT '{}'
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS federis_api_key_audit_log (
        event_id TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_details JSONB DEFAULT '{}',
        event_timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  });

  afterAll(async () => {
    // Cleanup
    await db.query('DROP TABLE IF EXISTS federis_api_keys CASCADE');
    await db.query('DROP TABLE IF EXISTS federis_api_key_audit_log CASCADE');
    await db.end();
  });

  beforeEach(async () => {
    // Clear tables before each test
    await db.query('DELETE FROM federis_api_keys');
    await db.query('DELETE FROM federis_api_key_audit_log');
  });

  describe('createAPIKey', () => {
    it('should create API key with standard tier', async () => {
      const result = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'STANDARD',
        scopes: ['read:models', 'read:deployments'],
        expires_in_days: 90
      });

      expect(result.key_id).toBeDefined();
      expect(result.api_key).toMatch(/^sk_standard_[a-f0-9]{64}$/);
      expect(result.key_prefix).toMatch(/^sk_standard_/);
      expect(result.expires_at).toBeInstanceOf(Date);

      // Verify key is stored in database
      const dbResult = await db.query(
        'SELECT * FROM federis_api_keys WHERE key_id = $1',
        [result.key_id]
      );

      expect(dbResult.rows).toHaveLength(1);
      expect(dbResult.rows[0].key_name).toBe('Test Key');
      expect(dbResult.rows[0].tier).toBe('STANDARD');
      expect(dbResult.rows[0].status).toBe('ACTIVE');
    });

    it('should hash API key with scrypt and validate it', async () => {
      const result = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'PREMIUM',
        scopes: ['read:models']
      });

      // Get hash from database
      const dbResult = await db.query(
        'SELECT key_hash FROM federis_api_keys WHERE key_id = $1',
        [result.key_id]
      );

      const hash = dbResult.rows[0].key_hash;

      expect(hash).toMatch(/^scrypt:v1:/);

      const validation = await keyManager.validateAPIKey(result.api_key);
      expect(validation.valid).toBe(true);
    });

    it('should log key creation event', async () => {
      const result = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'ENTERPRISE',
        scopes: ['*']
      });

      // Check audit log
      const auditResult = await db.query(
        'SELECT * FROM federis_api_key_audit_log WHERE key_id = $1 AND event_type = $2',
        [result.key_id, 'KEY_CREATED']
      );

      expect(auditResult.rows).toHaveLength(1);
      expect(auditResult.rows[0].user_id).toBe('user-test-001');
    });

    it('should support rotation interval', async () => {
      const result = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'STANDARD',
        scopes: ['read:models'],
        rotation_interval_days: 30
      });

      const dbResult = await db.query(
        'SELECT rotation_due_at FROM federis_api_keys WHERE key_id = $1',
        [result.key_id]
      );

      expect(dbResult.rows[0].rotation_due_at).toBeInstanceOf(Date);
    });
  });

  describe('validateAPIKey', () => {
    it('should validate correct API key', async () => {
      const created = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      const validation = await keyManager.validateAPIKey(created.api_key);

      expect(validation.valid).toBe(true);
      expect(validation.key).toBeDefined();
      expect(validation.key!.key_id).toBe(created.key_id);
      expect(validation.key!.tier).toBe('STANDARD');
    });

    it('should reject invalid API key', async () => {
      const validation = await keyManager.validateAPIKey('sk_invalid_12345678901234567890');

      expect(validation.valid).toBe(false);
      expect(validation.error).toBeDefined();
    });

    it('should reject expired API key', async () => {
      // Create key that expires in 1 second
      const created = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Expiring Key',
        tier: 'STANDARD',
        scopes: ['read:models'],
        expires_in_days: 1
      });

      // Manually set expiration to past
      await db.query(
        `UPDATE federis_api_keys SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE key_id = $1`,
        [created.key_id]
      );

      const validation = await keyManager.validateAPIKey(created.api_key);

      expect(validation.valid).toBe(false);
      expect(validation.error).toContain('expired');
    });

    it('should flag keys due for rotation', async () => {
      const created = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Rotation Test',
        tier: 'STANDARD',
        scopes: ['read:models'],
        rotation_interval_days: 30
      });

      // Set rotation due date to past
      await db.query(
        `UPDATE federis_api_keys SET rotation_due_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE key_id = $1`,
        [created.key_id]
      );

      const validation = await keyManager.validateAPIKey(created.api_key);

      expect(validation.valid).toBe(true);
      expect(validation.should_rotate).toBe(true);
    });

    it('should update usage count on validation', async () => {
      const created = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Usage Test',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      // Validate multiple times
      await keyManager.validateAPIKey(created.api_key);
      await keyManager.validateAPIKey(created.api_key);
      await keyManager.validateAPIKey(created.api_key);

      const dbResult = await db.query(
        'SELECT usage_count, last_used_at FROM federis_api_keys WHERE key_id = $1',
        [created.key_id]
      );

      expect(dbResult.rows[0].usage_count).toBe(3);
      expect(dbResult.rows[0].last_used_at).toBeInstanceOf(Date);
    });
  });

  describe('rotateAPIKey', () => {
    it('should rotate API key', async () => {
      const original = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Original Key',
        tier: 'PREMIUM',
        scopes: ['read:models', 'write:deployments'],
        expires_in_days: 90
      });

      const rotated = await keyManager.rotateAPIKey({
        key_id: original.key_id,
        user_id: 'user-test-001',
        reason: 'Scheduled rotation'
      });

      expect(rotated.old_key_id).toBe(original.key_id);
      expect(rotated.new_key_id).not.toBe(original.key_id);
      expect(rotated.new_api_key).toMatch(/^sk_premium_[a-f0-9]{64}$/);

      // Verify old key is revoked
      const oldKeyResult = await db.query(
        'SELECT status, revoked_reason FROM federis_api_keys WHERE key_id = $1',
        [original.key_id]
      );

      expect(oldKeyResult.rows[0].status).toBe('REVOKED');
      expect(oldKeyResult.rows[0].revoked_reason).toContain('rotated');

      // Verify new key is active
      const newKeyResult = await db.query(
        'SELECT status, tier, scopes FROM federis_api_keys WHERE key_id = $1',
        [rotated.new_key_id]
      );

      expect(newKeyResult.rows[0].status).toBe('ACTIVE');
      expect(newKeyResult.rows[0].tier).toBe('PREMIUM');
      expect(newKeyResult.rows[0].scopes).toEqual(['read:models', 'write:deployments']);
    });

    it('should log rotation event', async () => {
      const original = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      await keyManager.rotateAPIKey({
        key_id: original.key_id,
        user_id: 'user-test-001',
        reason: 'Test rotation'
      });

      const auditResult = await db.query(
        'SELECT * FROM federis_api_key_audit_log WHERE key_id = $1 AND event_type = $2',
        [original.key_id, 'KEY_ROTATED']
      );

      expect(auditResult.rows).toHaveLength(1);
    });
  });

  describe('revokeAPIKey', () => {
    it('should revoke API key', async () => {
      const created = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Test Key',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      await keyManager.revokeAPIKey({
        key_id: created.key_id,
        user_id: 'user-test-001',
        reason: 'Security breach'
      });

      const dbResult = await db.query(
        'SELECT status, revoked_at, revoked_reason FROM federis_api_keys WHERE key_id = $1',
        [created.key_id]
      );

      expect(dbResult.rows[0].status).toBe('REVOKED');
      expect(dbResult.rows[0].revoked_at).toBeInstanceOf(Date);
      expect(dbResult.rows[0].revoked_reason).toBe('Security breach');

      // Verify revoked key is invalid
      const validation = await keyManager.validateAPIKey(created.api_key);
      expect(validation.valid).toBe(false);
    });
  });

  describe('listAPIKeys', () => {
    it('should list all keys for user', async () => {
      await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Key 1',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Key 2',
        tier: 'PREMIUM',
        scopes: ['read:models', 'write:deployments']
      });

      await keyManager.createAPIKey({
        user_id: 'user-test-002',
        tenant_id: 'tenant-test-001',
        key_name: 'Other User Key',
        tier: 'STANDARD',
        scopes: ['read:models']
      });

      const keys = await keyManager.listAPIKeys('user-test-001', 'tenant-test-001');

      expect(keys).toHaveLength(2);
      expect(keys[0]!.key_name).toBe('Key 2'); // Most recent first
      expect(keys[1]!.key_name).toBe('Key 1');
    });
  });

  describe('getKeysDueForRotation', () => {
    it('should return keys due for rotation', async () => {
      const key1 = await keyManager.createAPIKey({
        user_id: 'user-test-001',
        tenant_id: 'tenant-test-001',
        key_name: 'Key Due',
        tier: 'STANDARD',
        scopes: ['read:models'],
        rotation_interval_days: 30
      });

      const key2 = await keyManager.createAPIKey({
        user_id: 'user-test-002',
        tenant_id: 'tenant-test-001',
        key_name: 'Key Not Due',
        tier: 'STANDARD',
        scopes: ['read:models'],
        rotation_interval_days: 90
      });

      // Set key1 rotation to past
      await db.query(
        `UPDATE federis_api_keys SET rotation_due_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE key_id = $1`,
        [key1.key_id]
      );

      const dueKeys = await keyManager.getKeysDueForRotation();

      expect(dueKeys).toHaveLength(1);
      expect(dueKeys[0]!.key_id).toBe(key1.key_id);
    });
  });
});
