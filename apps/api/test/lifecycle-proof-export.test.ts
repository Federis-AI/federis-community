import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import {
  canonicalizeForSigning,
  resolveLifecycleProofSigningKey,
  signLifecycleProof,
  verifyLifecycleProofSignature
} from "../src/infrastructure/lifecycle-proof-signing.js";
import { resetPdfSigningIdentityCacheForTests } from "../src/infrastructure/pdf-signing-identity.js";

// Pure unit coverage of the signing primitives — independent of any app
// instance, since these are exactly what makes the PDF export tamper-
// evident: a document is only trustworthy after it leaves the system if
// re-hashing its content and re-deriving the HMAC reliably matches (or
// reliably fails to match) what was printed on it.
describe("lifecycle-proof-signing (pure functions)", () => {
  it("canonicalizeForSigning is stable regardless of key insertion order", () => {
    const a = canonicalizeForSigning({ b: 1, a: 2, nested: { z: 1, y: 2 } });
    const b = canonicalizeForSigning({ a: 2, nested: { y: 2, z: 1 }, b: 1 });
    expect(a).toBe(b);
  });

  it("signs and verifies a genuine, unmodified document", () => {
    const key = resolveLifecycleProofSigningKey(undefined);
    const canonical = canonicalizeForSigning({ modelId: "m1", riskTier: "HIGH" });
    const signature = signLifecycleProof(canonical, key);
    expect(verifyLifecycleProofSignature(canonical, signature.contentHash, signature.signature, key)).toBe(true);
  });

  it("detects a modified document (content no longer matches the signed hash)", () => {
    const key = resolveLifecycleProofSigningKey(undefined);
    const canonical = canonicalizeForSigning({ modelId: "m1", riskTier: "HIGH" });
    const signature = signLifecycleProof(canonical, key);
    const tampered = canonicalizeForSigning({ modelId: "m1", riskTier: "LOW" }); // e.g. someone edited the exported PDF's risk tier
    expect(verifyLifecycleProofSignature(tampered, signature.contentHash, signature.signature, key)).toBe(false);
  });

  it("detects a forged signature over the correct content", () => {
    const key = resolveLifecycleProofSigningKey(undefined);
    const canonical = canonicalizeForSigning({ modelId: "m1", riskTier: "HIGH" });
    const signature = signLifecycleProof(canonical, key);
    expect(verifyLifecycleProofSignature(canonical, signature.contentHash, "0".repeat(signature.signature.length), key)).toBe(false);
  });

  it("a signature produced under a different signing key does not verify", () => {
    const canonical = canonicalizeForSigning({ modelId: "m1", riskTier: "HIGH" });
    const signature = signLifecycleProof(canonical, "key-one");
    expect(verifyLifecycleProofSignature(canonical, signature.contentHash, signature.signature, "key-two")).toBe(false);
  });
});

