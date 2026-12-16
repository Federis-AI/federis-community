/**
 * OPA Policy Bundle Sync Engine
 *
 * Syncs Rego policies from the admin UI out to the OPA server.
 * Implements the OPA Bundle API protocol for policy distribution:
 * - Pushes policy bundles to OPA via the Bundle API
 * - Supports policy versioning with content-addressed hashes
 * - Validates Rego syntax before deployment
 * - Tracks sync status and provides rollback capability
 * - Supports multiple OPA instances for HA deployments
 */

import { createHash } from "node:crypto";

// ============================================================================
// Types
// ============================================================================

export type PolicyBundleStatus =
  | "DRAFT"
  | "VALIDATED"
  | "DEPLOYING"
  | "ACTIVE"
  | "ROLLBACK"
  | "FAILED";

export type SyncStatus =
  | "IDLE"
  | "SYNCING"
  | "HEALTHY"
  | "DEGRADED"
  | "ERROR";

export interface RegoPolicy {
  id: string;
  name: string;
  path: string;
  rego: string;
  version: number;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  status: PolicyBundleStatus;
  validationErrors?: string[] | undefined;
}

// Minimal shape of PostgresOpaPolicyRepository this engine needs — declared
// locally (rather than imported from opa-policy-repository.ts) to avoid a
// circular import, since that file imports RegoPolicy from here.
export interface OpaPolicyPersistence {
  upsert(policy: RegoPolicy): Promise<void>;
}

export interface PolicyBundle {
  id: string;
  revision: string;
  policies: RegoPolicy[];
  dataFiles: Array<{ path: string; content: any }>;
  createdAt: string;
  contentHash: string;
  status: PolicyBundleStatus;
  deployedAt?: string;
  deployedTo: string[];
}

export interface OpaInstance {
  id: string;
  url: string;
  label: string;
  status: "HEALTHY" | "DEGRADED" | "OFFLINE";
  lastSyncAt: string | null;
  lastBundleRevision: string | null;
  lastHealthCheck: string | null;
}

export interface BundleSyncConfig {
  opaInstances: Array<{ id: string; url: string; label: string }>;
  bundlePath: string;
  syncIntervalMs: number;
  healthCheckIntervalMs: number;
  timeoutMs: number;
  validateBeforeDeploy: boolean;
  requireApproval: boolean;
  /**
   * The Rego package the live decision path (FEDERIS_OPA_POLICY_PATH)
   * resolves to, e.g. "federis.control_plane". Used to warn (non-blocking)
   * when a policy is authored under a different package and would
   * therefore deploy successfully without affecting any real decision.
   */
  expectedPackage: string;
}

export interface SyncMetrics {
  status: SyncStatus;
  activeBundleRevision: string | null;
  instanceCount: number;
  healthyInstances: number;
  lastSyncAt: string | null;
  lastSyncDurationMs: number;
  syncCount: number;
  syncErrors: number;
  policyCount: number;
  pendingChanges: number;
}

// ============================================================================
// Enforcement-scope helpers
// ============================================================================

/**
 * Derives the Rego package a decision document path resolves to, e.g.
 * "/v1/data/federis/control_plane/decision" -> "federis.control_plane".
 * This is the ONE package the live policy engine actually queries
 * (FEDERIS_OPA_POLICY_PATH) — a policy deployed under any other package can
 * be pushed to OPA successfully and show as ACTIVE while having zero effect
 * on any real access decision, unless it's imported by that package.
 */
