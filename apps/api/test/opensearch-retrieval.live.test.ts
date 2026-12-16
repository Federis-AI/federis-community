/**
 * The OpenSearch retrieval provider against a real OpenSearch
 * (FEDERIS_OPENSEARCH_TEST_URL, e.g. a throwaway opensearch:2.17.1 node):
 * request-shape unit tests can't show whether a real cluster returns the
 * right documents for the filters, k-NN and bulk semantics used here.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DocumentRecord } from "@federis/contracts";

import { OpenSearchRetrievalProvider } from "../src/infrastructure/retrieval-providers.js";
import { DeterministicLocalEmbeddingAdapter } from "../src/infrastructure/embedding-adapter.js";

const baseUrl = process.env.FEDERIS_OPENSEARCH_TEST_URL;

describe.runIf(Boolean(baseUrl))("OpenSearch retrieval against a real cluster", { timeout: 60_000 }, () => {
  const index = `federis-live-test-${randomUUID().slice(0, 8)}`;
  const errors: string[] = [];
  const provider = new OpenSearchRetrievalProvider({
    baseUrl: baseUrl ?? "",
    index,
    timeoutMs: 10_000,
    fetcher: fetch,
    embeddingAdapter: new DeterministicLocalEmbeddingAdapter(384),
    vectorDimensions: 384,
    bulkBatchSize: 2,
    onError: (operation, error) => errors.push(`${operation}: ${error instanceof Error ? error.message : String(error)}`)
  });

  const doc = (id: string, overrides: Partial<DocumentRecord> = {}): DocumentRecord => ({
    id,
    tenantId: "tenant-a",
    title: `Doc ${id}`,
    body: "KYC refresh policy for high risk customers requires annual review.",
    region: "IN",
    classification: "CONFIDENTIAL",
    sourceType: "POLICY_CIRCULAR",
    createdAt: "2026-10-05T00:00:00.000Z",
    tags: [],
    reliabilityScore: 0.9,
    sourceId: "src-1",
    ...overrides
  });

  const search = (overrides: Partial<Parameters<typeof provider.search>[0]> = {}) =>
    provider.search({
      question: "KYC refresh policy for high risk customers",
      tenantId: "tenant-a",
      allowedRegions: ["IN"],
      maxClassification: "CONFIDENTIAL",
      blockedSourceTypes: [],
      limit: 20,
      ...overrides
    });

  const refresh = () => fetch(`${baseUrl}/${index}/_refresh`, { method: "POST" });

  beforeAll(async () => {
    await provider.upsertDocuments([
      doc("visible"),
      doc("other-tenant", { tenantId: "tenant-b" }),
      doc("us-region", { region: "US" }),
      doc("secret", { classification: "SECRET" }),
      doc("web", { sourceType: "WEB_SEARCH" }),
      doc("domain-x", { dataDomainId: "domain_x" }),
      doc("parent-chunk-0", { tags: ["chunk-0"] }),
      doc("parent-chunk-1", { tags: ["chunk-1"], body: "Balance details only." }),
      doc("other-src", { sourceId: "src-2" })
    ]);
    await refresh();
  });

  afterAll(async () => {
    await fetch(`${baseUrl}/${index}`, { method: "DELETE" });
  });

  it("creates the index with a k-NN vector field (index creation succeeded)", async () => {
    const mapping = (await (await fetch(`${baseUrl}/${index}/_mapping`)).json()) as Record<string, { mappings: { properties: Record<string, { type?: string }> } }>;
    expect(mapping[index]?.mappings.properties.embedding?.type).toBe("knn_vector");
  });

  it("returns only this tenant's, region's, clearance's documents and leaves out blocked source types", async () => {
    const ids = (await search({ blockedSourceTypes: ["WEB_SEARCH"] })).map((match) => match.document.id);
    expect(ids).toContain("visible");
    expect(ids).not.toContain("other-tenant");
    expect(ids).not.toContain("us-region");
    expect(ids).not.toContain("secret");
    expect(ids).not.toContain("web");
  });

  it("applies the data domain: other domains' documents out, unscoped documents in", async () => {
    const ids = (await search({ dataDomainId: "domain_y" })).map((match) => match.document.id);
    expect(ids).not.toContain("domain-x");
    expect(ids).toContain("visible");
    expect((await search({ dataDomainId: "domain_x" })).map((match) => match.document.id)).toContain("domain-x");
  });

  it("finds documents through the vector lane too, and never returns the stored vectors", async () => {
    const matches = await search({ question: "yearly review of risky clients KYC" });
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((match) => !("embedding" in (match.document as unknown as Record<string, unknown>)))).toBe(true);
  });

  it("looks up a parent document's chunks within the tenant", async () => {
    const chunks = await provider.listDocumentsByParent({ tenantId: "tenant-a", parentDocumentId: "parent", limit: 50 });
    expect(chunks.map((chunk) => chunk.id).sort()).toEqual(["parent-chunk-0", "parent-chunk-1"]);
    expect(await provider.listDocumentsByParent({ tenantId: "tenant-b", parentDocumentId: "parent", limit: 50 })).toEqual([]);
  });

  it("reports documents OpenSearch rejects instead of reporting success", async () => {
    await expect(
      provider.upsertDocuments([{ ...doc("bad-1"), reliabilityScore: "not-a-number" as unknown as number }])
    ).rejects.toThrow(/rejected 1 of 1/u);
    expect(errors.some((entry) => entry.startsWith("index:"))).toBe(true);
  });

  it("deletes everything a source indexed, and only that", async () => {
    await provider.deleteBySourceId("src-2");
    await refresh();
    const ids = (await search()).map((match) => match.document.id);
    expect(ids).not.toContain("other-src");
    expect(ids).toContain("visible");
  });
});
