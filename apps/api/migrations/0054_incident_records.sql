CREATE TABLE IF NOT EXISTS federis_incident_records (
    incident_id UUID PRIMARY KEY,
    tenant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_federis_incident_records_tenants
    ON federis_incident_records USING GIN (tenant_ids);

CREATE INDEX IF NOT EXISTS idx_federis_incident_records_updated
    ON federis_incident_records (updated_at DESC);