export const deriveExpectedPackage = (policyPath: string): string => {
  const trimmed = policyPath.replace(/^\/?v1\/data\//, "").replace(/^\/+/, "");
  const segments = trimmed.split("/").filter(Boolean);
  segments.pop(); // drop the trailing rule/document name (e.g. "decision")
  return segments.join(".");
};

/** Extracts the declared `package` name from a Rego module, or null if absent. */
export const declaredRegoPackage = (rego: string): string | null => {
  const match = rego.match(/^\s*package\s+([\w.]+)/m);
  return match ? match[1]! : null;
};

/**
 * Package prefix for admin-authored dynamic policies. Every ACTIVE policy
 * under this prefix is queried as its own independent OPA data document at
 * decision time — see dynamic-policy-reader.ts and OpaPolicyEngine's
 * queryDynamicPolicies — with real deny authority, no code change required.
 */
export const DYNAMIC_POLICY_PACKAGE_PREFIX = "federis.custom.";

/**
 * True when a policy is actually evaluated for real access decisions, as
 * opposed to being an auxiliary/library module that is merely deployed to
 * the OPA server without being queried. A policy is enforced when either:
 *  - its package matches the live decision path exactly (a direct,
 *    reviewed extension of federis-control-plane.rego), or
 *  - it is an ACTIVE dynamic policy (package federis.custom.*), which is
 *    fanned out to and merged in with real deny authority.
 */
export const isEnforcedPolicy = (
  rego: string,
  expectedPackage: string,
  status?: PolicyBundleStatus
): boolean => {
  const declared = declaredRegoPackage(rego);
  if (!declared) return false;
  if (declared === expectedPackage) return true;
  return declared.startsWith(DYNAMIC_POLICY_PACKAGE_PREFIX) && status === "ACTIVE";
};

// ============================================================================
// Rego Validator
// ============================================================================

export class RegoValidator {
  validate(
    rego: string,
    expectedPackage?: string
  ): { valid: boolean; errors: string[]; warnings: string[] } {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Basic structural validation
    if (!rego.trim()) {
      errors.push("Policy is empty");
      return { valid: false, errors, warnings };
    }

    // Check for package declaration
    const declaredPackage = declaredRegoPackage(rego);
    if (!declaredPackage) {
      errors.push("Missing package declaration");
    }

    // Check for balanced braces
    const openBraces = (rego.match(/\{/g) || []).length;
    const closeBraces = (rego.match(/\}/g) || []).length;
    if (openBraces !== closeBraces) {
      errors.push(`Unbalanced braces: ${openBraces} open, ${closeBraces} close`);
    }

    // Check for common Rego syntax patterns
    const lines = rego.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();

      // Skip comments and empty lines
      if (!line || line.startsWith("#")) continue;

      // Check for undefined rule references (basic)
      if (line.match(/\bimport\s+data\.\s*$/)) {
        errors.push(`Line ${i + 1}: Incomplete import statement`);
      }
    }

    // Dynamic policies (package federis.custom.*) are a first-class,
    // self-service enforcement path: every ACTIVE one is queried as its own
    // independent OPA document and merged in with real deny authority — see
    // OpaPolicyEngine.queryDynamicPolicies. No warning needed here.
    const isDynamicPolicy = declaredPackage?.startsWith(DYNAMIC_POLICY_PACKAGE_PREFIX) ?? false;

    // Non-blocking: a policy under any OTHER non-matching package deploys
    // fine and can be a legitimate auxiliary/library module, but it will NOT
    // affect live access decisions unless it's imported by or extends the
    // enforced package. Surfaced as a warning, not an error, so it never
    // blocks save or bundle inclusion — it only stops the trap from being
    // silent.
    if (declaredPackage && expectedPackage && declaredPackage !== expectedPackage && !isDynamicPolicy) {
      warnings.push(
        `Package "${declaredPackage}" does not match the enforced control-plane package "${expectedPackage}" and ` +
          `is not a dynamic policy (package "${DYNAMIC_POLICY_PACKAGE_PREFIX}*"). This policy will deploy to OPA ` +
          `but will NOT affect live access decisions.`
      );
    } else if (declaredPackage === expectedPackage && /(^|\s)decision\s*:?=/.test(rego)) {
      // `decision` is a shared complete rule assembled from many mutually
      // exclusive branches in the reviewed control-plane file. A second,
      // independently authored `decision := ...` branch can overlap with an
      // existing one and produce an OPA eval_conflict_error on every
      // matching request, taking down enforcement platform-wide.
      warnings.push(
        `This policy defines "decision" directly in the enforced package. "decision" is a shared rule assembled ` +
          `from many mutually-exclusive branches in federis-control-plane.rego — an overlapping branch here can ` +
          `cause an OPA evaluation conflict on every matching request. Prefer defining a new named condition and ` +
          `wiring it into a properly ordered branch via a reviewed change to federis-control-plane.rego.`
      );
    }

    if (isDynamicPolicy && !/\bdeny_rules\b/.test(rego) && !/\bconstrain_rules\b/.test(rego)) {
      warnings.push(
        `This dynamic policy does not define "deny_rules" or "constrain_rules" — those are the only rule sets the ` +
          `policy engine reads from a dynamic policy document, so this policy will be queried but will never ` +
          `deny or constrain anything. Define at least one, e.g. "deny_rules contains rule if { ...; rule := {...} }".`
      );
    }

    return { valid: errors.length === 0, errors, warnings };
  }
}

