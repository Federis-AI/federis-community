// UserEnrichmentProvider — fetches additional user attributes from an external
// directory (LDAP, SCIM, HR system) at query time.
//
// Enriched attributes supplement JWT claims with:
//   - department (from HR system — overrides JWT claim if present)
//   - clearance (from HR/security system — can elevate or restrict)
//   - costCenter (for quota attribution)
//   - additionalRoles (from LDAP group memberships not in the JWT)
//   - allowedDataDomains (from SCIM provisioning)
//
// The enriched user is cached per userId with a short TTL (30s) to avoid
// a directory round-trip on every request while staying fresh.

import type { User } from "@federis/contracts";

export type EnrichmentSource = "disabled" | "http" | "mock";

export type EnrichedAttributes = {
  department?: string;
  clearance?: string;
  costCenter?: string;
  additionalRoles?: string[];
  allowedDataDomains?: string[];
  enrichedAt: string;
  source: string;
};

export interface UserEnrichmentProvider {
  enrich(userId: string, tenantId: string): Promise<EnrichedAttributes | null>;
}

export class DisabledUserEnrichmentProvider implements UserEnrichmentProvider {
  async enrich(): Promise<null> { return null; }
}

export class MockUserEnrichmentProvider implements UserEnrichmentProvider {
  async enrich(userId: string, tenantId: string): Promise<EnrichedAttributes> {
    return {
      department: "platform-engineering",
      clearance: "SECRET",
      costCenter: `CC-${tenantId.slice(0, 6).toUpperCase()}`,
      additionalRoles: ["analyst"],
      allowedDataDomains: ["internal", "public"],
      enrichedAt: new Date().toISOString(),
      source: "mock-enrichment"
    };
  }
}

const ENRICHMENT_TTL_MS = 30_000;

export class HttpUserEnrichmentProvider implements UserEnrichmentProvider {
  private readonly cache = new Map<string, { attrs: EnrichedAttributes; cachedAt: number }>();

  constructor(
    private readonly options: {
      endpoint: string;
      apiKey?: string;
      timeoutMs: number;
      fetcher: typeof fetch;
    }
  ) {}

  async enrich(userId: string, tenantId: string): Promise<EnrichedAttributes | null> {
    const cacheKey = `${tenantId}:${userId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < ENRICHMENT_TTL_MS) {
      return cached.attrs;
    }

    try {
      const url = new URL(`/v1/users/${encodeURIComponent(userId)}/attributes`, this.options.endpoint);
      url.searchParams.set("tenantId", tenantId);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
      const response = await this.options.fetcher(url, {
        headers: {
          "accept": "application/json",
          ...(this.options.apiKey ? { "x-api-key": this.options.apiKey } : {})
        },
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (!response.ok) return null;
      const raw = await response.json() as Partial<EnrichedAttributes>;
      const attrs: EnrichedAttributes = {
        department: typeof raw.department === "string" ? raw.department : undefined,
        clearance: typeof raw.clearance === "string" ? raw.clearance : undefined,
        costCenter: typeof raw.costCenter === "string" ? raw.costCenter : undefined,
        additionalRoles: Array.isArray(raw.additionalRoles) ? raw.additionalRoles as string[] : undefined,
        allowedDataDomains: Array.isArray(raw.allowedDataDomains) ? raw.allowedDataDomains as string[] : undefined,
        enrichedAt: new Date().toISOString(),
        source: this.options.endpoint
      };
      this.cache.set(cacheKey, { attrs, cachedAt: Date.now() });
      return attrs;
    } catch {
      return null; // fail-open: if enrichment unavailable, use JWT claims only
    }
  }
}

// Apply enriched attributes to a User object — enriched values override JWT claims
// only when they are more restrictive or explicitly set by the directory.
export const applyEnrichment = (user: User, attrs: EnrichedAttributes | null): User => {
  if (!attrs) return user;
  return {
    ...user,
    ...(attrs.department ? { department: attrs.department } : {}),
    ...(attrs.allowedDataDomains && attrs.allowedDataDomains.length > 0
      ? { allowedDataDomains: attrs.allowedDataDomains }
      : {}),
    ...(attrs.additionalRoles && attrs.additionalRoles.length > 0
      ? { allowedModels: [...new Set([...user.allowedModels, ...attrs.additionalRoles])] }
      : {})
  };
};

export const buildUserEnrichmentProvider = (options: {
  mode: EnrichmentSource;
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetcher: typeof fetch;
}): UserEnrichmentProvider => {
  switch (options.mode) {
    case "http":
      if (!options.endpoint) throw new Error("HTTP enrichment mode requires an endpoint.");
      return new HttpUserEnrichmentProvider({
        endpoint: options.endpoint,
        apiKey: options.apiKey,
        timeoutMs: options.timeoutMs ?? 500,
        fetcher: options.fetcher
      });
    case "mock":
      return new MockUserEnrichmentProvider();
    default:
      return new DisabledUserEnrichmentProvider();
  }
};
