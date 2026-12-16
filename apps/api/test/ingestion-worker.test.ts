import type {
  DocumentSourceRegistration,
  IngestionJob
} from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import { HttpIngestionContentProvider } from "../src/application/ingestion-worker.js";

describe("HTTP ingestion content provider", () => {
  const source: DocumentSourceRegistration = {
    id: "src-http-connector",
    title: "HTTP Evidence Connector",
    sourceType: "MISSION_NOTE",
    region: "IN",
    classification: "SECRET",
    department: "Mission Data Office",
    tags: ["external"],
    ingestionMode: "batch",
    status: "REGISTERED",
    registeredBy: "data-operator",
    registeredAt: "2026-05-28T00:00:00.000Z",
    notes: [],
    tenantId: null,
    documents: []
  };
  const job: IngestionJob = {
    id: "ingest-http-connector",
    artifactType: "DOCUMENT_CORPUS",
    status: "QUEUED",
    requestedBy: "data-operator",
    targetRegion: "IN",
    sourceId: source.id,
    summary: "Load content through an external connector.",
    createdAt: "2026-05-28T00:00:00.000Z",
    updatedAt: "2026-05-28T00:00:00.000Z",
    notes: []
  };

  it("loads document bodies from an API-based external connector", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            result: {
              title: "Connector Evidence",
              body: "External source connector returned vetted mission evidence.",
              tags: ["connector"],
              reliabilityScore: 0.92
            }
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
    );
    const provider = new HttpIngestionContentProvider({
      endpoint: "http://ingestion-connectors.local/v1/document",
      timeoutMs: 1_000,
      fetcher,
      apiKey: "connector-token"
    });

    const result = await provider.loadDocument({ source, job });
    const document = result.documents[0]?.document;

    expect(document?.title).toBe("Connector Evidence");
    expect(document?.tags).toEqual(
      expect.arrayContaining(["external", "connector", "sovereign-rag"])
    );
    expect(document?.reliabilityScore).toBe(0.92);
    expect(fetcher).toHaveBeenCalledWith(
      "http://ingestion-connectors.local/v1/document",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer connector-token"
        })
      })
    );
  });

  it("fails closed when external connector content hashes are inconsistent", async () => {
    const provider = new HttpIngestionContentProvider({
      endpoint: "http://ingestion-connectors.local/v1/document",
      timeoutMs: 1_000,
      fetcher: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              body: "tampered evidence body",
              contentHash: "not-the-real-hash"
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          )
      )
    });

    await expect(provider.loadDocument({ source, job })).rejects.toThrow(
      /mismatched content hash/
    );
  });
});