// ============================================================================
// OPA Bundle Sync Engine
// ============================================================================

export class OpaBundleSyncEngine {
  private status: SyncStatus = "IDLE";
  private readonly policies: Map<string, RegoPolicy> = new Map();
  private activeBundleRevision: string | null = null;
  private readonly bundles: PolicyBundle[] = [];
  private readonly instances: Map<string, OpaInstance> = new Map();
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private lastSyncAt: Date | null = null;
  private lastSyncDurationMs = 0;
  private syncCount = 0;
  private syncErrors = 0;
  private readonly validator: RegoValidator;
  private readonly fetcher: typeof fetch;
  // Persists a policy's status transitions (e.g. VALIDATED -> ACTIVE on
  // deploy) back to Postgres. Without this, deployBundle only ever flips
  // policy.status in this.policies (in-memory) — the live query-time
  // evaluator reads ACTIVE status straight from Postgres
  // (PostgresOpaPolicyRepository.listActiveRego), so a policy an admin
  // just "deployed" would silently never be enforced, and a server
  // restart (which repopulates this.policies from Postgres via
  // restorePolicy) would even revert the in-memory illusion of it.
  private readonly policyRepository: OpaPolicyPersistence | undefined;

  constructor(
    private readonly config: BundleSyncConfig,
    options?: { fetcher?: typeof fetch; policyRepository?: OpaPolicyPersistence }
  ) {
    this.validator = new RegoValidator();
    this.fetcher = options?.fetcher ?? fetch;
    this.policyRepository = options?.policyRepository;

    for (const inst of config.opaInstances) {
      this.instances.set(inst.id, {
        ...inst,
        status: "OFFLINE",
        lastSyncAt: null,
        lastBundleRevision: null,
        lastHealthCheck: null
      });
    }
  }

  async start(): Promise<void> {
    this.status = "SYNCING";

    await this.checkAllInstanceHealth();

    if (this.config.syncIntervalMs > 0) {
      this.syncTimer = setInterval(
        () => this.syncIfChanged(),
        this.config.syncIntervalMs
      );
    }

    if (this.config.healthCheckIntervalMs > 0) {
      this.healthTimer = setInterval(
        () => this.checkAllInstanceHealth(),
        this.config.healthCheckIntervalMs
      );
    }

    this.status = "HEALTHY";
  }

