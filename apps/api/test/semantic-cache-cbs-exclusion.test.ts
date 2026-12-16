import { describe, expect, it } from "vitest";
import type { RetrievalResult } from "@federis/contracts";

import { hasUncachableLiveSource } from "../src/application/query-service.js";

// CBSRetrievalProvider (cbs-retrieval-provider.ts) queries core-banking
// records live on every request and is never "ingested" — there's no
// document-set-changed event for it, so ingestion-worker's
// invalidateForDataDomain() (which correctly invalidates file-ingested
// content) never fires for this data. Caching a credit-score/KYC-status/
// loan-status answer for up to the semantic cache's TTL, with no way to
// invalidate it early, would mean serving stale regulated financial data
// after the underlying record changes. query-service.ts must never store
// such an answer in the semantic cache, identified by the "cbs_" id prefix
// CBSRetrievalProvider assigns (`cbs_${connectorId}_${idx}`).
const baseRetrieval: RetrievalResult = {
  query: "does not matter for this predicate",
  documents: [],
  citations: [],
  reasoning: [],
  searchedRegions: ["IN"],
  excludedDocumentIds: [],
  evidenceScore: 0.9
};

describe("hasUncachableLiveSource", () => {
  it("is false when no retrieved document came from a CBS connector", () => {
    const retrieval: RetrievalResult = {
      ...baseRetrieval,
      documents: [
        {
          id: "doc_policy_circular_42",
          tenantId: "federis_internal",
          title: "RBI Circular on KYC",
          body: "...",
          region: "IN",
          classification: "CONFIDENTIAL",
          sourceType: "POLICY_CIRCULAR",
          createdAt: new Date().toISOString(),
          tags: [],
          reliabilityScore: 0.9
        }
      ]
    };
    expect(hasUncachableLiveSource(retrieval)).toBe(false);
  });

  it("is true when any retrieved document is CBS-sourced (id prefix 'cbs_')", () => {
    const retrieval: RetrievalResult = {
      ...baseRetrieval,
      documents: [
        {
          id: "doc_policy_circular_42",
          tenantId: "federis_internal",
          title: "RBI Circular on KYC",
          body: "...",
          region: "IN",
          classification: "CONFIDENTIAL",
          sourceType: "POLICY_CIRCULAR",
          createdAt: new Date().toISOString(),
          tags: [],
          reliabilityScore: 0.9
        },
        {
          id: "cbs_bank-core_0",
          tenantId: "federis_internal",
          title: "LOAN Record — bank-core",
          body: "{\"loanId\":\"LN-2026-1000\",\"creditScore\":620}",
          region: "IN",
          classification: "CONFIDENTIAL",
          sourceType: "PARTNER_FEED",
          department: "core-banking",
          createdAt: new Date().toISOString(),
          tags: ["cbs", "loan"],
          reliabilityScore: 0.9
        }
      ]
    };
    expect(hasUncachableLiveSource(retrieval)).toBe(true);
  });

  it("is false for an empty retrieval result", () => {
    expect(hasUncachableLiveSource(baseRetrieval)).toBe(false);
  });
});
