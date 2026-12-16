import type { DocumentRecord } from "@federis/contracts";
import type { Classification } from "@federis/contracts";
import type { RetrievalProvider, RetrievalSearchInput, RetrievalSearchMatch } from "../domain/ports.js";
import type { CBSConnector } from "./cbs/cbs-connector.js";
import type { CBSEntityType } from "./cbs/cbs-connector.js";
import { CBSUnavailableError } from "./cbs/cbs-connector.js";

// Map a dataDomainId string to a CBS entity type.
// Convention: domain IDs containing a CBS entity keyword resolve to that entity.
// Bank integration engineers extend this map as new domains are onboarded.
const DOMAIN_ENTITY_MAP: Record<string, CBSEntityType> = {
  account: "account",
  accounts: "account",
  loan: "loan",
  loans: "loan",
  loan_portfolio: "loan",
  customer: "customer",
  customers: "customer",
  transaction: "transaction",
  transactions: "transaction",
  npa: "npa",
  npa_accounts: "npa",
  provision: "provision",
  provisions: "provision"
};

const inferEntityFromDomain = (dataDomainId: string): CBSEntityType | null => {
  const normalised = dataDomainId.toLowerCase().replace(/^domain_/, "");
  for (const [key, entity] of Object.entries(DOMAIN_ENTITY_MAP)) {
    if (normalised === key || normalised.includes(key)) {
      return entity;
    }
  }
  return null;
};

export class CBSRetrievalProvider implements RetrievalProvider {
  constructor(
    private readonly connector: CBSConnector,
    private readonly defaultClassification: Classification = "CONFIDENTIAL"
  ) {}

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    // A live source never takes part in the sovereignty audit lookup.
    if (input.purpose === "audit") return [];
    // Extract entity type from dataDomainId (e.g. "domain_loan_portfolio" → "loan")
    const entity = inferEntityFromDomain(input.dataDomainId ?? "");
    if (!entity) return []; // domain not handled by CBS — not an error

    try {
      const result = await this.connector.query({
        entity,
        filters: { tenantId: input.tenantId ?? "", query: input.question },
        fields: ["*"],
        maxRows: input.limit,
        classification: input.maxClassification
      });

      return result.records.map((record, idx): RetrievalSearchMatch => ({
        document: {
          id: `cbs_${this.connector.id}_${idx}`,
          tenantId: input.tenantId,
          title: `${entity.toUpperCase()} Record — ${result.connectorId}`,
          // Compact, not pretty-printed: this is the FULL body sent to the
          // LLM verbatim (see buildEvidenceText in inference-provider.ts),
          // and 2-space indentation added ~30-40% extra prompt tokens for
          // zero informational gain — a real contributor to hitting the
          // Foundry deployment's TPM rate limit under interactive load.
          body: JSON.stringify(record),
          region: input.allowedRegions[0] ?? "IN",
          classification: this.defaultClassification,
          department: "core-banking",
          sourceType: "PARTNER_FEED",
          createdAt: result.dataAsOf,
          tags: ["cbs", entity, this.connector.system],
          reliabilityScore: result.partial ? 0.6 : 0.9,
          dataDomainId: input.dataDomainId
        } satisfies DocumentRecord,
        score: 0.85 - idx * 0.05,
        excerpt: Object.entries(record)
          .slice(0, 3)
          .map(([k, v]) => `${k}: ${v}`)
          .join(", ")
      }));
    } catch (err) {
      if (err instanceof CBSUnavailableError) throw err; // propagate fail-closed
      return []; // unexpected error — fail-open for retrieval (CBS is supplementary)
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return [];
  }

  async upsertDocuments(): Promise<void> {
    // CBS is read-only — no-op
  }

  async describe() {
    return {
      id: `cbs-${this.connector.id}`,
      mode: "iceberg" as const,
      indexedDocuments: 0,
      capabilities: ["cbs-live-query"]
    };
  }
}