  stop(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.status = "IDLE";
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Policy CRUD
  // ─────────────────────────────────────────────────────────────────────────

  addPolicy(input: {
    name: string;
    path: string;
    rego: string;
    createdBy: string;
  }): RegoPolicy {
    const id = `policy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const contentHash = createHash("sha256").update(input.rego).digest("hex").slice(0, 12);

    let status: PolicyBundleStatus = "DRAFT";
    let validationErrors: string[] | undefined;

    if (this.config.validateBeforeDeploy) {
      const result = this.validator.validate(input.rego, this.config.expectedPackage);
      if (result.valid) {
        status = "VALIDATED";
      } else {
        validationErrors = result.errors;
      }
    }

    const policy: RegoPolicy = {
      id,
      name: input.name,
      path: input.path,
      rego: input.rego,
      version: 1,
      contentHash,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: input.createdBy,
      status,
      validationErrors
    };

    this.policies.set(id, policy);
    return policy;
  }

  updatePolicy(
    id: string,
    input: { name?: string; path?: string; rego: string; updatedBy: string }
  ): RegoPolicy | null {
    const existing = this.policies.get(id);
    if (!existing) return null;

    const contentHash = createHash("sha256").update(input.rego).digest("hex").slice(0, 12);

    let status: PolicyBundleStatus = "DRAFT";
    let validationErrors: string[] | undefined;

    if (this.config.validateBeforeDeploy) {
      const result = this.validator.validate(input.rego, this.config.expectedPackage);
      if (result.valid) {
        status = "VALIDATED";
      } else {
        validationErrors = result.errors;
      }
    }

    const updated: RegoPolicy = {
      ...existing,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(input.path?.trim() ? { path: input.path.trim() } : {}),
      rego: input.rego,
      version: existing.version + 1,
      contentHash,
      updatedAt: new Date().toISOString(),
      status,
      validationErrors
    };

    this.policies.set(id, updated);
    return updated;
  }

  deletePolicy(id: string): boolean {
    return this.policies.delete(id);
  }

  getPolicy(id: string): RegoPolicy | null {
    return this.policies.get(id) ?? null;
  }

  listPolicies(): RegoPolicy[] {
    return Array.from(this.policies.values());
  }

  restorePolicy(policy: RegoPolicy): void {
    this.policies.set(policy.id, policy);
  }

  validatePolicy(rego: string): { valid: boolean; errors: string[]; warnings: string[] } {
    return this.validator.validate(rego, this.config.expectedPackage);
  }

  getExpectedPackage(): string {
    return this.config.expectedPackage;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Bundle Management
  // ─────────────────────────────────────────────────────────────────────────

  async buildBundle(): Promise<PolicyBundle> {
    const validPolicies = Array.from(this.policies.values()).filter(
      (p) => p.status === "VALIDATED" || p.status === "ACTIVE"
    );

    const bundleContent = validPolicies
      .map((p) => p.rego)
      .sort()
      .join("\n---\n");
    const contentHash = createHash("sha256").update(bundleContent).digest("hex").slice(0, 16);
    const revision = `rev-${Date.now()}-${contentHash.slice(0, 8)}`;

    const bundle: PolicyBundle = {
      id: `bundle-${Date.now()}`,
      revision,
      policies: validPolicies,
      dataFiles: [],
      createdAt: new Date().toISOString(),
      contentHash,
      status: "VALIDATED",
      deployedTo: []
    };

    this.bundles.push(bundle);
    return bundle;
  }

  async deployBundle(bundleId: string): Promise<{
    success: boolean;
    deployed: string[];
    failed: string[];
    errors: string[];
  }> {
    const bundle = this.bundles.find((b) => b.id === bundleId);
    if (!bundle) {
      return { success: false, deployed: [], failed: [], errors: ["Bundle not found"] };
    }

    bundle.status = "DEPLOYING";
    const deployed: string[] = [];
    const failed: string[] = [];
    const errors: string[] = [];
    const startTime = Date.now();

    for (const [instanceId, instance] of this.instances) {
      if (instance.status === "OFFLINE") {
        failed.push(instanceId);
        errors.push(`Instance ${instance.label} is offline`);
        continue;
      }

      try {
        await this.pushBundleToInstance(instance, bundle);
        deployed.push(instanceId);
        instance.lastSyncAt = new Date().toISOString();
        instance.lastBundleRevision = bundle.revision;
      } catch (error) {
        failed.push(instanceId);
        errors.push(
          `${instance.label}: ${error instanceof Error ? error.message : "Unknown error"}`
        );
      }
    }

    this.lastSyncDurationMs = Date.now() - startTime;
    this.syncCount++;

    if (deployed.length === this.instances.size) {
      bundle.status = "ACTIVE";
      bundle.deployedAt = new Date().toISOString();
      bundle.deployedTo = deployed;
      this.activeBundleRevision = bundle.revision;

      for (const policy of bundle.policies) {
        policy.status = "ACTIVE";
        this.policies.set(policy.id, policy);
      }
      // Persist the ACTIVE transition to Postgres — see the comment on
      // this.policyRepository above for why this can't be skipped.
      await this.persistPolicyStatuses(bundle.policies);
    } else if (deployed.length > 0) {
      bundle.status = "ACTIVE";
      bundle.deployedTo = deployed;
      this.activeBundleRevision = bundle.revision;
      this.status = "DEGRADED";
    } else {
      bundle.status = "FAILED";
      this.syncErrors++;
      this.status = "ERROR";
    }

    this.lastSyncAt = new Date();
    return { success: failed.length === 0, deployed, failed, errors };
  }

  // Best-effort — a persistence failure here must not fail the deploy
  // response the admin sees (the OPA push already succeeded), but it does
  // mean this policy will silently fall back to whatever status Postgres
  // already had for it until this succeeds, so it's logged loudly.
  private async persistPolicyStatuses(policies: RegoPolicy[]): Promise<void> {
    if (!this.policyRepository) return;
    await Promise.all(
      policies.map((policy) =>
        this.policyRepository!.upsert(policy).catch((error) => {
          console.error(
            `[OPA Sync] Failed to persist ACTIVE status for policy ${policy.id} — it was pushed to OPA but Postgres still thinks it's ${policy.status === "ACTIVE" ? "not ACTIVE" : policy.status}, so it will not be enforced by the live query path until this is retried:`,
            error
          );
        })
      )
    );
  }

  async rollback(toRevision?: string): Promise<boolean> {
    const targetBundle = toRevision
      ? this.bundles.find((b) => b.revision === toRevision && b.status === "ACTIVE")
      : this.bundles.filter((b) => b.status === "ACTIVE").slice(-2)[0];

    if (!targetBundle) return false;

    const result = await this.deployBundle(targetBundle.id);
    return result.success;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sync & Health
  // ─────────────────────────────────────────────────────────────────────────

  async syncIfChanged(): Promise<boolean> {
    const validPolicies = Array.from(this.policies.values()).filter(
      (p) => p.status === "VALIDATED"
    );

    if (validPolicies.length === 0) return false;

    const bundle = await this.buildBundle();
    if (bundle.contentHash === this.getActiveBundleHash()) return false;

    const result = await this.deployBundle(bundle.id);
    return result.success;
  }

  getMetrics(): SyncMetrics {
    const healthyCount = Array.from(this.instances.values()).filter(
      (i) => i.status === "HEALTHY"
    ).length;

    const pendingChanges = Array.from(this.policies.values()).filter(
      (p) => p.status === "VALIDATED" || p.status === "DRAFT"
    ).length;

    return {
      status: this.status,
      activeBundleRevision: this.activeBundleRevision,
      instanceCount: this.instances.size,
      healthyInstances: healthyCount,
      lastSyncAt: this.lastSyncAt?.toISOString() ?? null,
      lastSyncDurationMs: this.lastSyncDurationMs,
      syncCount: this.syncCount,
      syncErrors: this.syncErrors,
      policyCount: this.policies.size,
      pendingChanges
    };
  }

  getInstances(): OpaInstance[] {
    return Array.from(this.instances.values());
  }

  getBundles(): PolicyBundle[] {
    return [...this.bundles];
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Private
  // ─────────────────────────────────────────────────────────────────────────

  private getActiveBundleHash(): string | null {
    const active = this.bundles.find(
      (b) => b.revision === this.activeBundleRevision
    );
    return active?.contentHash ?? null;
  }

  private async pushBundleToInstance(
    instance: OpaInstance,
    bundle: PolicyBundle
  ): Promise<void> {
    // OPA Bundle API: PUT policies individually via the Policy API
    // or push a complete bundle via the Bundle plugin
    for (const policy of bundle.policies) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

      try {
        const url = `${instance.url}/v1/policies/${policy.path}`;
        const response = await this.fetcher(url, {
          method: "PUT",
          headers: {
            "Content-Type": "text/plain"
          },
          body: policy.rego,
          signal: controller.signal
        });

        if (!response.ok) {
          const errorBody = await response.text().catch(() => "");
          throw new Error(
            `OPA returned HTTP ${response.status}: ${errorBody.slice(0, 200)}`
          );
        }
      } finally {
        clearTimeout(timeout);
      }
    }

    // Push data files if any
    for (const dataFile of bundle.dataFiles) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

      try {
        const url = `${instance.url}/v1/data/${dataFile.path}`;
        const response = await this.fetcher(url, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(dataFile.content),
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`OPA data push failed: HTTP ${response.status}`);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  private async checkAllInstanceHealth(): Promise<void> {
    for (const [, instance] of this.instances) {
      await this.checkInstanceHealth(instance);
    }

    const allHealthy = Array.from(this.instances.values()).every(
      (i) => i.status === "HEALTHY"
    );
    const anyHealthy = Array.from(this.instances.values()).some(
      (i) => i.status === "HEALTHY"
    );

    if (allHealthy) {
      this.status = "HEALTHY";
    } else if (anyHealthy) {
      this.status = "DEGRADED";
    } else {
      this.status = "ERROR";
    }
  }

  private async checkInstanceHealth(instance: OpaInstance): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const response = await this.fetcher(`${instance.url}/health`, {
        method: "GET",
        signal: controller.signal
      });

      instance.lastHealthCheck = new Date().toISOString();
      instance.status = response.ok ? "HEALTHY" : "DEGRADED";
    } catch {
      instance.status = "OFFLINE";
      instance.lastHealthCheck = new Date().toISOString();
    } finally {
      clearTimeout(timeout);
    }
  }
}
