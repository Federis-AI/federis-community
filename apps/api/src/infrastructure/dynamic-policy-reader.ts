/**
 * Discovers admin-authored "dynamic" OPA policies — Rego modules created
 * through the OPA Bundle Sync UI under package `federis.custom.*` — so the
 * policy engine can query and enforce them without any code change or
 * redeploy. This is what makes policy creation genuinely self-service: an
 * admin activates a policy, and within one cache TTL it is being evaluated
 * on real requests with full DENY authority, the same as the hardcoded
 * control-plane rules.
 *
 * Each dynamic policy is queried as its own independent OPA data document
 * (never spliced into the shared `federis.control_plane.decision` rule),
 * which is what avoids OPA's eval_conflict_error: two independently
 * authored policies can never collide over the same rule name because they
 * are never the same rule.
 */
import { declaredRegoPackage, DYNAMIC_POLICY_PACKAGE_PREFIX } from "./opa-bundle-sync.js";
import type { PostgresOpaPolicyRepository } from "./opa-policy-repository.js";

export interface DynamicPolicyReader {
  /**
   * OPA data-document paths (e.g. "federis/custom/retail_hours") for every
   * currently-deployed (status=ACTIVE) admin-authored dynamic policy.
   */
  listActiveDynamicPolicyPaths(): Promise<string[]>;
}

const DEFAULT_CACHE_TTL_MS = 5_000;

export class PostgresDynamicPolicyReader implements DynamicPolicyReader {
  private cache: { paths: string[]; expiresAt: number } | null = null;

  constructor(
    private readonly repository: PostgresOpaPolicyRepository,
    private readonly cacheTtlMs: number = DEFAULT_CACHE_TTL_MS
  ) {}

  async listActiveDynamicPolicyPaths(): Promise<string[]> {
    const now = Date.now();
    if (this.cache && this.cache.expiresAt > now) {
      return this.cache.paths;
    }

    const activeRego = await this.repository.listActiveRego();
    const paths = activeRego
      .map((rego) => declaredRegoPackage(rego))
      .filter(
        (pkg): pkg is string => pkg !== null && pkg.startsWith(DYNAMIC_POLICY_PACKAGE_PREFIX)
      )
      .map((pkg) => pkg.split(".").join("/"));

    this.cache = { paths, expiresAt: now + this.cacheTtlMs };
    return paths;
  }
}
