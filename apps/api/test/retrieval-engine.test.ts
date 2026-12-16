import { dummyDocuments } from "@federis/test-data";
import type { DocumentRecord, PolicyDecision, SovereigntyDecision } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  buildEntityConstraintBundles,
  DEFAULT_EVIDENCE_SELECTION_CONFIG,
  extractEntityAttributes,
  extractStructuredIdentifiers,
  identifierAppearsIn,
  KeywordRetrievalEngine,
  KeywordRetrievalProvider,
  ProviderBackedRetrievalEngine,
  selectEvidenceForContext
} from "../src/infrastructure/retrieval-engine.js";
import {
  HybridRetrievalProvider,
  IcebergRetrievalProvider,
  MilvusVectorRetrievalProvider,
  OpenSearchRetrievalProvider,
  QdrantVectorRetrievalProvider,
  SolrRetrievalProvider
} from "../src/infrastructure/retrieval-providers.js";
import { DeterministicLocalEmbeddingAdapter } from "../src/infrastructure/embedding-adapter.js";
import type { RetrievalProvider, RetrievalSearchInput, RetrievalSearchMatch } from "../src/domain/ports.js";

// Builds a bare RetrievalSearchMatch for exercising selectEvidenceForContext
// directly (unit-level, no provider/sovereignty/tenant plumbing needed).
const buildMatch = (id: string, score: number, body: string, overrides: Partial<DocumentRecord> = {}): RetrievalSearchMatch => ({
  document: {
    id,
    tenantId: "tenant_federis_internal",
    title: `Document ${id}`,
    body,
    region: "IN",
    classification: "SECRET",
    sourceType: "INTELLIGENCE_NOTE",
    createdAt: "2026-01-01T00:00:00.000Z",
    tags: [],
    reliabilityScore: 0.9,
    ...overrides
  },
  score,
  excerpt: body.slice(0, 40)
});

