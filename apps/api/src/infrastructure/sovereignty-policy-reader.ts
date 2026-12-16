/**
 * Reads PUBLISHED, DATA_SOVEREIGNTY-type records from the Policy Lifecycle
 * store (federis_policies / federis_policy_versions) and projects them into
 * the one field the request-time policy engine can coherently enforce: an
 * allow-list of permitted regions.
 *
 * This intentionally does NOT attempt to generically interpret arbitrary
 * policy `content` JSON for every policy type. ACCESS_CONTROL, MODEL_
 * GOVERNANCE, RETENTION, and GUARDRAIL policies already have their own
 * dedicated, authoritative enforcement subsystems (IAM/session config,
 * model admission checks, audit retention config, federis_guardrail_rules).
 * Re-interpreting their free-form content here would risk silently
 * conflicting with — or duplicating — those subsystems. DATA_SOVEREIGNTY's
 * `content.regions` is the one shape that maps directly onto the region
 * boundary check the engine already performs, so it is the one wired here.
 */
import type { Pool } from "pg";

export interface SovereigntyPolicyReader {
  /**
   * Returns the union of all regions permitted by currently PUBLISHED
   * DATA_SOVEREIGNTY policies that declare a non-empty `content.regions`
   * array, or `null` when no such policy exists (meaning: this source
   * imposes no additional restriction).
   */
  getPublishedAllowedRegions(): Promise<string[] | null>;
}

export class PostgresSovereigntyPolicyReader implements SovereigntyPolicyReader {
  constructor(private readonly pool: Pool) {}

  async getPublishedAllowedRegions(): Promise<string[] | null> {
    const result = await this.pool.query(
      `SELECT pv.content
         FROM federis_policies p
         JOIN federis_policy_versions pv
           ON pv.policy_id = p.policy_id AND pv.version = p.current_version
        WHERE p.type = 'DATA_SOVEREIGNTY'
          AND p.current_status = 'PUBLISHED'`
    );

    const regions = new Set<string>();
    for (const row of result.rows) {
      const content = row.content as { regions?: unknown } | null;
      if (content && Array.isArray(content.regions)) {
        for (const region of content.regions) {
          if (typeof region === "string" && region.trim()) {
            regions.add(region.trim().toUpperCase());
          }
        }
      }
    }

    return regions.size > 0 ? [...regions] : null;
  }
}
