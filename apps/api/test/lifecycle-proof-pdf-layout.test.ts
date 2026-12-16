import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

import { ModelLifecycleProofResponseSchema } from "@federis/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { renderLifecycleProofPdf } from "../src/infrastructure/lifecycle-proof-pdf.js";
import { resolveLifecycleProofSigningKey, signLifecycleProof } from "../src/infrastructure/lifecycle-proof-signing.js";
import { checkPdfSignature, pdfPageTexts } from "./helpers/pdf-signature.js";

// bdd-specs/mrmf/lifecycle-proof-export.feature

describe("Signed lifecycle-proof PDF: layout and signature", () => {
  let app: ReturnType<typeof createApp>;
  let pdf: Buffer;
  let proofId: string;
  const auth = { authorization: "Bearer local-token-platform-admin" };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "federis-proof-layout-"));
    app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(dir, "approved-models.json")
      }
    });
    const modelId = "federis-proof-layout-model";
    const created = await app.inject({
      method: "PUT",
      url: `/api/admin/models/${modelId}`,
      headers: auth,
      payload: {
        displayName: modelId, status: "APPROVED", runtimeTarget: "vllm", providerModelId: `${modelId}/1b`,
        tensorParallelSize: 1, pipelineParallelSize: 1, minClearance: "SECRET", approvedBy: "Policy Admin", notes: [],
        mrmf: { lifecycleState: "ACTIVE", riskTier: "MEDIUM" }
      }
    });
    expect(created.statusCode).toBe(200);
    const res = await app.inject({ method: "GET", url: `/api/admin/models/${modelId}/lifecycle-proof/pdf`, headers: auth });
    expect(res.statusCode).toBe(200);
    pdf = res.rawPayload;
    proofId = String(res.headers["x-governance-proof-id"]);
  });
  afterAll(async () => {
    await app.close();
  });

  it("carries a signature that verifies offline over every byte of the file", () => {
    const check = checkPdfSignature(pdf);
    expect(check.coversWholeFile).toBe(true);
    expect(check.digestMatches).toBe(true);
    expect(check.signatureValid).toBe(true);
  });

  it("detects an edit made after signing", () => {
    const edited = Buffer.from(pdf);
    const at = edited.indexOf("/Type /Catalog") > 0 ? edited.indexOf("/Type /Catalog") + 2 : 20;
    edited[at] = edited[at] === 0x59 ? 0x5a : 0x59;
    expect(checkPdfSignature(edited).digestMatches).toBe(false);
  });

  it("shows the signature on the first page, with an appearance naming who signed and when", () => {
    const text = pdf.toString("latin1");
    const rect = /\/Subtype \/Widget[\s\S]*?\/Rect \[\s*([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)\s*\]/.exec(text) ?? /\/Rect \[\s*([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)\s*\]/.exec(text);
    expect(rect).not.toBeNull();
    const [x1, y1, x2, y2] = rect!.slice(1, 5).map(Number) as [number, number, number, number];
    expect(x2 - x1).toBeGreaterThan(150);
    expect(y2 - y1).toBeGreaterThan(40);
    expect(x1).toBeGreaterThanOrEqual(0);
    expect(y1).toBeGreaterThanOrEqual(0);
    expect(x2).toBeLessThanOrEqual(612);
    expect(y2).toBeLessThanOrEqual(792);

    const apRef = /\/AP\s*<<\s*\/N\s+(\d+) 0 R/.exec(text);
    expect(apRef).not.toBeNull();
    const apBody = new RegExp(`\\n${apRef![1]} 0 obj\\n([\\s\\S]*?)endobj`).exec(text)![1]!;
    const stream = /stream\r?\n([\s\S]*?)\r?\nendstream/.exec(apBody)![1]!;
    const shown = /FlateDecode/.test(apBody) ? inflateSync(Buffer.from(stream, "latin1")).toString("latin1") : stream;
    expect(shown).toContain("Digitally signed by Federis AI MRMF Signing Authority");
    expect(shown).toMatch(/Date: \d{1,2} \w{3} \d{4}/);
    expect(shown).toContain("No changes allowed");
    // The widget is listed in the first page's (final, updated) object.
    const firstPageNumber = /\/Kids\s*\[\s*(\d+) 0 R/.exec(text)![1]!;
    const versions = [...text.matchAll(new RegExp(`\\n${firstPageNumber} 0 obj\\n([\\s\\S]*?)endobj`, "g"))];
    expect(versions.at(-1)![1]).toMatch(/\/Annots\s*\[\s*\d+ 0 R/);
  });

  it("puts the proof id and the page number on every page", () => {
    const pages = pdfPageTexts(pdf);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    pages.forEach((page, index) => {
      expect(page, `page ${index + 1}`).toContain(proofId);
      expect(page, `page ${index + 1}`).toContain(`Page ${index + 1} of ${pages.length}`);
    });
  });

  it("says a value was not recorded in words, never as 'not set' or 'n/a'", () => {
    const all = pdfPageTexts(pdf).join("\n");
    expect(all).toContain("Not recorded");
    expect(all).not.toMatch(/\bnot set\b/i);
    expect(all).not.toMatch(/\bn\/a\b/i);
  });

  it("says plainly that a self-signed signer will be reported as unverified by viewers", () => {
    const check = checkPdfSignature(pdf);
    const last = pdfPageTexts(pdf).at(-1)!;
    expect(check.selfSigned).toBe(true);
    expect(last).toMatch(/self-signed/i);
    expect(last).toMatch(/unverified/i);
  });

  it("names the people a record holds only as account ids, from the directory", async () => {
    const json = (await app.inject({ method: "GET", url: "/api/admin/models/federis-proof-layout-model/lifecycle-proof", headers: auth })).json();
    const proof = ModelLifecycleProofResponseSchema.parse(json);
    proof.model.requestedBy = "user-requester-1";
    proof.model.mrmf!.oversightApprovedBy = "user-rmcb-1";
    const directory: Record<string, string> = { "user-requester-1": "Priya Rao", "user-rmcb-1": "Dev Menon" };
    const render = async (resolve: (id: string) => string | undefined) =>
      pdfPageTexts(Buffer.from(await renderLifecycleProofPdf(
        proof,
        signLifecycleProof("{}", resolveLifecycleProofSigningKey(undefined)),
        { algorithm: "x", subject: "CN=Test", keyId: "k", signedAt: new Date().toISOString(), selfSigned: false, modelArtifactSha256: null },
        resolve
      ))).join("\n");
    const named = await render((id) => directory[id]);
    expect(named).toContain("Priya Rao");
    expect(named).toContain("By Dev Menon on");
    expect(named).toContain("user-requester-1"); // the id stays beneath the name
    const unnamed = await render(() => undefined);
    expect(unnamed).toContain("user-requester-1");
    expect(unnamed).not.toContain("Priya Rao");
  });
});