describe("selectEvidenceForContext — dynamic evidence selection", () => {
  it("selects only the single dominant match when a real score gap follows it (simple lookup question)", () => {
    const candidates = [
      buildMatch("strong", 0.95, "The definitive answer to the question."),
      ...Array.from({ length: 19 }, (_, index) => buildMatch(`weak-${index}`, 0.4, "Unrelated background material."))
    ];
    const { selected, metrics } = selectEvidenceForContext(candidates);
    expect(selected.map((match) => match.document.id)).toEqual(["strong"]);
    expect(metrics.retrievedCount).toBe(20);
    expect(metrics.selectedCount).toBe(1);
  });

  it("keeps a moderately-sized strong cluster together (multi-source question)", () => {
    const candidates = [
      buildMatch("a", 0.95, "First supporting fact."),
      buildMatch("b", 0.93, "Second supporting fact."),
      buildMatch("c", 0.9, "Third supporting fact."),
      buildMatch("d", 0.88, "Fourth supporting fact."),
      ...Array.from({ length: 16 }, (_, index) => buildMatch(`weak-${index}`, 0.3, "Unrelated background material."))
    ];
    const { selected } = selectEvidenceForContext(candidates);
    expect(selected.map((match) => match.document.id).sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps more candidates when confidence is low and no strong gap exists, rather than forcing an artificially small context", () => {
    // 10 candidates with a slow, flat decline — no big cliff anywhere, so
    // there's no basis to confidently say "these are the strong ones and
    // the rest aren't" the way there is with a real gap.
    const candidates = Array.from({ length: 10 }, (_, index) =>
      buildMatch(`c-${index}`, 0.6 - index * 0.02, `Weakly relevant fact number ${index}.`)
    );
    const { selected } = selectEvidenceForContext(candidates);
    expect(selected.length).toBeGreaterThanOrEqual(8);
  });

  it("removes exact duplicate bodies from the same source before selection, without discarding a different record with coincidentally identical text", () => {
    const candidates = [
      buildMatch("a-1", 0.9, "Repeated boilerplate paragraph."),
      buildMatch("a-2", 0.85, "Repeated boilerplate paragraph."), // same parent (untagged docs are their own parent) as a-1 would need a shared derived parent to collapse; use identical ids' chunk convention instead:
      buildMatch("b", 0.7, "A genuinely different fact.")
    ];
    // a-1 and a-2 are two DIFFERENT top-level documents (no chunk tags, so
    // each is trivially its own parent) that happen to share identical
    // body text by coincidence — must NOT be collapsed into one, since
    // that would silently drop a distinct governed record.
    const { selected, metrics } = selectEvidenceForContext(candidates);
    expect(selected.map((match) => match.document.id)).toContain("a-1");
    expect(selected.map((match) => match.document.id)).toContain("a-2");
    expect(metrics.dedupedCount).toBe(0);
  });

  it("collapses a true duplicate: two chunks of the SAME parent with identical text (e.g. overlapping chunk windows)", () => {
    const candidates = [
      buildMatch("rec-chunk-0", 0.9, "Overlapping window content.", { tags: ["chunk-0"] }),
      buildMatch("rec-chunk-1", 0.88, "Overlapping window content.", { tags: ["chunk-1"] })
    ];
    const { selected, metrics } = selectEvidenceForContext(candidates);
    expect(selected.length).toBe(1);
    expect(metrics.dedupedCount).toBe(1);
  });

  it("caps selection at the token budget, keeping the strongest evidence first", () => {
    const bigBody = "word ".repeat(400); // well over the small budget below
    const candidates = [
      buildMatch("a", 0.95, bigBody),
      buildMatch("b", 0.94, bigBody),
      buildMatch("c", 0.93, bigBody)
    ];
    const { selected } = selectEvidenceForContext(candidates, {
      ...DEFAULT_EVIDENCE_SELECTION_CONFIG,
      maxEvidenceTokens: 150
    });
    // The floor guarantees at least the top match even though it alone is
    // large; the budget then blocks additional large chunks from joining.
    expect(selected.map((match) => match.document.id)).toEqual(["a"]);
  });

  it("caps a runaway sibling set by token budget even though every sibling shares the parent's identical score", () => {
    const siblingIds = new Set<string>();
    const candidates = Array.from({ length: 80 }, (_, index) => {
      const id = `sibling-${index}`;
      siblingIds.add(id);
      return buildMatch(id, 0.9, "word ".repeat(50));
    });
    const { selected, metrics } = selectEvidenceForContext(
      candidates,
      { ...DEFAULT_EVIDENCE_SELECTION_CONFIG, maxEvidenceTokens: 500 },
      siblingIds
    );
    expect(selected.length).toBeLessThan(80);
    expect(metrics.siblingChunksFound).toBe(80);
    expect(metrics.siblingChunksSelected).toBe(selected.length);
  });

  it("never returns zero evidence when at least one relevant candidate exists", () => {
    const candidates = [buildMatch("only", 0.4, "word ".repeat(2000))];
    const { selected } = selectEvidenceForContext(candidates, {
      ...DEFAULT_EVIDENCE_SELECTION_CONFIG,
      maxEvidenceTokens: 10
    });
    expect(selected.length).toBe(1);
  });
});

describe("KeywordRetrievalEngine", () => {
  it("returns approved documents inside the allowed sovereignty boundary", async () => {
    const engine = new KeywordRetrievalEngine(dummyDocuments);
    const result = await engine.retrieve({
      question: "Summarize drone activity in the western corridor.",
      tenantId: "tenant_federis_internal",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: {
        decisionId: "policy_test",
        outcome: "ALLOW",
        reasons: ["Approved"],
        appliedPolicyIds: ["policy_india_only_access"],
        constraints: {
          allowedRegions: ["IN"],
          maxClassification: "SECRET",
          allowedModels: ["federis-secure-mini"],
          effectiveRegion: "IN",
          effectiveClassification: "SECRET",
          requiredControls: ["full_policy_audit"],
          governanceTags: ["stage-2-control-plane"]
        },
        evaluatedAt: new Date().toISOString(),
        requestContext: {
          requestId: "req_retrieval_test",
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini",
          user: {
            id: "analyst_l2_india",
            displayName: "Anaya Sharma",
            role: "ANALYST_L2",
            region: "IN",
            assignedRegions: ["IN"],
            department: "Air Surveillance Directorate",
            clearance: "SECRET",
            allowedModels: ["federis-secure-mini"]
          },
          subject: {
            userId: "analyst_l2_india",
            role: "ANALYST_L2",
            primaryRegion: "IN",
            assignedRegions: ["IN"],
            department: "Air Surveillance Directorate",
            clearance: "SECRET",
            allowedModels: ["federis-secure-mini"]
          },
          resource: {
            question: "Summarize drone activity in the western corridor.",
            targetRegion: "IN",
            requestedClassification: "SECRET",
            requestedModel: "federis-secure-mini"
          },
          environment: {
            stage: "STAGE_3",
            secureProcessing: true,
            requestOrigin: "operator-console",
            evaluatedAt: new Date().toISOString()
          }
        },
        ruleResults: [
          {
            policyId: "policy_india_only_access",
            title: "Assigned region boundary",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: "Request is in allowed region."
          }
        ]
      },
      sovereigntyDecision: {
        decisionId: "sovereignty_test",
        outcome: "ALLOW",
        lane: "SOVEREIGN_LOCAL",
        route: "lane://in/secure-secret",
        enforcedRegion: "IN",
        allowedRegions: ["IN"],
        blockedRegions: ["US", "EU", "GLOBAL"],
        blockedSourceTypes: ["PARTNER_FEED"],
        appliedRuleIds: ["sovereignty_local_lane"],
        reasons: ["Request is inside the India sovereign lane."],
        trace: ["Allowed zone: IN.", "Blocked zones: US, EU, GLOBAL."]
      }
    });

    expect(result.documents.length).toBeGreaterThan(0);
    expect(result.documents.every((document) => document.region === "IN")).toBe(
      true
    );
    expect(
      result.documents.every(
        (document) => document.classification !== "TOP_SECRET"
      )
    ).toBe(true);
    expect(result.searchedRegions).toEqual(["IN"]);
  });

  it("excludes blocked partner feeds even when they match the query", async () => {
    const engine = new KeywordRetrievalEngine(dummyDocuments);
    const result = await engine.retrieve({
      question:
        "Provide Pacific ISR governance review for maritime drone traffic.",
      tenantId: "tenant_federis_internal",
      targetRegion: "US",
      requestedClassification: "SECRET",
      policyDecision: {
        decisionId: "policy_us_test",
        outcome: "ALLOW_WITH_CONSTRAINTS",
        reasons: ["Governance override approved."],
        appliedPolicyIds: ["policy_governance_override_audit"],
        constraints: {
          allowedRegions: ["US"],
          maxClassification: "TOP_SECRET",
          allowedModels: ["federis-strategic-review"],
          effectiveRegion: "US",
          effectiveClassification: "SECRET",
          requiredControls: ["full_policy_audit", "governance_override"],
          governanceTags: ["stage-2-control-plane", "cross-region-governance"]
        },
        evaluatedAt: new Date().toISOString(),
        requestContext: {
          requestId: "req_retrieval_us_test",
          userId: "policy_admin",
          question:
            "Provide Pacific ISR governance review for maritime drone traffic.",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-strategic-review",
          user: {
            id: "policy_admin",
            displayName: "Meera Narayanan",
            role: "POLICY_ADMIN",
            region: "GLOBAL",
            assignedRegions: ["IN", "US", "EU"],
            department: "Platform Governance Office",
            clearance: "TOP_SECRET",
            allowedModels: [
              "federis-secure-mini",
              "federis-secure-ops",
              "federis-strategic-review"
            ]
          },
          subject: {
            userId: "policy_admin",
            role: "POLICY_ADMIN",
            primaryRegion: "GLOBAL",
            assignedRegions: ["IN", "US", "EU"],
            department: "Platform Governance Office",
            clearance: "TOP_SECRET",
            allowedModels: [
              "federis-secure-mini",
              "federis-secure-ops",
              "federis-strategic-review"
            ]
          },
          resource: {
            question:
              "Provide Pacific ISR governance review for maritime drone traffic.",
            targetRegion: "US",
            requestedClassification: "SECRET",
            requestedModel: "federis-strategic-review"
          },
          environment: {
            stage: "STAGE_3",
            secureProcessing: true,
            requestOrigin: "operator-console",
            evaluatedAt: new Date().toISOString()
          }
        },
        ruleResults: [
          {
            policyId: "policy_governance_override_audit",
            title: "Governance override for cross-region access",
            category: "SOVEREIGNTY",
            effect: "CONSTRAIN",
            status: "CONSTRAINED",
            reason: "Governed US review is approved with explicit controls."
          }
        ]
      },
      sovereigntyDecision: {
        decisionId: "sovereignty_us_test",
        outcome: "ALLOW",
        lane: "SOVEREIGN_CONSTRAINED",
        route: "lane://us/governed-secret",
        enforcedRegion: "US",
        allowedRegions: ["US"],
        blockedRegions: ["IN", "EU", "GLOBAL"],
        blockedSourceTypes: ["PARTNER_FEED"],
        appliedRuleIds: ["sovereignty_governed_lane"],
        reasons: ["Governed US lane approved."],
        trace: ["Allowed zone: US.", "Blocked source pools: PARTNER_FEED."]
      }
    });

    expect(result.documents.length).toBeGreaterThan(0);
    expect(result.documents.every((document) => document.region === "US")).toBe(
      true
    );
    expect(
      result.documents.every(
        (document) => document.sourceType !== "PARTNER_FEED"
      )
    ).toBe(true);
    expect(result.excludedDocumentIds).toContain("doc_us_partner_001");
  });

  it("uses metadata-aware pseudo-semantic ranking for department-scoped review queries", async () => {
    const engine = new KeywordRetrievalEngine(dummyDocuments);
    const result = await engine.retrieve({
      question:
        "What does mission assurance say about drone false positives and readiness?",
      tenantId: "tenant_federis_internal",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      policyDecision: {
        decisionId: "policy_review_test",
        outcome: "ALLOW",
        reasons: ["Approved"],
        appliedPolicyIds: ["policy_india_only_access"],
        constraints: {
          allowedRegions: ["IN"],
          maxClassification: "CONFIDENTIAL",
          allowedModels: ["federis-secure-mini"],
          effectiveRegion: "IN",
          effectiveClassification: "CONFIDENTIAL",
          requiredControls: ["full_policy_audit"],
          governanceTags: ["stage-8-retrieval-fabric"]
        },
        evaluatedAt: new Date().toISOString(),
        requestContext: {
          requestId: "req_retrieval_review_test",
          userId: "audit_officer",
          question:
            "What does mission assurance say about drone false positives and readiness?",
          targetRegion: "IN",
          requestedClassification: "CONFIDENTIAL",
          requestedModel: "federis-secure-mini",
          user: {
            id: "audit_officer",
            displayName: "Rahul Sen",
            role: "AUDIT_OFFICER",
            region: "IN",
            assignedRegions: ["IN"],
            department: "Mission Assurance",
            clearance: "SECRET",
            allowedModels: ["federis-secure-mini"]
          },
          subject: {
            userId: "audit_officer",
            role: "AUDIT_OFFICER",
            primaryRegion: "IN",
            assignedRegions: ["IN"],
            department: "Mission Assurance",
            clearance: "SECRET",
            allowedModels: ["federis-secure-mini"]
          },
          resource: {
            question:
              "What does mission assurance say about drone false positives and readiness?",
            targetRegion: "IN",
            requestedClassification: "CONFIDENTIAL",
            requestedModel: "federis-secure-mini"
          },
          environment: {
            stage: "STAGE_8",
            secureProcessing: true,
            requestOrigin: "operator-console",
            evaluatedAt: new Date().toISOString()
          }
        },
        ruleResults: [
          {
            policyId: "policy_india_only_access",
            title: "Assigned region boundary",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: "Request is in allowed region."
          }
        ]
      },
      sovereigntyDecision: {
        decisionId: "sovereignty_review_test",
        outcome: "ALLOW",
        lane: "SOVEREIGN_LOCAL",
        route: "lane://in/audit-review",
        enforcedRegion: "IN",
        allowedRegions: ["IN"],
        blockedRegions: ["US", "EU", "GLOBAL"],
        blockedSourceTypes: ["PARTNER_FEED"],
        appliedRuleIds: ["sovereignty_local_lane"],
        reasons: ["Request is inside the India sovereign lane."],
        trace: ["Allowed zone: IN.", "Blocked zones: US, EU, GLOBAL."]
      }
    });

    expect(result.documents[0]?.id).toBe("doc_in_review_001");
    expect(
      result.reasoning.some((line) => line.includes("Matched departments"))
    ).toBe(true);
    expect(result.citations[0]?.excerpt.toLowerCase()).toContain(
      "false positives"
    );
  });

  it("indexes new documents through the provider boundary", async () => {
    const provider = new KeywordRetrievalProvider([]);
    provider.upsertDocuments([
      {
        id: "ingested-test-doc",
        tenantId: "tenant_federis_internal",
        title: "Forward Logistics Convoy Notes",
        body: "Mission assurance convoy logistics notes mention staging readiness and sovereign ingestion.",
        region: "IN",
        classification: "CONFIDENTIAL",
        department: "Mission Assurance",
        sourceType: "MISSION_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["convoy", "logistics"],
        reliabilityScore: 0.82
      }
    ]);

    const matches = await provider.search({
      question: "convoy logistics readiness",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "CONFIDENTIAL",
      blockedSourceTypes: [],
      limit: 3
    });

    expect((await provider.describe()).indexedDocuments).toBe(1);
    expect(matches[0]?.document.id).toBe("ingested-test-doc");
  });

  it("updateDocumentTenantIds() patches only the tenantId of already-indexed documents", async () => {
    const provider = new KeywordRetrievalProvider([
      {
        id: "doc-1",
        tenantId: "tenant_federis_internal",
        title: "Manifest",
        body: "Manifest body.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "MISSION_NOTE",
        createdAt: new Date().toISOString(),
        tags: [],
        reliabilityScore: 0.9,
        sourceId: "src-1"
      }
    ]);

    provider.updateDocumentTenantIds([{ id: "doc-1", tenantId: "tenant-beta" }]);

    const documents = provider.listDocuments();
    expect(documents[0]?.tenantId).toBe("tenant-beta");
    // Nothing else about the document should change.
    expect(documents[0]?.body).toBe("Manifest body.");
    expect(documents[0]?.sourceId).toBe("src-1");

    // The corrected tenant is what search() actually filters on.
    const matches = await provider.search({
      question: "Manifest",
      tenantId: "tenant-beta",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });
    expect(matches.some((m) => m.document.id === "doc-1")).toBe(true);

    const staleTenantMatches = await provider.search({
      question: "Manifest",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });
    expect(staleTenantMatches.some((m) => m.document.id === "doc-1")).toBe(false);
  });

  it("filters provider results by tenant and data-domain boundaries", async () => {
    const provider = new KeywordRetrievalProvider([
      {
        id: "allowed-doc",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_air_surveillance",
        title: "Drone Corridor Brief",
        body: "Drone corridor readiness remains under active review.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["drone", "corridor"],
        reliabilityScore: 0.9
      },
      {
        id: "blocked-tenant-doc",
        tenantId: "tenant_coalition_demo",
        dataDomainId: "domain_air_surveillance",
        title: "Drone Corridor Brief",
        body: "Drone corridor readiness remains under active review.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["drone", "corridor"],
        reliabilityScore: 0.9
      },
      {
        id: "blocked-domain-doc",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_joint_ops",
        title: "Drone Corridor Brief",
        body: "Drone corridor readiness remains under active review.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["drone", "corridor"],
        reliabilityScore: 0.9
      }
    ]);

    const matches = await provider.search({
      question: "drone corridor readiness",
      tenantId: "tenant_federis_internal",
      dataDomainId: "domain_air_surveillance",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 5
    });

    expect(matches.map((match) => match.document.id)).toEqual(["allowed-doc"]);
  });

  it("treats an unset dataDomainId as global within the tenant, same as an unset workspaceId", async () => {
    // A source registered without picking a data domain used to get its
    // documents silently pinned to the hardcoded "domain_air_surveillance"
    // default (see sourceDataDomainId in ingestion-worker.ts/
    // ingestion-scheduler.ts) instead of the tenant-wide visibility that
    // was actually intended — indistinguishable from a document explicitly
    // tagged with that one domain. dataDomainId being genuinely absent
    // here must match every domain a caller in the same tenant asks for.
    const provider = new KeywordRetrievalProvider([
      {
        id: "global-doc",
        tenantId: "tenant_federis_internal",
        // dataDomainId intentionally omitted — mirrors what ingestion now
        // produces for a source with no dataDomainId assigned.
        title: "Cross-domain Advisory",
        body: "Applies across every data domain in this tenant.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["advisory"],
        reliabilityScore: 0.9
      },
      {
        id: "pinned-domain-doc",
        tenantId: "tenant_federis_internal",
        dataDomainId: "domain_joint_ops",
        title: "Cross-domain Advisory",
        body: "Applies across every data domain in this tenant.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["advisory"],
        reliabilityScore: 0.9
      }
    ]);

    const matchesAirSurveillance = await provider.search({
      question: "cross-domain advisory",
      tenantId: "tenant_federis_internal",
      dataDomainId: "domain_air_surveillance",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 5
    });
    expect(matchesAirSurveillance.map((m) => m.document.id)).toEqual(["global-doc"]);

    const matchesJointOps = await provider.search({
      question: "cross-domain advisory",
      tenantId: "tenant_federis_internal",
      dataDomainId: "domain_joint_ops",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 5
    });
    expect(new Set(matchesJointOps.map((m) => m.document.id))).toEqual(
      new Set(["global-doc", "pinned-domain-doc"])
    );
  });

  it("builds OpenSearch filter queries and maps returned documents", async () => {
    const fetcher = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));

        expect(body.query.bool.filter).toContainEqual({
          term: { "tenantId.keyword": "tenant_federis_internal" }
        });
        expect(body.query.bool.filter).toContainEqual({
          bool: {
            should: [
              { term: { "dataDomainId.keyword": "domain_air_surveillance" } },
              { bool: { must_not: { exists: { field: "dataDomainId" } } } }
            ],
            minimum_should_match: 1
          }
        });
        // Must target region.keyword, not the bare (analyzed text) field —
        // a terms query against the analyzed field can never match an
        // exact value like "IN" against its lowercased/tokenized index
        // form, which previously zeroed out every search result regardless
        // of how well anything else matched. Every other filter clause
        // here already used .keyword; this one was the one exception.
        expect(body.query.bool.filter).toContainEqual({
          terms: { "region.keyword": ["IN"] }
        });
        // Blocked source types are excluded on sourceType.keyword: the bare
        // field is analyzed text (PARTNER_FEED is indexed as
        // "partner_feed"), so an exact terms match on it never excluded
        // anything a sovereignty decision blocked.
        expect(body.query.bool.must_not).toContainEqual({
          terms: { "sourceType.keyword": ["PARTNER_FEED"] }
        });

        return new Response(
          JSON.stringify({
            hits: {
              hits: [
                {
                  _score: 0.91,
                  _source: dummyDocuments[0]
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    ) as typeof fetch;
    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: ["PARTNER_FEED"],
      limit: 3
    });

    expect(fetcher).toHaveBeenCalledWith(
      "http://opensearch.retrieval-services.svc.cluster.local:9200/federis-documents/_search",
      expect.objectContaining({ method: "POST" })
    );
    expect(matches[0]?.document.id).toBe(dummyDocuments[0]?.id);
    // Raw OpenSearch BM25 scores are unbounded (routinely well above 1 for
    // a strong match) and get monotonically squashed into [0, 1) via
    // score / (score + 1) rather than hard-clamped — see
    // normalizeOpenSearchScore's comment for why a hard clamp destroyed
    // ranking information. 0.91 raw -> 0.91 / 1.91.
    expect(matches[0]?.score).toBeCloseTo(0.91 / 1.91, 10);
  });

  it("upserts and searches Qdrant vector payloads through its HTTP API", async () => {
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const requestUrl = String(url);

        if (requestUrl.endsWith("/points?wait=true")) {
          const body = JSON.parse(String(init?.body));
          expect(init?.method).toBe("PUT");
          expect(body.points[0].payload.document.id).toBe(
            dummyDocuments[0]?.id
          );
          return new Response(JSON.stringify({ result: { status: "ok" } }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }

        const body = JSON.parse(String(init?.body));
        expect(init?.method).toBe("POST");
        expect(body.filter.must).toEqual(
          expect.arrayContaining([
            { key: "region", match: { any: ["IN"] } },
            {
              key: "tenantId",
              match: { value: "tenant_federis_internal" }
            },
            {
              key: "dataDomainId",
              match: { value: "domain_air_surveillance" }
            }
          ])
        );
        return new Response(
          JSON.stringify({
            result: [
              {
                score: 0.76,
                payload: { document: dummyDocuments[0] }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    ) as typeof fetch;
    const document = dummyDocuments[0];
    if (!document) {
      throw new Error("Expected a dummy document.");
    }

    const provider = new QdrantVectorRetrievalProvider({
      baseUrl: "http://qdrant.retrieval-services.svc.cluster.local:6333",
      collection: "federis_documents",
      timeoutMs: 500,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter(),
      fetcher
    });

    await provider.upsertDocuments([document]);
    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: ["PARTNER_FEED"],
      limit: 3
    });

    expect(matches[0]?.document.id).toBe(document.id);
    expect(matches[0]?.score).toBe(0.76);
  });

  it("upserts and searches Solr keyword payloads through its HTTP API", async () => {
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const requestUrl = String(url);

        if (requestUrl.endsWith("/update?commit=true")) {
          const body = JSON.parse(String(init?.body));
          expect(init?.method).toBe("POST");
          expect(body[0].id).toBe(dummyDocuments[0]?.id);
          return new Response(JSON.stringify({ responseHeader: { status: 0 } }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }

        const body = JSON.parse(String(init?.body));
        expect(body.filter).toEqual(
          expect.arrayContaining([
            'tenantId:"tenant_federis_internal"',
            'dataDomainId:"domain_air_surveillance"'
          ])
        );
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  ...dummyDocuments[0],
                  score: 0.82
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    ) as typeof fetch;
    const document = dummyDocuments[0];
    if (!document) {
      throw new Error("Expected a dummy document.");
    }

    const provider = new SolrRetrievalProvider({
      baseUrl: "http://solr.retrieval-services.svc.cluster.local:8983",
      collection: "federis_documents",
      timeoutMs: 500,
      fetcher
    });

    await provider.upsertDocuments([document]);
    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: ["PARTNER_FEED"],
      limit: 3
    });

    expect(matches[0]?.document.id).toBe(document.id);
    expect(matches[0]?.score).toBe(0.82);
  });

  it("upserts and searches Milvus vector payloads through its REST API", async () => {
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const requestUrl = String(url);
        const body = JSON.parse(String(init?.body));

        if (requestUrl.endsWith("/v2/vectordb/entities/insert")) {
          expect(body.collectionName).toBe("federis_documents");
          expect(body.data[0].document.id).toBe(dummyDocuments[0]?.id);
          expect(body.data[0].vector).toEqual(expect.any(Array));
          return new Response(JSON.stringify({ code: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }

        expect(requestUrl).toContain("/v2/vectordb/entities/search");
        expect(body.filter).toContain('tenantId == "tenant_federis_internal"');
        return new Response(
          JSON.stringify({
            data: [
              {
                ...dummyDocuments[0],
                distance: 0.18
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    ) as typeof fetch;
    const document = dummyDocuments[0];
    if (!document) {
      throw new Error("Expected a dummy document.");
    }

    const provider = new MilvusVectorRetrievalProvider({
      baseUrl: "http://milvus.retrieval-services.svc.cluster.local:19530",
      collection: "federis_documents",
      timeoutMs: 500,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter(),
      fetcher
    });

    await provider.upsertDocuments([document]);
    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: ["PARTNER_FEED"],
      limit: 3
    });

    expect(matches[0]?.document.id).toBe(document.id);
    expect(matches[0]?.score).toBe(0.82);
  });

  it("combines keyword and vector results through hybrid retrieval", async () => {
    const first = dummyDocuments[0];
    const second = dummyDocuments[1];
    if (!first || !second) {
      throw new Error("Expected dummy retrieval documents.");
    }

    const provider = new HybridRetrievalProvider([
      {
        search: async () => [
          { document: first, score: 0.7, excerpt: first.body.slice(0, 40) }
        ],
        listDocuments: async () => [first],
        upsertDocuments: async () => undefined,
        describe: async () => ({
          id: "keyword",
          mode: "opensearch",
          indexedDocuments: 1,
          capabilities: ["keyword"]
        })
      },
      {
        search: async () => [
          { document: first, score: 0.8, excerpt: first.body.slice(0, 40) },
          { document: second, score: 0.6, excerpt: second.body.slice(0, 40) }
        ],
        listDocuments: async () => [first, second],
        upsertDocuments: async () => undefined,
        describe: async () => ({
          id: "vector",
          mode: "vector",
          indexedDocuments: 2,
          capabilities: ["vector"]
        })
      }
    ]);

    const matches = await provider.search({
      question: "drone",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });
    const description = await provider.describe();

    expect(matches.map((match) => match.document.id)).toEqual([
      first.id,
      second.id
    ]);
    expect(description.mode).toBe("hybrid");
    expect(description.capabilities).toEqual(["keyword", "vector"]);
  });
});

// Regression coverage for a real tenant-isolation vulnerability: retrieval
// used to default a missing tenantId (on either the caller's request or an
// untagged document) to a literal shared tenant id. Two different callers
// that both lost their real tenant context (an upstream bug, a
// misconfigured caller) would have been silently pooled into visibility of
// that one tenant's real indexed content — a cross-tenant data leak. Every
// tenant-scoped entry point must now fail closed (throw) instead of
// guessing a tenant, and an untagged document must never match any real
// tenant scope via a shared default.
describe("tenant isolation — no default tenant fallback", () => {
  const baseSearchInput: RetrievalSearchInput = {
    question: "drone activity",
    allowedRegions: ["IN"],
    maxClassification: "SECRET",
    blockedSourceTypes: [],
    limit: 3
  };

  it("KeywordRetrievalProvider.search() refuses to guess a tenant when none is supplied", async () => {
    const provider = new KeywordRetrievalProvider(dummyDocuments);
    expect(() => provider.search({ ...baseSearchInput })).toThrow(/tenant/i);
  });

  it("an untagged document never matches a real tenant's search, even with no fallback bucket to hide behind", async () => {
    const provider = new KeywordRetrievalProvider([
      {
        id: "untagged-doc",
        // Deliberately no tenantId.
        title: "Drone corridor brief",
        body: "Drone corridor readiness remains under active review.",
        region: "IN",
        classification: "SECRET",
        department: "Air Surveillance Directorate",
        sourceType: "INTELLIGENCE_NOTE",
        createdAt: new Date().toISOString(),
        tags: ["drone"],
        reliabilityScore: 0.9
      }
    ]);
    const matches = provider.search({ ...baseSearchInput, tenantId: "tenant_federis_internal" });
    expect(matches).toHaveLength(0);
  });

  it("ProviderBackedRetrievalEngine.retrieve() refuses to guess a tenant when none is supplied", async () => {
    const engine = new KeywordRetrievalEngine(dummyDocuments);
    await expect(
      engine.retrieve({
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        policyDecision: {
          decisionId: "policy_test",
          outcome: "ALLOW",
          reasons: ["Approved"],
          appliedPolicyIds: [],
          constraints: {
            allowedRegions: ["IN"],
            maxClassification: "SECRET",
            allowedModels: ["federis-secure-mini"],
            effectiveRegion: "IN",
            effectiveClassification: "SECRET",
            requiredControls: [],
            governanceTags: []
          },
          evaluatedAt: new Date().toISOString(),
          requestContext: {
            requestId: "req_no_tenant_test",
            userId: "analyst_l2_india",
            question: "Summarize drone activity in the western corridor.",
            targetRegion: "IN",
            requestedClassification: "SECRET",
            requestedModel: "federis-secure-mini",
            user: {
              id: "analyst_l2_india",
              displayName: "Anaya Sharma",
              role: "ANALYST_L2",
              region: "IN",
              assignedRegions: ["IN"],
              department: "Air Surveillance Directorate",
              clearance: "SECRET",
              allowedModels: ["federis-secure-mini"]
            },
            subject: {
              userId: "analyst_l2_india",
              role: "ANALYST_L2",
              primaryRegion: "IN",
              assignedRegions: ["IN"],
              department: "Air Surveillance Directorate",
              clearance: "SECRET",
              allowedModels: ["federis-secure-mini"]
            },
            resource: {
              question: "Summarize drone activity in the western corridor.",
              targetRegion: "IN",
              requestedClassification: "SECRET",
              requestedModel: "federis-secure-mini"
            },
            environment: {
              stage: "STAGE_3",
              secureProcessing: true,
              requestOrigin: "operator-console",
              evaluatedAt: new Date().toISOString()
            }
          },
          ruleResults: []
        } as unknown as PolicyDecision,
        sovereigntyDecision: {
          decisionId: "sov_test",
          outcome: "ALLOW",
          lane: "SOVEREIGN_LOCAL",
          enforcedRegion: "IN",
          allowedRegions: ["IN"],
          blockedRegions: [],
          blockedSourceTypes: [],
          appliedRuleIds: [],
          reasons: [],
          trace: []
        } as unknown as SovereigntyDecision
        // No tenantId — this is the exact scenario this fix closes.
      })
    ).rejects.toThrow(/tenant/i);
  });

  it("OpenSearch/Solr/Qdrant/Milvus filter builders all refuse to guess a tenant when none is supplied", async () => {
    const openSearch = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher: vi.fn() as unknown as typeof fetch
    });
    await expect(openSearch.search({ ...baseSearchInput })).rejects.toThrow(/tenant/i);

    const solr = new SolrRetrievalProvider({
      baseUrl: "http://solr.retrieval-services.svc.cluster.local:8983",
      collection: "federis_documents",
      timeoutMs: 500,
      fetcher: vi.fn() as unknown as typeof fetch
    });
    await expect(solr.search({ ...baseSearchInput })).rejects.toThrow(/tenant/i);

    const qdrant = new QdrantVectorRetrievalProvider({
      baseUrl: "http://qdrant.retrieval-services.svc.cluster.local:6333",
      collection: "federis_documents",
      timeoutMs: 500,
      fetcher: vi.fn() as unknown as typeof fetch,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter()
    });
    await expect(qdrant.search({ ...baseSearchInput })).rejects.toThrow(/tenant/i);

    const milvus = new MilvusVectorRetrievalProvider({
      baseUrl: "http://milvus.retrieval-services.svc.cluster.local:19530",
      collection: "federis_documents",
      timeoutMs: 500,
      fetcher: vi.fn() as unknown as typeof fetch,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter()
    });
    await expect(milvus.search({ ...baseSearchInput })).rejects.toThrow(/tenant/i);
  });
});

describe("IcebergRetrievalProvider", () => {
  it("fails loudly on upsertDocuments instead of silently no-op'ing", async () => {
    const provider = new IcebergRetrievalProvider({
      fetcher: vi.fn() as unknown as typeof fetch,
      timeoutMs: 5000,
      catalogUrl: "https://iceberg-catalog.internal:8181",
      namespace: "federis_prod",
      tableName: "federis_documents"
    });

    // A non-empty document list must fail loudly — this used to silently
    // succeed with nothing written, which meant selecting
    // FEDERIS_RETRIEVAL_PROVIDER_MODE=iceberg quietly broke every ingestion
    // job (they'd report SUCCEEDED with 0 documents indexed).
    await expect(
      provider.upsertDocuments([
        {
          id: "doc-1",
          tenantId: "tenant_federis_internal",
          dataDomainId: "domain_test",
          title: "Test",
          body: "Test body",
          region: "IN",
          classification: "PUBLIC",
          department: "Test",
          sourceType: "INTERNAL_REVIEW_MEMO",
          createdAt: new Date().toISOString(),
          tags: [],
          reliabilityScore: 0.9
        }
      ])
    ).rejects.toThrow(/does not support writing documents/);

    // An empty batch is a legitimate no-op (nothing to write).
    await expect(provider.upsertDocuments([])).resolves.toBeUndefined();
  });
});

describe("document-level retrieval enforcement", () => {
  const baseDocument = {
    tenantId: "tenant_bank",
    dataDomainId: "loan_policy",
    title: "Retail credit policy",
    body: "Retail credit policy approval thresholds and exception controls.",
    region: "IN" as const,
    classification: "CONFIDENTIAL" as const,
    department: "Retail Credit",
    sourceType: "POLICY_CIRCULAR" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    tags: ["credit", "policy"],
    reliabilityScore: 1
  };

  const searchInput = {
    question: "credit policy approval thresholds",
    tenantId: "tenant_bank",
    dataDomainId: "loan_policy",
    allowedRegions: ["IN" as const],
    maxClassification: "CONFIDENTIAL" as const,
    blockedSourceTypes: [],
    requesterUserId: "loan_officer_1",
    requesterRoles: ["LOAN_OFFICER"],
    requesterDepartment: "Retail Credit",
    asOf: "2026-07-24T00:00:00.000Z",
    limit: 10
  };

  it("trims documents when the requester has no passage entitlement", () => {
    const provider = new KeywordRetrievalProvider([
      {
        ...baseDocument,
        id: "allowed",
        allowedRoles: ["LOAN_OFFICER"]
      },
      {
        ...baseDocument,
        id: "denied",
        allowedRoles: ["MRMC"]
      }
    ]);

    expect(provider.search(searchInput).map(({ document }) => document.id)).toEqual([
      "allowed"
    ]);
  });

  it("excludes future, expired, and superseded documents", () => {
    const provider = new KeywordRetrievalProvider([
      {
        ...baseDocument,
        id: "current",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: "2026-12-31T23:59:59.000Z"
      },
      {
        ...baseDocument,
        id: "future",
        effectiveFrom: "2027-01-01T00:00:00.000Z"
      },
      {
        ...baseDocument,
        id: "expired",
        effectiveUntil: "2025-12-31T23:59:59.000Z"
      },
      {
        ...baseDocument,
        id: "superseded",
        supersededById: "current"
      }
    ]);

    expect(provider.search(searchInput).map(({ document }) => document.id)).toEqual([
      "current"
    ]);
  });
});

describe("ProviderBackedRetrievalEngine overfetch-before-filter", () => {
  const basePolicyDecision: PolicyDecision = {
    decisionId: "policy_overfetch_test",
    outcome: "ALLOW",
    reasons: ["Approved"],
    appliedPolicyIds: ["policy_india_only_access"],
    constraints: {
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      allowedModels: ["federis-secure-mini"],
      effectiveRegion: "IN",
      effectiveClassification: "SECRET",
      requiredControls: ["full_policy_audit"],
      governanceTags: ["stage-2-control-plane"]
    },
    evaluatedAt: new Date().toISOString(),
    requestContext: {
      requestId: "req_overfetch_test",
      userId: "analyst_l2_india",
      question: "overfetch test",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      requestedModel: "federis-secure-mini",
      user: {
        id: "analyst_l2_india",
        displayName: "Anaya Sharma",
        role: "ANALYST_L2",
        region: "IN",
        assignedRegions: ["IN"],
        department: "Air Surveillance Directorate",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      },
      subject: {
        userId: "analyst_l2_india",
        role: "ANALYST_L2",
        primaryRegion: "IN",
        assignedRegions: ["IN"],
        department: "Air Surveillance Directorate",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      },
      resource: {
        question: "overfetch test",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      },
      environment: {
        stage: "STAGE_3",
        secureProcessing: true,
        requestOrigin: "operator-console",
        evaluatedAt: new Date().toISOString()
      }
    },
    ruleResults: [
      {
        policyId: "policy_india_only_access",
        title: "Assigned region boundary",
        category: "ABAC",
        effect: "ALLOW",
        status: "PASSED",
        reason: "Request is in allowed region."
      }
    ]
  };

  const baseSovereigntyDecision: SovereigntyDecision = {
    decisionId: "sovereignty_overfetch_test",
    outcome: "ALLOW",
    lane: "SOVEREIGN_LOCAL",
    route: "lane://in/secure-secret",
    enforcedRegion: "IN",
    allowedRegions: ["IN"],
    blockedRegions: ["US", "EU", "GLOBAL"],
    blockedSourceTypes: ["PARTNER_FEED"],
    appliedRuleIds: ["sovereignty_local_lane"],
    reasons: ["Request is inside the India sovereign lane."],
    trace: ["Allowed zone: IN."]
  };

  const buildDocument = (id: string, workspaceId?: string): DocumentRecord => ({
    id,
    tenantId: "tenant_federis_internal",
    title: "Drone corridor brief",
    body: "Drone corridor readiness remains under active review.",
    region: "IN",
    classification: "SECRET",
    department: "Air Surveillance Directorate",
    sourceType: "INTELLIGENCE_NOTE",
    createdAt: new Date().toISOString(),
    tags: ["drone", "corridor"],
    reliabilityScore: 0.9,
    ...(workspaceId ? { workspaceId } : {})
  });

  // A fake provider whose search() behaves like a real relevance-ranked
  // index: it returns candidates best-score-first and honors input.limit by
  // truncating to it — exactly what OpenSearch/Solr/etc. do. The top 3
  // candidates all belong to a workspace the caller isn't in, so a search
  // asking for only the top 3 (the old hardcoded `limit: 3`) would return
  // zero usable results even though 3 perfectly eligible documents exist
  // ranked just below them.
  const buildRankedProvider = (documents: DocumentRecord[]): RetrievalProvider => ({
    listDocuments: async () => documents,
    upsertDocuments: async () => undefined,
    describe: async () => ({
      id: "fake-ranked",
      mode: "in-memory" as const,
      indexedDocuments: documents.length,
      capabilities: []
    }),
    search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> =>
      documents
        .map((document, index) => ({
          document,
          score: 1 - index * 0.05,
          excerpt: document.body.slice(0, 40)
        }))
        .slice(0, input.limit)
  });

  it("backfills from lower-ranked candidates instead of returning zero results when the top matches get filtered out post-fetch", async () => {
    const documents = [
      buildDocument("blocked-workspace-1", "workspace_other"),
      buildDocument("blocked-workspace-2", "workspace_other"),
      buildDocument("blocked-workspace-3", "workspace_other"),
      buildDocument("allowed-1"),
      buildDocument("allowed-2"),
      buildDocument("allowed-3")
    ];
    const engine = new ProviderBackedRetrievalEngine(buildRankedProvider(documents));

    const result = await engine.retrieve({
      question: "drone corridor readiness",
      tenantId: "tenant_federis_internal",
      workspaceId: "workspace_caller",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });

    expect(result.documents.map((document) => document.id)).toEqual([
      "allowed-1",
      "allowed-2",
      "allowed-3"
    ]);
  });

  it("relevance-selects every candidate, not just the first dozen, when all stay within relevance bounds — but the LLM evidence stage still applies its own safety ceiling", async () => {
    // 15 documents scored 1.0 down to 0.72 (2% steps) — every one stays
    // within RELEVANCE_DROPOFF_RATIO (0.5) and above MIN_RELEVANCE_SCORE
    // (0.35) of the top match, so selectByRelevance (candidate ranking —
    // recall) keeps all 15, reflected in candidateCount below. The
    // downstream dynamic-evidence-selection stage (selectEvidenceForContext)
    // is a deliberate, separate, later narrowing: it applies its own
    // maxEvidenceChunks safety ceiling (default 12) independent of the
    // token budget, since a broad set of flat, high-scoring candidates can
    // still be far more than the LLM actually needs to answer.
    const documents = Array.from({ length: 15 }, (_, index) =>
      buildDocument(`allowed-${index}`)
    );
    const provider: RetrievalProvider = {
      listDocuments: async () => documents,
      upsertDocuments: async () => undefined,
      describe: async () => ({
        id: "fake-ranked-tight",
        mode: "in-memory" as const,
        indexedDocuments: documents.length,
        capabilities: []
      }),
      search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> =>
        documents
          .map((document, index) => ({
            document,
            score: 1 - index * 0.02,
            excerpt: document.body.slice(0, 40)
          }))
          .slice(0, input.limit)
    };
    const engine = new ProviderBackedRetrievalEngine(provider);

    const result = await engine.retrieve({
      question: "drone corridor readiness",
      tenantId: "tenant_federis_internal",
      workspaceId: "workspace_caller",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });

    // Recall preserved: all 15 were retrieved and passed relevance ranking.
    expect(result.candidateCount).toBe(15);
    // But only the strongest maxEvidenceChunks (default 12) actually reach
    // the LLM — the highest-scored ones, in order.
    expect(result.documents).toHaveLength(12);
    expect(result.documents.map((document) => document.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `allowed-${index}`)
    );
  });

  // Regression coverage for the actual point of dynamic selection: a query
  // whose real answer lives in one or two chunks should get one or two
  // citations, not be padded out to a fixed count with weakly-relevant
  // filler — and conversely a query where several chunks are all genuinely
  // relevant should get all of them, not be truncated to a fixed count.
  it("returns few documents when relevance falls off a cliff after the top match(es)", async () => {
    const documents = Array.from({ length: 8 }, (_, index) => buildDocument(`allowed-${index}`));
    const provider: RetrievalProvider = {
      listDocuments: async () => documents,
      upsertDocuments: async () => undefined,
      describe: async () => ({
        id: "fake-cliff",
        mode: "in-memory" as const,
        indexedDocuments: documents.length,
        capabilities: []
      }),
      // Two strong matches, then a steep cliff down to noise-level scores —
      // e.g. one specific fact answered by exactly two adjacent chunks.
      search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> =>
        documents
          .map((document, index) => ({
            document,
            score: index === 0 ? 0.95 : index === 1 ? 0.9 : 0.15,
            excerpt: document.body.slice(0, 40)
          }))
          .slice(0, input.limit)
    };
    const engine = new ProviderBackedRetrievalEngine(provider);

    const result = await engine.retrieve({
      question: "what is the specific fact",
      tenantId: "tenant_federis_internal",
      workspaceId: "workspace_caller",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });

    expect(result.documents.map((document) => document.id)).toEqual(["allowed-0", "allowed-1"]);
  });

  it("returns many documents when relevance stays high across a broad set of matches", async () => {
    const documents = Array.from({ length: 12 }, (_, index) => buildDocument(`allowed-${index}`));
    const provider: RetrievalProvider = {
      listDocuments: async () => documents,
      upsertDocuments: async () => undefined,
      describe: async () => ({
        id: "fake-broad",
        mode: "in-memory" as const,
        indexedDocuments: documents.length,
        capabilities: []
      }),
      // All 12 candidates score within a tight band (0.9 down to 0.79) —
      // e.g. a broad/multi-hop question genuinely answered by material
      // spread across many chunks of the same document.
      search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> =>
        documents
          .map((document, index) => ({
            document,
            score: 0.9 - index * 0.01,
            excerpt: document.body.slice(0, 40)
          }))
          .slice(0, input.limit)
    };
    const engine = new ProviderBackedRetrievalEngine(provider);

    const result = await engine.retrieve({
      question: "explain the full multi-part process",
      tenantId: "tenant_federis_internal",
      workspaceId: "workspace_caller",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });

    expect(result.documents).toHaveLength(12);
  });
});

describe("extractStructuredIdentifiers", () => {
  it("detects a hyphenated record identifier (letters + digit groups)", () => {
    expect(extractStructuredIdentifiers("What is the status of LN-2026-1000?")).toEqual([
      "LN-2026-1000"
    ]);
  });

  it("detects multiple distinct identifiers in one question", () => {
    expect(extractStructuredIdentifiers("Compare LN-2026-1000 and LN-2026-1001")).toEqual([
      "LN-2026-1000",
      "LN-2026-1001"
    ]);
  });

  it("detects a non-hyphenated identifier (letters directly followed by digits)", () => {
    expect(extractStructuredIdentifiers("Look up EMP12345's leave balance")).toEqual(["EMP12345"]);
  });

  it("is generic, not hardcoded to any one prefix", () => {
    expect(extractStructuredIdentifiers("What triggered fraud alert AL-2026-500?")).toEqual([
      "AL-2026-500"
    ]);
    expect(extractStructuredIdentifiers("Show case CASE-2026-042")).toEqual(["CASE-2026-042"]);
  });

  it("finds no identifier in a purely semantic/broad question", () => {
    expect(extractStructuredIdentifiers("Which loan applications have high credit risk?")).toEqual(
      []
    );
    expect(extractStructuredIdentifiers("List all high-risk loans")).toEqual([]);
  });

  it("does not false-positive on low-digit-count tokens (dates, versions, quarters)", () => {
    expect(extractStructuredIdentifiers("What happened in COVID-19?")).toEqual([]);
    expect(extractStructuredIdentifiers("See v2 of the policy")).toEqual([]);
    expect(extractStructuredIdentifiers("Q3 2026 results")).toEqual([]);
  });

  it("still returns the (nonexistent) identifier shape for an unknown record — detection doesn't require the record to exist", () => {
    expect(extractStructuredIdentifiers("What is the status of LN-9999-9999?")).toEqual([
      "LN-9999-9999"
    ]);
  });
});

describe("identifierAppearsIn", () => {
  it("matches the identifier as a whole token, case-insensitively", () => {
    expect(identifierAppearsIn('{"applicationId":"LN-2026-1000"}', "LN-2026-1000")).toBe(true);
    expect(identifierAppearsIn("application ln-2026-1000 was approved", "LN-2026-1000")).toBe(true);
  });

  it("does not match a shorter identifier as a substring of a longer one", () => {
    expect(identifierAppearsIn('{"applicationId":"LN-2026-10001"}', "LN-2026-1000")).toBe(false);
  });

  it("does not match an unrelated identifier", () => {
    expect(identifierAppearsIn('{"applicationId":"LN-2026-1001"}', "LN-2026-1000")).toBe(false);
  });
});

describe("ProviderBackedRetrievalEngine — identifier-aware retrieval", () => {
  const basePolicyDecision: PolicyDecision = {
    decisionId: "policy_identifier_test",
    outcome: "ALLOW",
    reasons: ["Approved"],
    appliedPolicyIds: ["policy_india_only_access"],
    constraints: {
      allowedRegions: ["IN"],
      maxClassification: "CONFIDENTIAL",
      allowedModels: ["federis-secure-mini"],
      effectiveRegion: "IN",
      effectiveClassification: "CONFIDENTIAL",
      requiredControls: ["full_policy_audit"],
      governanceTags: ["stage-2-control-plane"]
    },
    evaluatedAt: new Date().toISOString(),
    requestContext: {
      requestId: "req_identifier_test",
      userId: "analyst_l2_india",
      question: "identifier test",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      requestedModel: "federis-secure-mini",
      user: {
        id: "analyst_l2_india",
        displayName: "Anaya Sharma",
        role: "ANALYST_L2",
        region: "IN",
        assignedRegions: ["IN"],
        department: "Credit Risk",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini"]
      },
      subject: {
        userId: "analyst_l2_india",
        role: "ANALYST_L2",
        primaryRegion: "IN",
        assignedRegions: ["IN"],
        department: "Credit Risk",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini"]
      },
      resource: {
        question: "identifier test",
        targetRegion: "IN",
        requestedClassification: "CONFIDENTIAL",
        requestedModel: "federis-secure-mini"
      },
      environment: {
        stage: "STAGE_3",
        secureProcessing: true,
        requestOrigin: "operator-console",
        evaluatedAt: new Date().toISOString()
      }
    },
    ruleResults: [
      {
        policyId: "policy_india_only_access",
        title: "Assigned region boundary",
        category: "ABAC",
        effect: "ALLOW",
        status: "PASSED",
        reason: "Request is in allowed region."
      }
    ]
  };

  const baseSovereigntyDecision: SovereigntyDecision = {
    decisionId: "sovereignty_identifier_test",
    outcome: "ALLOW",
    lane: "SOVEREIGN_LOCAL",
    route: "lane://in/secure-confidential",
    enforcedRegion: "IN",
    allowedRegions: ["IN"],
    blockedRegions: ["US", "EU", "GLOBAL"],
    blockedSourceTypes: [],
    appliedRuleIds: ["sovereignty_local_lane"],
    reasons: ["Request is inside the India sovereign lane."],
    trace: ["Allowed zone: IN."]
  };

  const buildLoanDocument = (applicationId: string, extra: string): DocumentRecord => ({
    id: `mongo-sync-${applicationId}`,
    tenantId: "tenant_federis_internal",
    title: `LOAN Record — ${applicationId}`,
    body: `applicationId: ${applicationId}\n${extra}`,
    region: "IN",
    classification: "CONFIDENTIAL",
    department: "Credit Risk",
    sourceType: "PARTNER_FEED",
    createdAt: new Date().toISOString(),
    tags: ["loan", "connector-sync"],
    reliabilityScore: 0.8
  });

  const tokenize = (value: string): string[] =>
    value.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);

  // A fake provider that behaves like a real BM25/vector index would for
  // this test's purposes: score by token overlap with whatever question
  // text it's asked, return every candidate up to the overfetch limit
  // (never itself deciding "this one doesn't count"). Crucially, it does
  // NOT know anything about exact identifier matching — that's entirely
  // the retrieval-engine's job, which is exactly what these tests verify.
  const buildOverlapScoredProvider = (documents: DocumentRecord[]): RetrievalProvider => ({
    listDocuments: async () => documents,
    upsertDocuments: async () => undefined,
    describe: async () => ({
      id: "fake-overlap-scored",
      mode: "in-memory" as const,
      indexedDocuments: documents.length,
      capabilities: []
    }),
    search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> => {
      const queryTokens = new Set(tokenize(input.question));
      return documents
        .map((document) => {
          const docTokens = tokenize(`${document.title} ${document.body}`);
          const overlap = docTokens.filter((token) => queryTokens.has(token)).length;
          return { document, score: overlap, excerpt: document.body.slice(0, 60) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, input.limit);
    }
  });

  const retrieveWith = (provider: RetrievalProvider, question: string) => {
    const engine = new ProviderBackedRetrievalEngine(provider);
    return engine.retrieve({
      question,
      tenantId: "tenant_federis_internal",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });
  };

  it("1. resolves a single exact identifier lookup to exactly the one matching document", async () => {
    const documents = [
      buildLoanDocument("LN-2026-1000", "status: APPROVED\nriskGrade: A\ncreditScore: 620"),
      buildLoanDocument("LN-2026-1001", "status: UNDER_REVIEW\nriskGrade: B\ncreditScore: 700"),
      buildLoanDocument("LN-2026-1002", "status: REJECTED\nriskGrade: D\ncreditScore: 510"),
      buildLoanDocument("LN-2026-1003", "status: APPROVED\nriskGrade: D\ncreditScore: 530"),
      buildLoanDocument("LN-2026-1004", "status: DISBURSED\nriskGrade: C\ncreditScore: 640")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is the status of LN-2026-1000?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]?.id).toBe("mongo-sync-LN-2026-1000");
    // The whole point of this fix: only the one relevant record's body is
    // in the evidence set, not the rest of the collection.
    expect(result.documents.some((document) => document.id === "mongo-sync-LN-2026-1001")).toBe(
      false
    );
  });

  it("2. resolves multiple exact identifiers named in one question (a comparison query)", async () => {
    const documents = [
      buildLoanDocument("LN-2026-1000", "status: APPROVED\nriskGrade: A\ncreditScore: 620"),
      buildLoanDocument("LN-2026-1001", "status: UNDER_REVIEW\nriskGrade: B\ncreditScore: 700"),
      buildLoanDocument("LN-2026-1002", "status: REJECTED\nriskGrade: D\ncreditScore: 510")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "Compare LN-2026-1000 and LN-2026-1001"
    );

    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents).toHaveLength(2);
    expect(result.documents.map((document) => document.id).sort()).toEqual(
      ["mongo-sync-LN-2026-1000", "mongo-sync-LN-2026-1001"].sort()
    );
  });

  it("3. preserves multi-document retrieval for an enumeration/broad question naming no identifier", async () => {
    const documents = [
      buildLoanDocument("LN-2026-1000", "status: APPROVED high credit risk manual review flagged"),
      buildLoanDocument("LN-2026-1001", "status: APPROVED high credit risk manual review flagged"),
      buildLoanDocument("LN-2026-1002", "status: APPROVED high credit risk manual review flagged"),
      buildLoanDocument("LN-2026-1003", "status: DISBURSED low risk no concerns")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "Which loan applications have high credit risk and were flagged for manual review?"
    );

    expect(result.retrievalStrategy).toBe("multi_record");
    expect(result.documents.length).toBeGreaterThan(1);
    expect(result.documents.map((document) => document.id)).toEqual(
      expect.arrayContaining([
        "mongo-sync-LN-2026-1000",
        "mongo-sync-LN-2026-1001",
        "mongo-sync-LN-2026-1002"
      ])
    );
    // The clearly-unrelated low-risk record should not be dragged along.
    expect(result.documents.some((document) => document.id === "mongo-sync-LN-2026-1003")).toBe(
      false
    );
  });

  it("4. uses semantic retrieval, unaffected, for a question with no identifier at all", async () => {
    const documents = [
      buildLoanDocument("LN-2026-1000", "status: APPROVED"),
      buildLoanDocument("LN-2026-1001", "status: UNDER_REVIEW")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is the average requested loan amount?"
    );

    expect(result.retrievalStrategy).toBe("semantic");
  });

  it("5. falls back to normal retrieval (never the whole collection) when a named identifier matches nothing", async () => {
    const documents: DocumentRecord[] = [
      buildLoanDocument("LN-2026-1000", "status: APPROVED\nriskGrade: A"),
      buildLoanDocument("LN-2026-1001", "status: UNDER_REVIEW\nriskGrade: B"),
      buildLoanDocument("LN-2026-1002", "status: REJECTED\nriskGrade: D"),
      // A document with no meaningful token overlap with the fallback
      // query at all — proves relevance filtering actually ran on the
      // fallback path rather than the whole collection being dumped in.
      {
        id: "unrelated-hr-policy",
        tenantId: "tenant_federis_internal",
        title: "Employee Leave Policy",
        body: "Employees accrue paid leave at a fixed monthly rate.",
        region: "IN",
        classification: "CONFIDENTIAL" as const,
        department: "Credit Risk",
        sourceType: "PARTNER_FEED" as const,
        createdAt: new Date().toISOString(),
        tags: ["hr"],
        reliabilityScore: 0.8
      }
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is the status of LN-9999-9999?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_fallback_no_match");
    // Never blindly the entire collection...
    expect(result.documents.length).toBeLessThan(documents.length);
    // ...specifically, the token-overlap-free HR document must not ride along.
    expect(result.documents.some((document) => document.id === "unrelated-hr-policy")).toBe(false);
  });

  it("6. exposes candidateCount so overfetched candidates are provably not all sent to the LLM", async () => {
    // 20 candidates the provider returns, but only the top 2 stay within
    // relevance bounds — candidateCount must reflect the full 20 while
    // documents (final evidence) reflects only the narrowed-down set.
    const documents = [
      buildLoanDocument("LN-2026-1000", "status APPROVED specific unique risk flagged manual review"),
      buildLoanDocument("LN-2026-1001", "status APPROVED specific unique risk flagged manual review"),
      ...Array.from({ length: 18 }, (_, index) =>
        buildLoanDocument(`LN-2026-${2000 + index}`, "status DISBURSED unrelated routine closed")
      )
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "Which applications were flagged for manual review due to specific unique risk?"
    );

    expect(result.retrievalStrategy).toBe("multi_record");
    expect(result.candidateCount).toBe(20);
    expect(result.documents.length).toBeLessThan(result.candidateCount ?? 0);
    expect(result.documents.length).toBeLessThanOrEqual(2);
  });
});

describe("extractEntityAttributes", () => {
  it("extracts a person's name, account type, and requested field — no ID at all", () => {
    expect(
      extractEntityAttributes("What is Rajesh Sharma's current savings account balance?")
    ).toEqual({
      identifiers: [],
      personNames: ["Rajesh Sharma"],
      accountType: "savings",
      requestedField: "balance"
    });
  });

  it("extracts a requested field of email for a plain name lookup", () => {
    const attributes = extractEntityAttributes("What is the email address of Amit Kumar?");
    expect(attributes.personNames).toEqual(["Amit Kumar"]);
    expect(attributes.identifiers).toEqual([]);
    expect(attributes.requestedField).toBe("email");
  });

  it("extracts a KYC status request for a named person", () => {
    const attributes = extractEntityAttributes("Show me the KYC status for Priya Singh.");
    expect(attributes.personNames).toEqual(["Priya Singh"]);
    expect(attributes.requestedField).toBe("kyc_status");
  });

  it("prefers an ID over a name when both are present", () => {
    const attributes = extractEntityAttributes("What is the status of LN-2026-1000 for Rajesh Sharma?");
    expect(attributes.identifiers).toEqual(["LN-2026-1000"]);
    expect(attributes.personNames).toEqual(["Rajesh Sharma"]);
  });

  it("extracts nothing entity-like from a broad multi-record question", () => {
    const attributes = extractEntityAttributes("Which customers have balances above ₹1 lakh?");
    expect(attributes.identifiers).toEqual([]);
    expect(attributes.personNames).toEqual([]);
  });

  it("extracts nothing entity-like from an analytical question", () => {
    const attributes = extractEntityAttributes("Why are these customers considered high risk?");
    expect(attributes.identifiers).toEqual([]);
    expect(attributes.personNames).toEqual([]);
  });
});

describe("buildEntityConstraintBundles", () => {
  it("builds one bundle per named person, sharing the account-type constraint", () => {
    const bundles = buildEntityConstraintBundles({
      identifiers: [],
      personNames: ["Rajesh Sharma", "Priya Singh"],
      accountType: "savings"
    });
    expect(bundles).toEqual([
      { primaryType: "personName", primaryValue: "Rajesh Sharma", accountType: "savings" },
      { primaryType: "personName", primaryValue: "Priya Singh", accountType: "savings" }
    ]);
  });

  it("ignores person names entirely once an identifier is present", () => {
    const bundles = buildEntityConstraintBundles({
      identifiers: ["LN-2026-1000"],
      personNames: ["Rajesh Sharma"]
    });
    expect(bundles).toEqual([{ primaryType: "identifier", primaryValue: "LN-2026-1000" }]);
  });

  it("returns no bundles when no entity attribute was detected", () => {
    expect(buildEntityConstraintBundles({ identifiers: [], personNames: [] })).toEqual([]);
  });
});

describe("ProviderBackedRetrievalEngine — name/attribute-based specific-record retrieval", () => {
  const basePolicyDecision: PolicyDecision = {
    decisionId: "policy_entity_test",
    outcome: "ALLOW",
    reasons: ["Approved"],
    appliedPolicyIds: ["policy_india_only_access"],
    constraints: {
      allowedRegions: ["IN"],
      maxClassification: "CONFIDENTIAL",
      allowedModels: ["federis-secure-mini"],
      effectiveRegion: "IN",
      effectiveClassification: "CONFIDENTIAL",
      requiredControls: ["full_policy_audit"],
      governanceTags: ["stage-2-control-plane"]
    },
    evaluatedAt: new Date().toISOString(),
    requestContext: {
      requestId: "req_entity_test",
      userId: "analyst_l2_india",
      question: "entity test",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      requestedModel: "federis-secure-mini",
      user: {
        id: "analyst_l2_india",
        displayName: "Anaya Sharma",
        role: "ANALYST_L2",
        region: "IN",
        assignedRegions: ["IN"],
        department: "Retail Banking",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini"]
      },
      subject: {
        userId: "analyst_l2_india",
        role: "ANALYST_L2",
        primaryRegion: "IN",
        assignedRegions: ["IN"],
        department: "Retail Banking",
        clearance: "CONFIDENTIAL",
        allowedModels: ["federis-secure-mini"]
      },
      resource: {
        question: "entity test",
        targetRegion: "IN",
        requestedClassification: "CONFIDENTIAL",
        requestedModel: "federis-secure-mini"
      },
      environment: {
        stage: "STAGE_3",
        secureProcessing: true,
        requestOrigin: "operator-console",
        evaluatedAt: new Date().toISOString()
      }
    },
    ruleResults: [
      {
        policyId: "policy_india_only_access",
        title: "Assigned region boundary",
        category: "ABAC",
        effect: "ALLOW",
        status: "PASSED",
        reason: "Request is in allowed region."
      }
    ]
  };

  const baseSovereigntyDecision: SovereigntyDecision = {
    decisionId: "sovereignty_entity_test",
    outcome: "ALLOW",
    lane: "SOVEREIGN_LOCAL",
    route: "lane://in/secure-confidential",
    enforcedRegion: "IN",
    allowedRegions: ["IN"],
    blockedRegions: ["US", "EU", "GLOBAL"],
    blockedSourceTypes: [],
    appliedRuleIds: ["sovereignty_local_lane"],
    reasons: ["Request is inside the India sovereign lane."],
    trace: ["Allowed zone: IN."]
  };

  const buildAccountDocument = (
    id: string,
    customerName: string,
    accountType: string,
    extra: string
  ): DocumentRecord => ({
    id,
    tenantId: "tenant_federis_internal",
    title: `${accountType.toUpperCase()} Account — ${customerName}`,
    body: `customerName: ${customerName}\naccountType: ${accountType}\n${extra}`,
    region: "IN",
    classification: "CONFIDENTIAL",
    department: "Retail Banking",
    sourceType: "PARTNER_FEED",
    createdAt: new Date().toISOString(),
    tags: ["account", "connector-sync"],
    reliabilityScore: 0.8
  });

  const tokenize = (value: string): string[] =>
    value.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);

  const buildOverlapScoredProvider = (documents: DocumentRecord[]): RetrievalProvider => ({
    listDocuments: async () => documents,
    upsertDocuments: async () => undefined,
    describe: async () => ({
      id: "fake-overlap-scored-entity",
      mode: "in-memory" as const,
      indexedDocuments: documents.length,
      capabilities: []
    }),
    search: async (input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> => {
      const queryTokens = new Set(tokenize(input.question));
      return documents
        .map((document) => {
          const docTokens = tokenize(`${document.title} ${document.body}`);
          const overlap = docTokens.filter((token) => queryTokens.has(token)).length;
          return { document, score: overlap, excerpt: document.body.slice(0, 60) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, input.limit);
    }
  });

  const retrieveWith = (provider: RetrievalProvider, question: string) => {
    const engine = new ProviderBackedRetrievalEngine(provider);
    return engine.retrieve({
      question,
      tenantId: "tenant_federis_internal",
      targetRegion: "IN",
      requestedClassification: "CONFIDENTIAL",
      policyDecision: basePolicyDecision,
      sovereigntyDecision: baseSovereigntyDecision
    });
  };

  it("resolves a name + account-type lookup to exactly the one matching account, even with a same-type account for someone else and a different-type account for the same person", async () => {
    const documents = [
      buildAccountDocument("acct-1", "Rajesh Sharma", "savings", "balance: 45000"),
      buildAccountDocument("acct-2", "Rajesh Sharma", "current", "balance: 12000"),
      buildAccountDocument("acct-3", "Priya Singh", "savings", "balance: 90000")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is Rajesh Sharma's current savings account balance?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]?.id).toBe("acct-1");
  });

  it("resolves a plain name lookup (no ID, no account type) with only one matching record", async () => {
    const documents = [
      buildAccountDocument("acct-1", "Amit Kumar", "savings", "email: amit.kumar@example.com"),
      buildAccountDocument("acct-2", "Priya Singh", "savings", "email: priya.singh@example.com")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is the email address of Amit Kumar?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]?.id).toBe("acct-1");
  });

  it("does NOT assume a name uniquely identifies a record: preserves every candidate as evidence when a name alone is ambiguous, rather than arbitrarily picking one", async () => {
    const documents = [
      buildAccountDocument("acct-1", "Rajesh Sharma", "savings", "balance: 45000"),
      buildAccountDocument("acct-2", "Rajesh Sharma", "savings", "balance: 8000"),
      buildAccountDocument("acct-3", "Rajesh Sharma", "current", "balance: 12000"),
      buildAccountDocument("acct-4", "Priya Singh", "savings", "balance: 90000")
    ];
    // No account type named — "Rajesh Sharma" alone matches 3 accounts.
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is Rajesh Sharma's account balance?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_ambiguous");
    expect(result.documents.map((document) => document.id).sort()).toEqual([
      "acct-1",
      "acct-2",
      "acct-3"
    ]);
    // Never arbitrarily narrowed to one, and never Priya Singh's unrelated account.
    expect(result.documents.some((document) => document.id === "acct-4")).toBe(false);
  });

  it("classifies an explicit multi-record/threshold question as multi_record, not a specific-record lookup", async () => {
    const documents = [
      buildAccountDocument("acct-1", "Rajesh Sharma", "savings", "balance: 150000"),
      buildAccountDocument("acct-2", "Priya Singh", "savings", "balance: 200000"),
      buildAccountDocument("acct-3", "Amit Kumar", "savings", "balance: 20000")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "Which customers have balances above ₹1 lakh?"
    );

    expect(result.retrievalStrategy).toBe("multi_record");
  });

  it("classifies a reasoning/analytical question as analytical, not a specific-record lookup", async () => {
    const documents = [
      buildAccountDocument("acct-1", "Rajesh Sharma", "savings", "riskGrade: D flagged high risk"),
      buildAccountDocument("acct-2", "Priya Singh", "savings", "riskGrade: D flagged high risk")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "Why are these customers considered high risk?"
    );

    expect(result.retrievalStrategy).toBe("analytical");
  });

  // A chunk carrying the SAME id-suffix/tag convention ingestion-worker.ts
  // and ingestion-scheduler.ts's real chunkers use — `${parentId}-chunk-N`
  // id, `chunk-N` tag — so retrieval-engine.ts's deriveParentDocumentId
  // groups siblings of the same parent back together.
  const buildChunkDocument = (
    parentId: string,
    chunkIndex: number,
    totalChunks: number,
    body: string
  ): DocumentRecord => ({
    id: `${parentId}-chunk-${chunkIndex}`,
    tenantId: "tenant_federis_internal",
    title: `Customer Record — ${parentId} [Chunk ${chunkIndex + 1}/${totalChunks}]`,
    body,
    region: "IN",
    classification: "CONFIDENTIAL",
    department: "Retail Banking",
    sourceType: "PARTNER_FEED",
    createdAt: new Date().toISOString(),
    tags: ["account", "connector-sync", `chunk-${chunkIndex}`],
    reliabilityScore: 0.8
  });

  it("recovers a sibling chunk that holds the requested field but shares no tokens at all with the question", async () => {
    // Exactly the spec's own example: Parent 123 is split into a chunk
    // that identifies the customer/account (no balance) and a sibling
    // chunk that holds only the balance/branch (no customer name at all —
    // zero token overlap with the question, so it would never surface on
    // its own via fuzzy/exact search). Parent 456 is a different customer
    // entirely and must never be pulled in.
    const documents = [
      buildChunkDocument(
        "parent-123",
        0,
        2,
        "customerName: Rajesh Sharma\naccountType: savings\naccountNumber: XXXX1234"
      ),
      buildChunkDocument("parent-123", 1, 2, "balance: 82500\nbranch: Noida"),
      buildAccountDocument("parent-456", "Priya Singh", "savings", "balance: 40000\nbranch: Pune")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is Rajesh Sharma's current savings account balance?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents.map((document) => document.id).sort()).toEqual([
      "parent-123-chunk-0",
      "parent-123-chunk-1"
    ]);
    // The balance chunk was recovered as a sibling, not matched directly.
    expect(result.siblingChunksRecovered).toBe(1);
    // Never the unrelated customer's document.
    expect(result.documents.some((document) => document.id === "parent-456")).toBe(false);
  });

  it("recovers siblings nearest the matched chunk first, not an arbitrary early slice of a large multi-chunk document", async () => {
    // Regression: a real 162-chunk regulatory PDF matched on chunk 153 (an
    // annexure form), but sibling recovery pulled chunks 1/3-10 (table of
    // contents, acknowledgements — totally unrelated front matter) instead
    // of chunks actually near 153, purely because deriveParentDocumentId
    // groups every chunk of one large document under the same parent id,
    // and recovery had no sense of chunk proximity at all. A large
    // multi-page document is not "one short record" the way a customer's
    // 3-chunk profile is — recovered siblings must prioritize genuine
    // continuation context (chunks physically near the match) over
    // whatever the underlying list happens to return first.
    const totalChunks = 60;
    const matchedIndex = 45;
    const documents = Array.from({ length: totalChunks }, (_, index) =>
      buildChunkDocument(
        "big-doc",
        index,
        totalChunks,
        index === matchedIndex
          ? "AI Incident Reporting Form fields: Date and Time of Incident, Incident Reference ID"
          : `Unrelated front-matter content for chunk ${index}`
      )
    );
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "AI Incident Reporting Form"
    );

    const recoveredIndices = result.documents
      .map((document) => Number.parseInt(document.id.replace("big-doc-chunk-", ""), 10))
      .filter((index) => index !== matchedIndex)
      .sort((a, b) => a - b);

    // Every recovered sibling must be adjacent to the match (within the
    // small local window), never the document's opening chunks (0, 1, 2...)
    // purely because they happened to come first in the underlying list.
    for (const index of recoveredIndices) {
      expect(Math.abs(index - matchedIndex)).toBeLessThanOrEqual(10);
    }
    expect(recoveredIndices.length).toBeGreaterThan(0);
    expect(recoveredIndices).not.toContain(0);
    expect(recoveredIndices).not.toContain(1);
  });

  it("does not recover chunks from an unrelated parent just because it shares the same customer name text elsewhere in a different record", async () => {
    // Two different parents both genuinely mention "Rajesh Sharma" (e.g.
    // one is his own account, the other merely references him as a
    // co-applicant on someone else's loan) — sibling recovery must stay
    // scoped to whichever specific parent(s) actually matched, never
    // silently expand to every document containing the name.
    const documents = [
      buildChunkDocument(
        "parent-123",
        0,
        2,
        "customerName: Rajesh Sharma\naccountType: savings\naccountNumber: XXXX1234"
      ),
      buildChunkDocument("parent-123", 1, 2, "balance: 82500\nbranch: Noida"),
      buildChunkDocument(
        "parent-999",
        0,
        2,
        "loanApplicant: Rajesh Sharma\ncoApplicant: Amit Kumar"
      ),
      buildChunkDocument("parent-999", 1, 2, "loanStatus: APPROVED\nloanAmount: 500000")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is Rajesh Sharma's current savings account balance?"
    );

    // "savings" only textually appears in parent-123 — parent-999 never
    // matches the accountType constraint, so only parent-123 resolves.
    expect(result.retrievalStrategy).toBe("specific_record_lookup");
    expect(result.documents.map((document) => document.id).sort()).toEqual([
      "parent-123-chunk-0",
      "parent-123-chunk-1"
    ]);
  });

  it("recovers full sibling context for EVERY candidate parent when a name alone is ambiguous across chunked records", async () => {
    // Rajesh Sharma has two different savings accounts (two different
    // parent documents, each split into chunks) and no account type
    // narrows it further — both parents' full chunk sets must be
    // recovered so whichever one the answer needs (or a clarifying
    // question) already has complete context, while a third, unrelated
    // customer stays excluded.
    const documents = [
      buildChunkDocument("parent-123", 0, 2, "customerName: Rajesh Sharma\naccountType: savings"),
      buildChunkDocument("parent-123", 1, 2, "balance: 82500\nbranch: Noida"),
      buildChunkDocument("parent-777", 0, 2, "customerName: Rajesh Sharma\naccountType: savings"),
      buildChunkDocument("parent-777", 1, 2, "balance: 15000\nbranch: Gurugram"),
      buildAccountDocument("parent-456", "Priya Singh", "savings", "balance: 40000\nbranch: Pune")
    ];
    const result = await retrieveWith(
      buildOverlapScoredProvider(documents),
      "What is Rajesh Sharma's savings account balance?"
    );

    expect(result.retrievalStrategy).toBe("specific_record_ambiguous");
    expect(result.documents.map((document) => document.id).sort()).toEqual([
      "parent-123-chunk-0",
      "parent-123-chunk-1",
      "parent-777-chunk-0",
      "parent-777-chunk-1"
    ]);
    expect(result.siblingChunksRecovered).toBe(2);
    expect(result.documents.some((document) => document.id === "parent-456")).toBe(false);
  });
});

describe("OpenSearchRetrievalProvider live-cluster state (no stale shadow array)", () => {
  it("listDocuments() queries the cluster directly instead of an in-process copy that resets on restart", async () => {
    const document = dummyDocuments[0];
    if (!document) {
      throw new Error("Expected a dummy document.");
    }
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        "http://opensearch.retrieval-services.svc.cluster.local:9200/federis-documents/_search"
      );
      const body = JSON.parse(String(init?.body));
      expect(body.query).toEqual({ match_all: {} });
      return new Response(
        JSON.stringify({ hits: { hits: [{ _id: document.id, _source: document }] } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    // No upsertDocuments() call here — a shadow array would return [] until
    // written to via this exact provider instance; the fix must reflect what
    // is actually indexed in the cluster regardless of process history.
    const listed = await provider.listDocuments();
    expect(listed.map((d) => d.id)).toEqual([document.id]);
  });

  it("describe() reports the cluster's real document count via _count, not a local counter", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(
        "http://opensearch.retrieval-services.svc.cluster.local:9200/federis-documents/_count"
      );
      return new Response(JSON.stringify({ count: 15600 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    const description = await provider.describe();
    expect(description.indexedDocuments).toBe(15600);
  });

  it("deleteBySourceId() issues a delete_by_query scoped to that source", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        "http://opensearch.retrieval-services.svc.cluster.local:9200/federis-documents/_delete_by_query?conflicts=proceed"
      );
      const body = JSON.parse(String(init?.body));
      expect(body.query).toEqual({ term: { "sourceId.keyword": "source-123" } });
      return new Response(JSON.stringify({ deleted: 42 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    await expect(provider.deleteBySourceId("source-123")).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("deleteBySourceId() throws loudly on a non-2xx response instead of silently no-op'ing", async () => {
    const fetcher = vi.fn(async () =>
      new Response("", { status: 500 })
    ) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    await expect(provider.deleteBySourceId("source-123")).rejects.toThrow(
      /delete-by-source failed/
    );
  });

  it("deleteBySourceId() treats a 404 (index doesn't exist yet) as nothing-to-delete rather than an error", async () => {
    // A brand-new deployment, or the very first ingestion of any source,
    // hits this: the index has never been created, so OpenSearch responds
    // index_not_found_exception (HTTP 404) to _delete_by_query. Both
    // ingestion and connector-sync call deleteBySourceId unconditionally
    // before every upsert — this must not throw, or first-time ingestion
    // could never succeed at all.
    const fetcher = vi.fn(async () => new Response("", { status: 404 })) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher
    });

    await expect(provider.deleteBySourceId("source-123")).resolves.toBeUndefined();
  });

  it("updateDocumentTenantIds() issues a partial bulk update, never an embedding call", async () => {
    // The whole point of this method existing separately from
    // upsertDocuments(): tenantId is metadata, not part of the embedded
    // text, so correcting it must never trigger a re-embed. Asserting on
    // the exact bulk action ("update"/"doc", not "index") is what actually
    // proves that — an "index" action would silently drop every other
    // field this test doesn't specify.
    const fetcher = vi.fn(async (url: string | URL | Request, init: RequestInit) => {
      expect(String(url)).toBe(
        "http://opensearch.retrieval-services.svc.cluster.local:9200/_bulk"
      );
      expect(init.method).toBe("POST");
      return new Response(JSON.stringify({ errors: false, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const embeddingAdapter = { generateEmbeddings: vi.fn() };
    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher: fetcher as unknown as typeof fetch,
      embeddingAdapter
    });

    await provider.updateDocumentTenantIds!([
      { id: "doc-1", tenantId: "tenant-beta" },
      { id: "doc-2", tenantId: "tenant-beta" }
    ]);

    expect(embeddingAdapter.generateEmbeddings).not.toHaveBeenCalled();

    const rawBody = String(fetcher.mock.calls[0]?.[1]?.body);
    const lines = rawBody.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      { update: { _index: "federis-documents", _id: "doc-1" } },
      { doc: { tenantId: "tenant-beta" } },
      { update: { _index: "federis-documents", _id: "doc-2" } },
      { doc: { tenantId: "tenant-beta" } }
    ]);
  });

  it("updateDocumentTenantIds() throws on a per-item bulk failure even though the HTTP response is 200", async () => {
    // _bulk always returns 200 for the request as a whole — a document
    // missing from the index (already deleted, or never indexed under this
    // id) fails only inside that item's own entry in the response body.
    // "update" (unlike upsertDocuments' "index" action) requires the
    // target to already exist, so this is the realistic failure mode for
    // this specific method, not a hypothetical.
    const fetcher = vi.fn(async () =>
      new Response(
        JSON.stringify({
          errors: true,
          items: [
            { update: { _id: "doc-1", status: 200 } },
            {
              update: {
                _id: "doc-2",
                status: 404,
                error: { type: "document_missing_exception", reason: "[doc-2]: document missing" }
              }
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );

    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://opensearch.retrieval-services.svc.cluster.local:9200",
      index: "federis-documents",
      timeoutMs: 500,
      fetcher: fetcher as unknown as typeof fetch
    });

    await expect(
      provider.updateDocumentTenantIds!([
        { id: "doc-1", tenantId: "tenant-beta" },
        { id: "doc-2", tenantId: "tenant-beta" }
      ])
    ).rejects.toThrow(/doc-2.*document missing/);
  });
});

describe("KeywordRetrievalProvider.deleteBySourceId", () => {
  it("removes only documents carrying the given sourceId", () => {
    const provider = new KeywordRetrievalProvider([
      { ...dummyDocuments[0]!, id: "doc-a", sourceId: "source-1" },
      { ...dummyDocuments[0]!, id: "doc-b", sourceId: "source-2" },
      { ...dummyDocuments[0]!, id: "doc-c", sourceId: "source-1" }
    ]);

    provider.deleteBySourceId("source-1");

    expect(provider.listDocuments().map((document) => document.id)).toEqual(["doc-b"]);
  });
});

describe("OpenSearchRetrievalProvider hybrid vector search (with embeddingAdapter configured)", () => {
  const baseUrl = "http://opensearch.retrieval-services.svc.cluster.local:9200";
  const index = "federis-documents";

  it("upsertDocuments() ensures a knn_vector index mapping and embeds each document before bulk-indexing", async () => {
    const document = dummyDocuments[0];
    if (!document) throw new Error("Expected a dummy document.");

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      // _bulk sends raw ndjson, not a single JSON document — only attempt
      // to parse bodies that actually are JSON (PUT index-creation, and
      // any _search calls, neither of which this test exercises for
      // bulk, but keeping this generic for reuse).
      let body: unknown;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      } catch {
        body = undefined;
      }
      calls.push({ url: String(url), method, body });

      if (method === "PUT") {
        return new Response(JSON.stringify({ acknowledged: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const provider = new OpenSearchRetrievalProvider({
      baseUrl,
      index,
      timeoutMs: 500,
      fetcher: fetcher as unknown as typeof fetch,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter(),
      vectorDimensions: 384
    });

    await provider.upsertDocuments([document]);

    const putCall = calls.find((c) => c.method === "PUT");
    const putBody = putCall?.body as {
      settings: { index: { knn: boolean } };
      mappings: { properties: { embedding: unknown } };
    };
    expect(putCall?.url).toBe(`${baseUrl}/${index}`);
    expect(putBody.settings.index.knn).toBe(true);
    expect(putBody.mappings.properties.embedding).toEqual(
      expect.objectContaining({ type: "knn_vector", dimension: 384 })
    );

    // _bulk sends raw ndjson (not JSON), so pull the raw body from the mock
    // call args directly instead of the pre-parsed `calls` list above.
    const rawBulkCall = fetcher.mock.calls.find(([url]) => String(url) === `${baseUrl}/_bulk`);
    const rawBody = String(rawBulkCall?.[1]?.body);
    const indexedDoc = JSON.parse(rawBody.split("\n")[1]!);
    expect(indexedDoc.embedding).toEqual(expect.any(Array));
    expect(indexedDoc.embedding.length).toBe(384);
  });

  it("upsertDocuments() only issues the index-creation PUT once across multiple calls", async () => {
    const document = dummyDocuments[0];
    if (!document) throw new Error("Expected a dummy document.");

    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ acknowledged: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });

    const provider = new OpenSearchRetrievalProvider({
      baseUrl,
      index,
      timeoutMs: 500,
      fetcher: fetcher as unknown as typeof fetch,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter()
    });

    await provider.upsertDocuments([document]);
    await provider.upsertDocuments([document]);

    const putCalls = fetcher.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(putCalls).toHaveLength(1);
  });

  it("upsertDocuments() still indexes documents even when the index-mapping PUT fails (fails open)", async () => {
    const document = dummyDocuments[0];
    if (!document) throw new Error("Expected a dummy document.");

    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response("", { status: 400 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });

    const provider = new OpenSearchRetrievalProvider({
      baseUrl,
      index,
      timeoutMs: 500,
      fetcher: fetcher as unknown as typeof fetch,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter()
    });

    await expect(provider.upsertDocuments([document])).resolves.toBeUndefined();
    const bulkCalls = fetcher.mock.calls.filter(([url]) => String(url) === `${baseUrl}/_bulk`);
    expect(bulkCalls).toHaveLength(1);
  });

  it("search() runs both a BM25 and a knn query and merges results, boosting a document matched by both", async () => {
    const first = dummyDocuments[0];
    const second = dummyDocuments[1];
    if (!first || !second) throw new Error("Expected dummy retrieval documents.");

    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ acknowledged: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      const isKnn = Boolean(body.query?.knn);

      if (isKnn) {
        expect(body.query.knn.embedding.vector).toEqual(expect.any(Array));
        expect(body.query.knn.embedding.filter.bool.filter).toContainEqual({
          term: { "tenantId.keyword": "tenant_federis_internal" }
        });
        // Only "first" surfaces on the vector lane.
        return new Response(
          JSON.stringify({ hits: { hits: [{ _score: 0.9, _source: first }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      expect(body.query.bool.must[0].multi_match).toBeDefined();
      // Both documents surface on the keyword lane.
      return new Response(
        JSON.stringify({
          hits: {
            hits: [
              { _score: 0.6, _source: first },
              { _score: 0.5, _source: second }
            ]
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({
      baseUrl,
      index,
      timeoutMs: 500,
      fetcher,
      embeddingAdapter: new DeterministicLocalEmbeddingAdapter()
    });

    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });

    expect(matches.map((m) => m.document.id)).toEqual([first.id, second.id]);
    // "first" was found on both lanes, so its merged score must exceed its
    // own keyword-only score (0.6 raw -> 0.6 / 1.6 normalized).
    expect(matches[0]?.score).toBeGreaterThan(0.6 / 1.6);
  });

  it("search() falls back to keyword-only results when the query embedding call fails", async () => {
    const first = dummyDocuments[0];
    if (!first) throw new Error("Expected a dummy document.");

    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ acknowledged: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ hits: { hits: [{ _score: 0.6, _source: first }] } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const failingEmbeddingAdapter = {
      generateEmbeddings: () => {
        throw new Error("embedding provider unreachable");
      }
    };

    const provider = new OpenSearchRetrievalProvider({
      baseUrl,
      index,
      timeoutMs: 500,
      fetcher,
      embeddingAdapter: failingEmbeddingAdapter
    });

    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });

    expect(matches.map((m) => m.document.id)).toEqual([first.id]);
  });

  it("search() without an embeddingAdapter stays pure BM25 — no index-mapping PUT, no knn query", async () => {
    const first = dummyDocuments[0];
    if (!first) throw new Error("Expected a dummy document.");

    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).not.toBe("PUT");
      const body = JSON.parse(String(init?.body));
      expect(body.query.knn).toBeUndefined();
      return new Response(
        JSON.stringify({ hits: { hits: [{ _score: 0.6, _source: first }] } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const provider = new OpenSearchRetrievalProvider({ baseUrl, index, timeoutMs: 500, fetcher });

    const matches = await provider.search({
      question: "drone activity",
      tenantId: "tenant_federis_internal",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 3
    });

    expect(matches.map((m) => m.document.id)).toEqual([first.id]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("HybridRetrievalProvider.deleteBySourceId", () => {
  it("delegates the delete to every wrapped provider", async () => {
    const first = { deleteBySourceId: vi.fn(async () => undefined) };
    const second = { deleteBySourceId: vi.fn(async () => undefined) };
    const provider = new HybridRetrievalProvider([
      first as unknown as RetrievalProvider,
      second as unknown as RetrievalProvider
    ]);

    await provider.deleteBySourceId("source-123");

    expect(first.deleteBySourceId).toHaveBeenCalledWith("source-123");
    expect(second.deleteBySourceId).toHaveBeenCalledWith("source-123");
  });

  it("tolerates a sub-provider that hasn't implemented deleteBySourceId yet", async () => {
    const withDelete = { deleteBySourceId: vi.fn(async () => undefined) };
    const withoutDelete = {};
    const provider = new HybridRetrievalProvider([
      withDelete as unknown as RetrievalProvider,
      withoutDelete as unknown as RetrievalProvider
    ]);

    await expect(provider.deleteBySourceId("source-123")).resolves.toBeUndefined();
    expect(withDelete.deleteBySourceId).toHaveBeenCalledWith("source-123");
  });
});
