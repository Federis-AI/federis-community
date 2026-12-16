import { describe, expect, it } from "vitest";
import type { RetrievalResult } from "@federis/contracts";

import { mergeAttachmentEvidence } from "../src/application/query-service.js";

const retrieval: RetrievalResult = {
  query: "does this form meet our KYC policy?",
  documents: [
    { id: "kyc-1", title: "KYC policy", body: "Customer identification needs OVD.", region: "IN", classification: "CONFIDENTIAL", sourceType: "POLICY_CIRCULAR", createdAt: "2026-01-01T00:00:00.000Z", tags: [], reliabilityScore: 0.9 }
  ] as RetrievalResult["documents"],
  citations: [{ documentId: "kyc-1", title: "KYC policy", excerpt: "Customer identification needs OVD.", region: "IN", classification: "CONFIDENTIAL", score: 0.8 }],
  reasoning: [],
  searchedRegions: ["IN"],
  excludedDocumentIds: [],
  evidenceScore: 0.8
};

describe("mergeAttachmentEvidence", () => {
  it("puts the user's attachment first in the evidence the answer is given, beside the retrieved documents", () => {
    const merged = mergeAttachmentEvidence(retrieval, [{ name: "form.png", text: "FORM KYC-12: name, PAN, address proof." }], "2026-10-06T00:00:00.000Z", {
      region: "IN",
      classification: "SECRET"
    });
    expect(merged.documents.map((document) => document.id)).toEqual(["attachment_0", "kyc-1"]);
    expect(merged.documents[0]).toMatchObject({ title: "form.png", body: "FORM KYC-12: name, PAN, address proof.", classification: "SECRET", sourceType: "user_attachment" });
    expect(merged.citations[0]).toMatchObject({ documentId: "attachment_0", title: "form.png" });
    expect(mergeAttachmentEvidence(merged, [{ name: "form.png", text: "FORM KYC-12" }], "now", { region: "IN", classification: "SECRET" }).documents).toHaveLength(2);
  });
});
