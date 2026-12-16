CREATE TABLE IF NOT EXISTS federis_governance_artifacts (
    artifact_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id TEXT NOT NULL,
    artifact_type TEXT NOT NULL CHECK (artifact_type IN ('MODEL','PROMPT','TOOL','CORPUS')),
    artifact_name TEXT NOT NULL,
    artifact_version TEXT NOT NULL,
    digest TEXT NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
    status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
        CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','REVOKED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    requested_by TEXT NOT NULL,
    approved_by TEXT,
    approved_at TIMESTAMPTZ,
    signature_algorithm TEXT,
    signer_key_id TEXT,
    signature TEXT,
    revoked_by TEXT,
    revoked_at TIMESTAMPTZ,
    revocation_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, artifact_type, artifact_name, artifact_version, digest)
);

CREATE INDEX IF NOT EXISTS idx_governance_artifacts_lookup
    ON federis_governance_artifacts
      (tenant_id, artifact_type, artifact_name, status, created_at DESC);

ALTER TABLE federis_governance_artifacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS governance_artifacts_tenant_isolation ON federis_governance_artifacts;
CREATE POLICY governance_artifacts_tenant_isolation ON federis_governance_artifacts
    FOR ALL USING (
      tenant_id = current_setting('app.current_tenant_id', true)
    )
    WITH CHECK (
      tenant_id = current_setting('app.current_tenant_id', true)
    );
