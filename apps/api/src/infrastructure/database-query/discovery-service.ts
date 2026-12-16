import type { CandidateDatabase } from "@federis/contracts";
import type { RetrievalProvider } from "../../domain/ports.js";
import type { DatabaseCatalogService } from "./database-catalog-service.js";

export type DiscoverDatabasesInput = {
  tenantId: string;
  question: string;
  domains: string[];
  explicitDatabaseMention?: string;
  environment?: string;
  region?: string;
  limit?: number;
};

const EXCLUDED_STATUSES = new Set(["inactive", "deprecated", "schema_sync_failed"]);

// spec section 9.1's 10-step algorithm, steps 3-10 (steps 1-2 — parsing the
// query plan and resolving the caller's tenant/authz context — happen in
// the caller, DatabaseQueryRetrievalProvider, before this is invoked; this
// service never receives a tenantId it wasn't already handed). Vector
// similarity alone never selects a database — see the final ranking below,
// which blends catalog-authoritative signals (tenant scope, explicit name
// match, domain match, health) with OpenSearch/Milvus relevance, and an
// authorization-eligible-but-low-scoring candidate is still preferred over
// an unauthorized high-scoring one because ineligible candidates are
// filtered out entirely in step 1, never merely down-ranked.
export class DiscoveryService {
  constructor(
    private readonly catalogService: DatabaseCatalogService,
    private readonly keywordProvider?: RetrievalProvider,
    private readonly semanticProvider?: RetrievalProvider
  ) {}

  async discoverDatabases(input: DiscoverDatabasesInput): Promise<CandidateDatabase[]> {
    const catalog = await this.catalogService.list(input.tenantId, {
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.region ? { region: input.region } : {})
    });

    // Step: mandatory access/eligibility filter. RLS on federis_database_catalog
    // already scoped `catalog` to input.tenantId — this additionally drops
    // anything not currently query-eligible.
    const eligible = catalog.filter((entry) => !EXCLUDED_STATUSES.has(entry.status));
    if (eligible.length === 0) return [];

    const [keywordMatches, semanticMatches] = await Promise.all([
      this.searchProvider(this.keywordProvider, input),
      this.searchProvider(this.semanticProvider, input)
    ]);

    const keywordRank = new Map(keywordMatches.map((id, idx) => [id, idx]));
    const semanticRank = new Map(semanticMatches.map((id, idx) => [id, idx]));

    const candidates: CandidateDatabase[] = eligible.map((entry) => {
      const reasons: string[] = [];
      let score = 0.2;
      reasons.push("Registered and eligible in the tenant's database catalog");

      const domainOverlap = input.domains.some((domain) =>
        entry.businessDomains.some((entryDomain) => entryDomain.toLowerCase() === domain.toLowerCase())
      );
      if (domainOverlap) {
        score += 0.25;
        reasons.push(`Matches business domain(s): ${entry.businessDomains.join(", ")}`);
      }

      if (
        input.explicitDatabaseMention &&
        (entry.displayName.toLowerCase().includes(input.explicitDatabaseMention.toLowerCase()) ||
          entry.databaseId.toLowerCase().includes(input.explicitDatabaseMention.toLowerCase()))
      ) {
        score += 0.3;
        reasons.push(`Explicitly named by the user ("${input.explicitDatabaseMention}")`);
      }

      const kwIdx = keywordRank.get(entry.databaseId);
      if (kwIdx !== undefined) {
        score += Math.max(0.05, 0.2 - kwIdx * 0.03);
        reasons.push("Keyword/exact match in the database catalog search index");
      }

      const semIdx = semanticRank.get(entry.databaseId);
      if (semIdx !== undefined) {
        score += Math.max(0.03, 0.15 - semIdx * 0.02);
        reasons.push("Semantically relevant per vector search over catalog descriptions");
      }

      if (entry.healthStatus === "healthy") {
        score += 0.05;
        reasons.push("Health check: healthy");
      } else if (entry.healthStatus === "degraded" || entry.healthStatus === "unknown") {
        score -= 0.1;
        reasons.push(`Health check: ${entry.healthStatus} (penalized, not excluded)`);
      } else if (entry.healthStatus === "unreachable") {
        score -= 0.4;
        reasons.push("Health check: unreachable (heavily penalized)");
      }

      if (entry.status !== "active") {
        score -= 0.2;
        reasons.push(`Status is "${entry.status}", not yet active`);
      }

      return { databaseId: entry.databaseId, score: Math.max(0, Math.min(1, score)), reasons };
    });

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, input.limit ?? 5);
  }

  private async searchProvider(
    provider: RetrievalProvider | undefined,
    input: DiscoverDatabasesInput
  ): Promise<string[]> {
    if (!provider) return [];
    try {
      const matches = await provider.search({
        question: input.question,
        tenantId: input.tenantId,
        allowedRegions: ["IN", "US", "EU", "GLOBAL"],
        maxClassification: "TOP_SECRET",
        blockedSourceTypes: [],
        limit: 10
      });
      // The catalog indexer (see wireDatabaseCatalogSearchSync in
      // database-query-retrieval-provider.ts) stamps document.id as the
      // literal databaseId, so no separate id-mapping lookup is needed here.
      return matches.map((match) => match.document.id);
    } catch {
      // Discovery degrades gracefully to catalog-only ranking — a search
      // backend outage must never block database discovery entirely.
      return [];
    }
  }
}
