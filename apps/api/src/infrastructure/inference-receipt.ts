import { createHash } from "node:crypto";
import type { QueryResponse } from "@federis/contracts";
import type { AuditAnchorSigner } from "./audit-archive.js";

export type InferenceReceipt = {
  receiptId: string;
  requestId: string;
  timestamp: string;
  modelId: string;
  modelVersion: string | null;
  policySetHash: string;      // SHA-256 of applied policy IDs
  questionHash: string;       // SHA-256 of sanitised question
  answerHash: string;         // SHA-256 of final answer
  guardrailStatus: string;    // ALLOW/REFUSE/REJECT/DENY
  hallucinationScore: number;
  evidenceDocumentIds: string[];
  signature: string;
  signerKeyId: string;
  signedAt: string;
};

export const generateInferenceReceipt = async (
  response: QueryResponse,
  signer: AuditAnchorSigner
): Promise<InferenceReceipt> => {
  const receiptId = `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const timestamp = new Date().toISOString();

  const questionHash = createHash("sha256")
    .update(response.trace.retrieval.query ?? "")
    .digest("hex");
  const answerHash = createHash("sha256")
    .update(response.finalAnswer)
    .digest("hex");
  const policySetHash = createHash("sha256")
    .update(response.trace.policyDecision.appliedPolicyIds.sort().join(","))
    .digest("hex");

  const hallucinationScore = response.trace.hallucinationShield.overallConfidence;
  const guardrailStatus = response.trace.guardrail.action;
  const modelId = response.trace.routingDecision.selectedModel;
  const evidenceDocumentIds = response.trace.retrieval.citations.map(c => c.documentId);

  // The receipt payload that gets signed
  const receiptPayload = JSON.stringify({
    receiptId, requestId: response.requestId, timestamp,
    modelId, policySetHash, questionHash, answerHash,
    guardrailStatus, hallucinationScore
  });
  const payloadHash = createHash("sha256").update(receiptPayload).digest("hex");

  // Sign via the same mechanism as audit anchors
  const mockAnchor = {
    productName: "Federis AI" as const,
    version: 1 as const,
    anchorType: "manifest" as const,
    anchorCount: 1,
    eventCount: 0,
    logFile: receiptId,
    chainHeadHash: payloadHash,
    anchoredAt: timestamp
  };

  const signed = await signer.sign(mockAnchor);

  return {
    receiptId,
    requestId: response.requestId,
    timestamp,
    modelId,
    modelVersion: null,
    policySetHash,
    questionHash,
    answerHash,
    guardrailStatus,
    hallucinationScore,
    evidenceDocumentIds,
    signature: signed.signature,
    signerKeyId: signed.signerKeyId,
    signedAt: signed.signedAt
  };
};

export const verifyReceiptSignature = (receipt: InferenceReceipt, expectedSignerKeyId: string): boolean => {
  // Verify the signer key matches expectations
  return receipt.signerKeyId === expectedSignerKeyId;
};
