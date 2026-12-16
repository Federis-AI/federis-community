import type { Pool } from "pg";
import type { InferenceReceipt } from "./inference-receipt.js";

export interface InferenceReceiptRepository {
  save(receipt: InferenceReceipt): Promise<void>;
  getById(receiptId: string): Promise<InferenceReceipt | null>;
  getByRequestId(requestId: string): Promise<InferenceReceipt | null>;
}

const rowToReceipt = (row: Record<string, unknown>): InferenceReceipt => ({
  receiptId: String(row.receipt_id),
  requestId: String(row.request_id),
  timestamp: new Date(String(row.receipt_timestamp)).toISOString(),
  modelId: String(row.model_id),
  modelVersion: row.model_version == null ? null : String(row.model_version),
  policySetHash: String(row.policy_set_hash),
  questionHash: String(row.question_hash),
  answerHash: String(row.answer_hash),
  guardrailStatus: String(row.guardrail_status),
  hallucinationScore: Number(row.hallucination_score),
  evidenceDocumentIds: Array.isArray(row.evidence_document_ids)
    ? row.evidence_document_ids.map(String)
    : [],
  signature: String(row.signature),
  signerKeyId: String(row.signer_key_id),
  signedAt: new Date(String(row.signed_at)).toISOString()
});

export class PostgresInferenceReceiptRepository implements InferenceReceiptRepository {
  constructor(private readonly pool: Pool) {}

  async save(receipt: InferenceReceipt): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_inference_receipts
        (receipt_id, request_id, receipt_timestamp, model_id, model_version,
         policy_set_hash, question_hash, answer_hash, guardrail_status,
         hallucination_score, evidence_document_ids, signature, signer_key_id, signed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)
       ON CONFLICT (receipt_id) DO NOTHING`,
      [
        receipt.receiptId,
        receipt.requestId,
        receipt.timestamp,
        receipt.modelId,
        receipt.modelVersion,
        receipt.policySetHash,
        receipt.questionHash,
        receipt.answerHash,
        receipt.guardrailStatus,
        receipt.hallucinationScore,
        JSON.stringify(receipt.evidenceDocumentIds),
        receipt.signature,
        receipt.signerKeyId,
        receipt.signedAt
      ]
    );
  }

  async getById(receiptId: string): Promise<InferenceReceipt | null> {
    const result = await this.pool.query(
      "SELECT * FROM federis_inference_receipts WHERE receipt_id = $1",
      [receiptId]
    );
    return result.rows[0] ? rowToReceipt(result.rows[0]) : null;
  }

  async getByRequestId(requestId: string): Promise<InferenceReceipt | null> {
    const result = await this.pool.query(
      "SELECT * FROM federis_inference_receipts WHERE request_id = $1",
      [requestId]
    );
    return result.rows[0] ? rowToReceipt(result.rows[0]) : null;
  }
}
