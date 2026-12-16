import { createHmac } from "node:crypto";
import type { Pool } from "pg";

export type ConsentPurpose =
  | "LOAN_ORIGINATION"
  | "CREDIT_ASSESSMENT"
  | "KYC_VERIFICATION"
  | "FRAUD_DETECTION"
  | "CUSTOMER_SUPPORT"
  | "MARKETING"
  | "ANALYTICS"
  | "REGULATORY_COMPLIANCE"
  | "INTERNAL_OPERATIONS";

export type ConsentCheckResult =
  | { allowed: true; consentId: string; expiresAt: string | null }
  | { allowed: false; reason: "NO_CONSENT" | "WITHDRAWN" | "EXPIRED" | "SERVICE_UNAVAILABLE" };

type CacheEntry = { result: ConsentCheckResult; cachedAt: number };

export class ConsentRegistry {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs = 60_000; // 1 minute TTL
  private available = true;

  constructor(
    private readonly pool: Pool | null,
    private readonly signingSecret: string
  ) {}

  private cacheKey(tenantId: string, customerId: string, purpose: ConsentPurpose): string {
    return `${tenantId}:${customerId}:${purpose}`;
  }

  async check(tenantId: string, customerId: string, purpose: ConsentPurpose): Promise<ConsentCheckResult> {
    // Fail-closed: if service unavailable, deny
    if (!this.available || !this.pool) {
      return { allowed: false, reason: "SERVICE_UNAVAILABLE" };
    }

    const key = this.cacheKey(tenantId, customerId, purpose);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.cachedAt < this.ttlMs) {
      return cached.result;
    }

    try {
      const client = await this.pool.connect();
      try {
        await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
        const row = await client.query<{ consent_id: string; expires_at: string | null }>(
          `SELECT consent_id, expires_at FROM federis_consent_current
           WHERE tenant_id = $1 AND customer_id = $2 AND purpose = $3`,
          [tenantId, customerId, purpose]
        );
        const current = row.rows[0];
        const result: ConsentCheckResult = current
          ? (current.expires_at && new Date(current.expires_at) < new Date()
              ? { allowed: false, reason: "EXPIRED" }
              : { allowed: true, consentId: current.consent_id, expiresAt: current.expires_at ?? null })
          : { allowed: false, reason: "NO_CONSENT" };

        this.cache.set(key, { result, cachedAt: Date.now() });
        return result;
      } finally {
        client.release();
      }
    } catch {
      // Fail-closed: DB error → deny
      return { allowed: false, reason: "SERVICE_UNAVAILABLE" };
    }
  }

  async grant(input: {
    tenantId: string;
    customerId: string;
    purposes: ConsentPurpose[];
    expiresAt?: string;
    lawfulBasis: string;
    dataCategories: string[];
    processorId: string;
  }): Promise<{ consentId: string; consentToken: string }> {
    if (!this.pool) throw new Error("Consent registry not backed by database");

    const consentId = `consent_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const consentToken = createHmac("sha256", this.signingSecret)
      .update(`${consentId}:${input.customerId}:${input.purposes.join(",")}`)
      .digest("hex");

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", input.tenantId]);
      await client.query(
        `INSERT INTO federis_consent_records
           (consent_id, tenant_id, customer_id, purposes, expires_at, status, lawful_basis,
            data_categories, processor_id, consent_token, version)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7, $8, $9, 1)`,
        [
          consentId,
          input.tenantId,
          input.customerId,
          JSON.stringify(input.purposes),
          input.expiresAt ?? null,
          input.lawfulBasis,
          JSON.stringify(input.dataCategories),
          input.processorId,
          consentToken
        ]
      );
      // Upsert into current view for each purpose
      for (const purpose of input.purposes) {
        await client.query(
          `INSERT INTO federis_consent_current (tenant_id, customer_id, purpose, consent_id, expires_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, customer_id, purpose) DO UPDATE
             SET consent_id = EXCLUDED.consent_id, expires_at = EXCLUDED.expires_at`,
          [input.tenantId, input.customerId, purpose, consentId, input.expiresAt ?? null]
        );
        // Invalidate cache immediately
        this.cache.delete(this.cacheKey(input.tenantId, input.customerId, purpose));
      }
      await client.query("COMMIT");
      return { consentId, consentToken };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async withdraw(tenantId: string, customerId: string, purposes: ConsentPurpose[]): Promise<void> {
    if (!this.pool) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      await client.query(
        `UPDATE federis_consent_records
         SET status = 'WITHDRAWN', withdrawn_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND customer_id = $2
           AND purposes ?| $3::text[] AND status = 'ACTIVE'`,
        [tenantId, customerId, purposes]
      );
      for (const purpose of purposes) {
        await client.query(
          `DELETE FROM federis_consent_current
           WHERE tenant_id = $1 AND customer_id = $2 AND purpose = $3`,
          [tenantId, customerId, purpose]
        );
        // Immediate cache invalidation (TTL = 0 on withdrawal)
        this.cache.delete(this.cacheKey(tenantId, customerId, purpose));
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listHistory(tenantId: string, customerId: string): Promise<unknown[]> {
    if (!this.pool) return [];
    const client = await this.pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT consent_id, tenant_id, customer_id, purposes, granted_at, expires_at,
                withdrawn_at, status, lawful_basis, data_categories, processor_id, version, created_at
         FROM federis_consent_records
         WHERE tenant_id = $1 AND customer_id = $2
         ORDER BY created_at DESC`,
        [tenantId, customerId]
      );
      return result.rows;
    } finally {
      client.release();
    }
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }
}
