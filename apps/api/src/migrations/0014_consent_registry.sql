CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS federis_consent_records (
  consent_id         TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id          TEXT NOT NULL,
  customer_id        TEXT NOT NULL,
  purposes           JSONB NOT NULL DEFAULT '[]',
  granted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ,
  withdrawn_at       TIMESTAMPTZ,
  status             TEXT NOT NULL DEFAULT 'ACTIVE'
                       CHECK (status IN ('ACTIVE', 'WITHDRAWN', 'EXPIRED')),
  lawful_basis       TEXT NOT NULL,
  data_categories    JSONB NOT NULL DEFAULT '[]',
  processor_id       TEXT NOT NULL,
  consent_token      TEXT NOT NULL,  -- HMAC-SHA256 of key fields
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consent_id)
);

CREATE INDEX IF NOT EXISTS idx_consent_tenant_customer
  ON federis_consent_records(tenant_id, customer_id, status);

CREATE INDEX IF NOT EXISTS idx_consent_token
  ON federis_consent_records(consent_token);

-- Materialised view: current consent state per customer × purpose
CREATE TABLE IF NOT EXISTS federis_consent_current (
  tenant_id   TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  consent_id  TEXT NOT NULL REFERENCES federis_consent_records(consent_id),
  expires_at  TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, customer_id, purpose)
);

COMMENT ON TABLE federis_consent_records IS 'Append-only consent event log per DPDP Act 2023';
COMMENT ON TABLE federis_consent_current IS 'Current active consent per customer-purpose pair';
