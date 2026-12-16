/**
 * Durable store for a signed lifecycle-proof PDF's exact canonical content.
 *
 * The PDF used to print this content in full as an "Appendix: Signed
 * Content (canonical JSON)" section, purely so POST
 * .../lifecycle-proof/verify had something to check against later — the
 * canonicalJson computed at generation time (admin.ts) was never persisted
 * anywhere, so the appendix text was the *only* durable copy of it.
 * Removed because it made the exported document longer and more awkward
 * to read for no cryptographic benefit (the real tamper-evidence is the
 * PKCS#7 certificate signature over the whole PDF, which covers the
 * document regardless of what's printed in it — see pdf-cert-signing.ts).
 *
 * This store now holds that same content server-side, keyed by the
 * proof's own id (ModelLifecycleProofResponse.proof.proofId, itself an
 * audit-vault event id — already unique per generation), so /verify can
 * take just a proofId instead of requiring the caller to have copy-pasted
 * canonicalJson out of the PDF.
 *
 * Same PostgresDurableRecordRepository + Map-fallback pattern used
 * throughout this session (model-evidence-store.ts, rmcb-breach-register.ts).
 */

import type { PostgresDurableRecordRepository } from "./durable-record-repository.js";

export const LIFECYCLE_PROOF_CONTENT_NAMESPACE = "lifecycle-proof-content";

export type LifecycleProofContentRecord = {
  proofId: string;
  modelId: string;
  canonicalJson: string;
  contentHash: string;
  signature: string;
  createdAt: string;
};

const contentStore = new Map<string, LifecycleProofContentRecord>();

export const createLifecycleProofContentStore = (
  repository: PostgresDurableRecordRepository | undefined
) => {
  const save = async (tenantId: string, record: LifecycleProofContentRecord): Promise<void> => {
    if (repository) await repository.upsert(LIFECYCLE_PROOF_CONTENT_NAMESPACE, tenantId, record.proofId, record);
    else contentStore.set(record.proofId, record);
  };

  const getByProofId = async (
    tenantId: string,
    proofId: string
  ): Promise<LifecycleProofContentRecord | null> => {
    if (repository) {
      const found = await repository.get<LifecycleProofContentRecord>(LIFECYCLE_PROOF_CONTENT_NAMESPACE, tenantId, proofId);
      return found?.value ?? null;
    }
    return contentStore.get(proofId) ?? null;
  };

  return { save, getByProofId };
};

export type LifecycleProofContentStore = ReturnType<typeof createLifecycleProofContentStore>;