describe("Signed lifecycle-proof PDF export (model-risk-governance.ts / admin.ts)", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-lifecycle-proof-pdf-"));
    app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json")
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const seedModel = async (modelId: string) => {
    const created = await app.inject({
      method: "PUT",
      url: `/api/admin/models/${modelId}`,
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: {
        displayName: modelId,
        status: "APPROVED",
        runtimeTarget: "vllm",
        providerModelId: `${modelId}/1b`,
        tensorParallelSize: 1,
        pipelineParallelSize: 1,
        minClearance: "SECRET",
        approvedBy: "Policy Admin",
        notes: [],
        mrmf: { lifecycleState: "ACTIVE", riskTier: "MEDIUM" }
      }
    });
    expect(created.statusCode).toBe(200);
  };

  it("exports a real PDF (correct content-type and PDF magic bytes)", async () => {
    const modelId = "federis-proof-pdf-export-test";
    await seedModel(modelId);

    const res = await app.inject({
      method: "GET",
      url: `/api/admin/models/${modelId}/lifecycle-proof/pdf`,
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    // Dynamically built from the model id + (currently fixed, pending a
    // real per-model version field — see deriveModelExportVersion in
    // admin.ts) version, and marked "-signed" since it's never returned
    // unsigned.
    expect(res.headers["content-disposition"]).toContain(`filename="${modelId}-1.0.0-signed.pdf"`);
    const bytes = res.rawPayload;
    expect(bytes.subarray(0, 5).toString("utf-8")).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(1000); // a real, populated document, not a blank stub
  });

  it("the exported PDF carries a real, verifiable certificate-based digital signature (DocMDP Certification Level 1 / NO_CHANGES)", async () => {
    const modelId = "federis-proof-pdf-cert-signature-test";
    await seedModel(modelId);

    const res = await app.inject({
      method: "GET",
      url: `/api/admin/models/${modelId}/lifecycle-proof/pdf`,
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(res.statusCode).toBe(200);
    const bytes = res.rawPayload;
    // A PAdES/PKCS#7 DocMDP-certified PDF declares an AcroForm signature field with
    // an adbe.pkcs7.detached SubFilter, DocMDP transform parameters (P=1),
    // a Document Catalog /Perms << /DocMDP >> entry, and a non-empty /Contents hex string.
    const text = bytes.toString("latin1");
    expect(text).toContain("/Type /Sig");
    expect(text).toContain("/SubFilter /adbe.pkcs7.detached");
    expect(text).toContain("/ByteRange");
    expect(text).toContain("/TransformMethod /DocMDP");
    expect(text).toContain("/TransformParams");
    expect(text).toContain("/P 1");
    expect(text).toContain("/Perms");
    expect(text).toContain("/DocMDP");
    const contentsMatch = /\/Contents\s*<([0-9a-fA-F]+)>/.exec(text);
    expect(contentsMatch).not.toBeNull();
    // Not all-zero padding — an actual signature was written into the
    // placeholder, not left empty.
    expect(/[1-9a-fA-F]/.test(contentsMatch![1] ?? "")).toBe(true);
  });

  it("never returns a PDF when the signing identity is unusable — a signing failure is an HTTP error, not a partial/unsigned document", async () => {
    const modelId = "federis-proof-pdf-signing-failure-test";
    await seedModel(modelId);

    // A deliberately-broken configured signing identity — not valid
    // base64-encoded PKCS#12 — so identity resolution itself fails before
    // any signature is attempted. This exercises the same failure path
    // (the export route's single try/catch around identity resolution +
    // rendering + signing) that a real bad-PFX misconfiguration or a
    // signer failure would take.
    //
    // getPdfSigningIdentity() caches its resolved identity for the life
    // of the process, not per-app-instance — earlier tests in this file
    // will already have populated it with the local-demo self-signed
    // fallback, which would otherwise mask this test's broken config
    // entirely. Force it to re-resolve, and restore it afterward so later
    // tests aren't left pointed at this deliberately-broken config.
    resetPdfSigningIdentityCacheForTests();
    const brokenApp = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
        FEDERIS_PDF_SIGNING_PFX_BASE64: "not-a-real-pkcs12-bundle",
        FEDERIS_PDF_SIGNING_PFX_PASSPHRASE: "irrelevant"
      }
    });
    try {
      await brokenApp.inject({
        method: "PUT",
        url: `/api/admin/models/${modelId}`,
        headers: { authorization: "Bearer local-token-platform-admin" },
        payload: {
          displayName: modelId,
          status: "APPROVED",
          runtimeTarget: "vllm",
          providerModelId: `${modelId}/1b`,
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "SECRET",
          approvedBy: "Policy Admin",
          notes: [],
          mrmf: { lifecycleState: "ACTIVE", riskTier: "MEDIUM" }
        }
      });

      const res = await brokenApp.inject({
        method: "GET",
        url: `/api/admin/models/${modelId}/lifecycle-proof/pdf`,
        headers: { authorization: "Bearer local-token-platform-admin" }
      });
      expect(res.statusCode).toBe(500);
      expect(res.headers["content-type"]).not.toBe("application/pdf");
      expect(res.json().error).toBe("PDF_SIGNING_FAILED");
      // No PDF magic bytes anywhere in the error response.
      expect(res.rawPayload.subarray(0, 5).toString("utf-8")).not.toBe("%PDF-");
    } finally {
      await brokenApp.close();
      resetPdfSigningIdentityCacheForTests();
    }
  });

  it("404s the PDF export for a model that doesn't exist, same as the JSON view", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/admin/models/does-not-exist/lifecycle-proof/pdf`,
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(res.statusCode).toBe(404);
  });

  it("the verify endpoint confirms a genuine export and rejects a tampered one", async () => {
    const modelId = "federis-proof-verify-test";
    await seedModel(modelId);

    // Fetch the same JSON the PDF is built from, then reproduce exactly
    // what the export endpoint does — sign it — using the exported
    // primitives directly, since a PDF's appendix text isn't practically
    // re-parseable in a test. This still genuinely exercises the server's
    // /verify endpoint against a real proof payload for this model.
    const proofJson = (
      await app.inject({
        method: "GET",
        url: `/api/admin/models/${modelId}/lifecycle-proof`,
        headers: { authorization: "Bearer local-token-platform-admin" }
      })
    ).json();
    const canonicalJson = canonicalizeForSigning(proofJson);
    const key = resolveLifecycleProofSigningKey(undefined); // local-demo default, matching the server's own resolution when the env var is unset
    const signature = signLifecycleProof(canonicalJson, key);

    const genuine = await app.inject({
      method: "POST",
      url: "/api/admin/lifecycle-proof/verify",
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { canonicalJson, contentHash: signature.contentHash, signature: signature.signature }
    });
    expect(genuine.statusCode).toBe(200);
    expect(genuine.json().valid).toBe(true);

    const tamperedJson = canonicalJson.replace('"riskTier":"MEDIUM"', '"riskTier":"LOW"');
    const tampered = await app.inject({
      method: "POST",
      url: "/api/admin/lifecycle-proof/verify",
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { canonicalJson: tamperedJson, contentHash: signature.contentHash, signature: signature.signature }
    });
    expect(tampered.statusCode).toBe(200);
    expect(tampered.json().valid).toBe(false);
  });

  // Regression coverage for removing the PDF's printed appendix: /verify
  // must still work from just the proof ID, with the exact content it
  // hashes over looked up server-side (lifecycleProofContentStore) rather
  // than requiring the caller to have copy-pasted it out of the PDF.
  it("verify by proofId alone (no canonicalJson/contentHash/signature needed) — the content is looked up server-side", async () => {
    const modelId = "federis-proof-verify-by-id-test";
    await seedModel(modelId);

    const exportRes = await app.inject({
      method: "GET",
      url: `/api/admin/models/${modelId}/lifecycle-proof/pdf`,
      headers: { authorization: "Bearer local-token-platform-admin" }
    });
    expect(exportRes.statusCode).toBe(200);
    const proofId = exportRes.headers["x-governance-proof-id"];
    expect(proofId).toBeTruthy();

    // The PDF bytes themselves no longer contain the canonical JSON
    // appendix — confirmed directly rather than assumed.
    const pdfText = exportRes.rawPayload.toString("latin1");
    expect(pdfText).not.toContain("Appendix: Signed Content");

    const verified = await app.inject({
      method: "POST",
      url: "/api/admin/lifecycle-proof/verify",
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { proofId }
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().valid).toBe(true);

    const unknownProofId = await app.inject({
      method: "POST",
      url: "/api/admin/lifecycle-proof/verify",
      headers: { authorization: "Bearer local-token-platform-admin" },
      payload: { proofId: "audit_00000000-0000-0000-0000-000000000000" }
    });
    expect(unknownProofId.statusCode).toBe(404);
    expect(unknownProofId.json().error).toBe("PROOF_NOT_FOUND");
  });

});
