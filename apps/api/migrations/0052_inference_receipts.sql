CREATE TABLE IF NOT EXISTS federis_inference_receipts (
    receipt_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    receipt_timestamp TIMESTAMPTZ NOT NULL,
    model_id TEXT NOT NULL,
    model_version TEXT,
    policy_set_hash TEXT NOT NULL,
    question_hash TEXT NOT NULL,
    answer_hash TEXT NOT NULL,
    guardrail_status TEXT NOT NULL,
    hallucination_score NUMERIC NOT NULL,
    evidence_document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    signature TEXT NOT NULL,
    signer_key_id TEXT NOT NULL,
    signed_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_federis_inference_receipts_request
    ON federis_inference_receipts (request_id);

COMMENT ON TABLE federis_inference_receipts IS
  'Durable cryptographic receipts for completed governed inference requests.';
