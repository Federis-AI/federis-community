CREATE TABLE IF NOT EXISTS federis_evidence_packs (
    pack_id UUID PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    framework TEXT NOT NULL,
    pack_type TEXT NOT NULL CHECK (
      pack_type IN ('PRE_DEPLOYMENT','CONTINUOUS_MONITORING','EXCEPTION','INCIDENT','REGULATORY')
    ),
    reporting_period_start TIMESTAMPTZ NOT NULL,
    reporting_period_end TIMESTAMPTZ NOT NULL,
    evidence JSONB NOT NULL,
    digest TEXT,
    signature_algorithm TEXT,
    signature TEXT,
    generated_by TEXT NOT NULL,
    generated_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_evidence_packs_tenant_period
    ON federis_evidence_packs (tenant_id, generated_at DESC);

ALTER TABLE federis_evidence_packs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS evidence_packs_tenant_isolation ON federis_evidence_packs;
CREATE POLICY evidence_packs_tenant_isolation ON federis_evidence_packs
    FOR ALL USING (
      tenant_id = current_setting('app.current_tenant_id', true)
    )
    WITH CHECK (
      tenant_id = current_setting('app.current_tenant_id', true)
    );
