-- Migration: 0009_model_provenance.sql
-- Description: Add model artifact signing, SBOM tracking, and maker-checker approval workflow
-- Created: 2026-06-09
-- Dependencies: Assumes model catalog table exists with model_id as primary key

-- ============================================================================
-- SECTION 1: Extend model catalog table with provenance and signing columns
-- ============================================================================

-- Create federis_model_catalog table if it doesn't exist
CREATE TABLE IF NOT EXISTS federis_model_catalog (
    model_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL,
    model_name TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_model_catalog IS 'Core model catalog table for tracking model artifacts';

ALTER TABLE federis_model_catalog
ADD COLUMN IF NOT EXISTS signature_digest TEXT,
ADD COLUMN IF NOT EXISTS signature_algorithm TEXT CHECK (
    signature_algorithm IN ('COSIGN', 'GPG', 'SSH', NULL)
),
ADD COLUMN IF NOT EXISTS signer_identity TEXT,
ADD COLUMN IF NOT EXISTS signed_at TIMESTAMP WITH TIME ZONE,
ADD COLUMN IF NOT EXISTS sbom_ref TEXT,
ADD COLUMN IF NOT EXISTS sbom_format TEXT CHECK (
    sbom_format IN ('CYCLONEDX', 'SPDX', NULL)
),
ADD COLUMN IF NOT EXISTS sbom_verified_at TIMESTAMP WITH TIME ZONE,
ADD COLUMN IF NOT EXISTS provenance_source_repo TEXT,
ADD COLUMN IF NOT EXISTS provenance_commit_sha TEXT CHECK (
    provenance_commit_sha IS NULL OR
    provenance_commit_sha ~ '^[a-f0-9]{40}$'
),
ADD COLUMN IF NOT EXISTS provenance_build_timestamp TIMESTAMP WITH TIME ZONE,
ADD COLUMN IF NOT EXISTS approval_status TEXT DEFAULT 'CANDIDATE' CHECK (
    approval_status IN ('CANDIDATE', 'SECURITY_REVIEW', 'POLICY_REVIEW', 'APPROVED', 'REJECTED')
),
ADD COLUMN IF NOT EXISTS requires_maker_checker BOOLEAN DEFAULT false,
ADD COLUMN IF NOT EXISTS approval_count INTEGER DEFAULT 0 CHECK (approval_count >= 0);

-- Add comments for documentation
COMMENT ON COLUMN federis_model_catalog.signature_digest IS 'Cryptographic hash/digest of the model artifact signature';
COMMENT ON COLUMN federis_model_catalog.signature_algorithm IS 'Algorithm used for signing: COSIGN (sigstore), GPG, or SSH';
COMMENT ON COLUMN federis_model_catalog.signer_identity IS 'Identity of the signer (email, key fingerprint, or OIDC identity)';
COMMENT ON COLUMN federis_model_catalog.signed_at IS 'Timestamp when the model artifact was signed';
COMMENT ON COLUMN federis_model_catalog.sbom_ref IS 'S3 URI or URL reference to the SBOM document';
COMMENT ON COLUMN federis_model_catalog.sbom_format IS 'SBOM format standard: CycloneDX or SPDX';
COMMENT ON COLUMN federis_model_catalog.sbom_verified_at IS 'Last timestamp when SBOM was verified against artifact';
COMMENT ON COLUMN federis_model_catalog.provenance_source_repo IS 'Source repository URL for provenance tracking';
COMMENT ON COLUMN federis_model_catalog.provenance_commit_sha IS 'Git commit SHA (40-char hex) for build reproducibility';
COMMENT ON COLUMN federis_model_catalog.provenance_build_timestamp IS 'Timestamp when the model was built';
COMMENT ON COLUMN federis_model_catalog.approval_status IS 'Current approval workflow status';
COMMENT ON COLUMN federis_model_catalog.requires_maker_checker IS 'Whether this model requires maker-checker approval';
COMMENT ON COLUMN federis_model_catalog.approval_count IS 'Number of approvals received';

-- ============================================================================
-- SECTION 2: Create model approvals tracking table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_approvals (
    approval_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    model_id UUID NOT NULL,
    approver_id UUID NOT NULL,
    approval_type TEXT NOT NULL CHECK (
        approval_type IN ('SECURITY', 'POLICY', 'TECHNICAL', 'COMPLIANCE')
    ),
    approval_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        approval_status IN ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED')
    ),
    approval_notes TEXT,
    risk_assessment TEXT CHECK (
        risk_assessment IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL', NULL)
    ),
    approved_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMP WITH TIME ZONE,
    revocation_reason TEXT,
    tenant_id UUID NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    metadata JSONB DEFAULT '{}'::jsonb,

    -- Foreign key constraints
    CONSTRAINT fk_model_approvals_model
        FOREIGN KEY (model_id)
        REFERENCES federis_model_catalog(model_id)
        ON DELETE CASCADE,

    -- Prevent duplicate active approvals from same approver for same type
    -- Note: This constraint allows multiple status values but prevents duplicates within each status
    CONSTRAINT unique_active_approval
        UNIQUE (model_id, approver_id, approval_type, approval_status)
    -- Alternative: Use partial unique index for only active approvals
    -- CREATE UNIQUE INDEX unique_active_pending_approval ON federis_model_approvals
    --   (model_id, approver_id, approval_type)
    --   WHERE approval_status IN ('PENDING', 'APPROVED') AND revoked_at IS NULL;
);

-- Add table comment
COMMENT ON TABLE federis_model_approvals IS 'Tracks maker-checker approval workflow for model artifacts';
COMMENT ON COLUMN federis_model_approvals.approval_type IS 'Type of approval: SECURITY (vuln scan), POLICY (compliance), TECHNICAL (code review), COMPLIANCE (regulatory)';
COMMENT ON COLUMN federis_model_approvals.risk_assessment IS 'Risk level assessed by approver';
COMMENT ON COLUMN federis_model_approvals.metadata IS 'Additional approval context (scan results, policy violations, etc.)';

-- ============================================================================
-- SECTION 3: Create audit log table for signing and verification events
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_signature_audit (
    audit_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    model_id UUID NOT NULL,
    event_type TEXT NOT NULL CHECK (
        event_type IN ('SIGNATURE_CREATED', 'SIGNATURE_VERIFIED', 'SIGNATURE_FAILED',
                       'SBOM_ATTACHED', 'SBOM_VERIFIED', 'SBOM_MISSING',
                       'PROVENANCE_RECORDED', 'APPROVAL_REQUESTED', 'APPROVAL_GRANTED', 'APPROVAL_REVOKED')
    ),
    event_status TEXT NOT NULL CHECK (
        event_status IN ('SUCCESS', 'FAILURE', 'WARNING')
    ),
    event_details JSONB DEFAULT '{}'::jsonb,
    performed_by UUID,
    tenant_id UUID NOT NULL,
    event_timestamp TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    ip_address INET,
    user_agent TEXT,

    CONSTRAINT fk_signature_audit_model
        FOREIGN KEY (model_id)
        REFERENCES federis_model_catalog(model_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_model_signature_audit IS 'Immutable audit log for all model signing, verification, and approval events';

-- ============================================================================
-- SECTION 4: Create indexes for performance
-- ============================================================================

-- Indexes on federis_model_catalog
CREATE INDEX IF NOT EXISTS idx_model_catalog_approval_status
    ON federis_model_catalog(approval_status)
    WHERE approval_status IN ('CANDIDATE', 'SECURITY_REVIEW', 'POLICY_REVIEW');

CREATE INDEX IF NOT EXISTS idx_model_catalog_requires_maker_checker
    ON federis_model_catalog(requires_maker_checker)
    WHERE requires_maker_checker = true;

CREATE INDEX IF NOT EXISTS idx_model_catalog_signed_at
    ON federis_model_catalog(signed_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_model_catalog_signature_algorithm
    ON federis_model_catalog(signature_algorithm)
    WHERE signature_algorithm IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_model_catalog_sbom_verified_at
    ON federis_model_catalog(sbom_verified_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_model_catalog_provenance_repo
    ON federis_model_catalog(provenance_source_repo)
    WHERE provenance_source_repo IS NOT NULL;

-- Indexes on federis_model_approvals
CREATE INDEX IF NOT EXISTS idx_model_approvals_model_id
    ON federis_model_approvals(model_id, approval_status);

CREATE INDEX IF NOT EXISTS idx_model_approvals_approver_id
    ON federis_model_approvals(approver_id, approved_at DESC);

CREATE INDEX IF NOT EXISTS idx_model_approvals_tenant_id
    ON federis_model_approvals(tenant_id, approval_status);

CREATE INDEX IF NOT EXISTS idx_model_approvals_type_status
    ON federis_model_approvals(approval_type, approval_status, approved_at DESC);

CREATE INDEX IF NOT EXISTS idx_model_approvals_revoked
    ON federis_model_approvals(revoked_at)
    WHERE revoked_at IS NOT NULL;

-- Indexes on federis_model_signature_audit
CREATE INDEX IF NOT EXISTS idx_signature_audit_model_id
    ON federis_model_signature_audit(model_id, event_timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_signature_audit_event_type
    ON federis_model_signature_audit(event_type, event_timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_signature_audit_tenant_id
    ON federis_model_signature_audit(tenant_id, event_timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_signature_audit_event_status
    ON federis_model_signature_audit(event_status, event_timestamp DESC)
    WHERE event_status = 'FAILURE';

-- GIN index for JSONB metadata search
CREATE INDEX IF NOT EXISTS idx_model_approvals_metadata
    ON federis_model_approvals USING GIN(metadata);

CREATE INDEX IF NOT EXISTS idx_signature_audit_details
    ON federis_model_signature_audit USING GIN(event_details);

-- ============================================================================
-- SECTION 5: Create verification and approval functions
-- ============================================================================

-- Function: verify_model_signature
-- Purpose: Validates that a model has a valid signature and returns verification status
CREATE OR REPLACE FUNCTION verify_model_signature(p_model_id UUID)
RETURNS TABLE (
    is_valid BOOLEAN,
    signature_present BOOLEAN,
    algorithm TEXT,
    signer TEXT,
    signed_at TIMESTAMP WITH TIME ZONE,
    verification_message TEXT
) AS $$
DECLARE
    v_signature_digest TEXT;
    v_signature_algorithm TEXT;
    v_signer_identity TEXT;
    v_signed_at TIMESTAMP WITH TIME ZONE;
BEGIN
    -- Fetch signature details
    SELECT
        mc.signature_digest,
        mc.signature_algorithm,
        mc.signer_identity,
        mc.signed_at
    INTO
        v_signature_digest,
        v_signature_algorithm,
        v_signer_identity,
        v_signed_at
    FROM federis_model_catalog mc
    WHERE mc.model_id = p_model_id;

    -- Check if model exists
    IF NOT FOUND THEN
        RETURN QUERY SELECT
            false,
            false,
            NULL::TEXT,
            NULL::TEXT,
            NULL::TIMESTAMP WITH TIME ZONE,
            'Model not found'::TEXT;
        RETURN;
    END IF;

    -- Check if signature is present
    IF v_signature_digest IS NULL OR v_signature_algorithm IS NULL THEN
        RETURN QUERY SELECT
            false,
            false,
            v_signature_algorithm,
            v_signer_identity,
            v_signed_at,
            'No signature present'::TEXT;
        RETURN;
    END IF;

    -- Signature is present, perform basic validation
    -- In production, this would call external verification service
    IF v_signed_at IS NOT NULL AND
       v_signed_at > (CURRENT_TIMESTAMP - INTERVAL '2 years') AND
       LENGTH(v_signature_digest) >= 32 THEN
        RETURN QUERY SELECT
            true,
            true,
            v_signature_algorithm,
            v_signer_identity,
            v_signed_at,
            'Signature present and valid'::TEXT;
    ELSE
        RETURN QUERY SELECT
            false,
            true,
            v_signature_algorithm,
            v_signer_identity,
            v_signed_at,
            'Signature present but validation failed'::TEXT;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION verify_model_signature IS 'Verifies model signature presence and basic validity';

-- Function: check_sbom_present
-- Purpose: Checks if model has an SBOM and returns verification status
CREATE OR REPLACE FUNCTION check_sbom_present(p_model_id UUID)
RETURNS TABLE (
    sbom_exists BOOLEAN,
    sbom_ref TEXT,
    sbom_format TEXT,
    last_verified TIMESTAMP WITH TIME ZONE,
    verification_status TEXT
) AS $$
DECLARE
    v_sbom_ref TEXT;
    v_sbom_format TEXT;
    v_sbom_verified_at TIMESTAMP WITH TIME ZONE;
BEGIN
    SELECT
        mc.sbom_ref,
        mc.sbom_format,
        mc.sbom_verified_at
    INTO
        v_sbom_ref,
        v_sbom_format,
        v_sbom_verified_at
    FROM federis_model_catalog mc
    WHERE mc.model_id = p_model_id;

    IF NOT FOUND THEN
        RETURN QUERY SELECT
            false,
            NULL::TEXT,
            NULL::TEXT,
            NULL::TIMESTAMP WITH TIME ZONE,
            'Model not found'::TEXT;
        RETURN;
    END IF;

    IF v_sbom_ref IS NULL THEN
        RETURN QUERY SELECT
            false,
            NULL::TEXT,
            NULL::TEXT,
            NULL::TIMESTAMP WITH TIME ZONE,
            'No SBOM attached'::TEXT;
        RETURN;
    END IF;

    -- Check if SBOM verification is recent (within 30 days)
    IF v_sbom_verified_at IS NULL THEN
        RETURN QUERY SELECT
            true,
            v_sbom_ref,
            v_sbom_format,
            v_sbom_verified_at,
            'SBOM present but never verified'::TEXT;
    ELSIF v_sbom_verified_at > (CURRENT_TIMESTAMP - INTERVAL '30 days') THEN
        RETURN QUERY SELECT
            true,
            v_sbom_ref,
            v_sbom_format,
            v_sbom_verified_at,
            'SBOM present and recently verified'::TEXT;
    ELSE
        RETURN QUERY SELECT
            true,
            v_sbom_ref,
            v_sbom_format,
            v_sbom_verified_at,
            'SBOM present but verification expired'::TEXT;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION check_sbom_present IS 'Checks SBOM presence and verification status for a model';

-- Function: requires_model_maker_checker
-- Purpose: Determines if a model requires maker-checker approval
CREATE OR REPLACE FUNCTION requires_model_maker_checker(p_model_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
    v_requires_maker_checker BOOLEAN;
    v_approval_status TEXT;
BEGIN
    SELECT
        mc.requires_maker_checker,
        mc.approval_status
    INTO
        v_requires_maker_checker,
        v_approval_status
    FROM federis_model_catalog mc
    WHERE mc.model_id = p_model_id;

    IF NOT FOUND THEN
        RETURN false;
    END IF;

    -- Return true if maker-checker is required and status is not APPROVED or REJECTED
    RETURN v_requires_maker_checker AND
           v_approval_status NOT IN ('APPROVED', 'REJECTED');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION requires_model_maker_checker IS 'Checks if model requires maker-checker approval workflow';

-- Function: has_sufficient_model_approvals
-- Purpose: Checks if model has sufficient approvals to proceed
CREATE OR REPLACE FUNCTION has_sufficient_model_approvals(p_model_id UUID)
RETURNS TABLE (
    sufficient BOOLEAN,
    required_approvals INTEGER,
    current_approvals INTEGER,
    missing_approval_types TEXT[],
    approval_details JSONB
) AS $$
DECLARE
    v_requires_maker_checker BOOLEAN;
    v_approval_count INTEGER;
    v_security_approvals INTEGER;
    v_policy_approvals INTEGER;
    v_required_security INTEGER := 1;
    v_required_policy INTEGER := 1;
    v_missing_types TEXT[] := ARRAY[]::TEXT[];
    v_details JSONB;
BEGIN
    -- Get model approval requirements
    SELECT
        mc.requires_maker_checker,
        mc.approval_count
    INTO
        v_requires_maker_checker,
        v_approval_count
    FROM federis_model_catalog mc
    WHERE mc.model_id = p_model_id;

    IF NOT FOUND THEN
        RETURN QUERY SELECT
            false,
            0,
            0,
            ARRAY['MODEL_NOT_FOUND']::TEXT[],
            '{}'::JSONB;
        RETURN;
    END IF;

    -- If maker-checker not required, return true
    IF NOT v_requires_maker_checker THEN
        RETURN QUERY SELECT
            true,
            0,
            0,
            ARRAY[]::TEXT[],
            jsonb_build_object('maker_checker_required', false);
        RETURN;
    END IF;

    -- Count active approvals by type
    SELECT
        COUNT(*) FILTER (WHERE approval_type = 'SECURITY' AND approval_status = 'APPROVED'),
        COUNT(*) FILTER (WHERE approval_type = 'POLICY' AND approval_status = 'APPROVED')
    INTO
        v_security_approvals,
        v_policy_approvals
    FROM federis_model_approvals
    WHERE model_id = p_model_id
      AND approval_status = 'APPROVED'
      AND revoked_at IS NULL;

    -- Determine missing approval types
    IF v_security_approvals < v_required_security THEN
        v_missing_types := array_append(v_missing_types, 'SECURITY');
    END IF;

    IF v_policy_approvals < v_required_policy THEN
        v_missing_types := array_append(v_missing_types, 'POLICY');
    END IF;

    -- Build details JSON
    v_details := jsonb_build_object(
        'security_approvals', v_security_approvals,
        'policy_approvals', v_policy_approvals,
        'required_security', v_required_security,
        'required_policy', v_required_policy,
        'total_active_approvals', v_approval_count
    );

    -- Return result
    RETURN QUERY SELECT
        (v_security_approvals >= v_required_security AND
         v_policy_approvals >= v_required_policy),
        (v_required_security + v_required_policy),
        v_approval_count,
        v_missing_types,
        v_details;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION has_sufficient_model_approvals IS 'Checks if model has sufficient approvals (SECURITY and POLICY) to proceed';

-- ============================================================================
-- SECTION 6: Create trigger functions for automatic updates
-- ============================================================================

-- Trigger function: Update approval_count on model_catalog
CREATE OR REPLACE FUNCTION update_model_approval_count()
RETURNS TRIGGER AS $$
BEGIN
    -- Update the approval count in model catalog
    UPDATE federis_model_catalog
    SET
        approval_count = (
            SELECT COUNT(*)
            FROM federis_model_approvals
            WHERE model_id = NEW.model_id
              AND approval_status = 'APPROVED'
              AND revoked_at IS NULL
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE model_id = NEW.model_id;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_approval_count ON federis_model_approvals;
CREATE TRIGGER trigger_update_approval_count
    AFTER INSERT OR UPDATE OF approval_status, revoked_at ON federis_model_approvals
    FOR EACH ROW
    EXECUTE FUNCTION update_model_approval_count();

-- Trigger function: Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_model_approvals_updated_at ON federis_model_approvals;
CREATE TRIGGER trigger_model_approvals_updated_at
    BEFORE UPDATE ON federis_model_approvals
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp();

-- ============================================================================
-- SECTION 7: Row Level Security (RLS) Policies
-- ============================================================================

-- Enable RLS on tables
ALTER TABLE federis_model_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_signature_audit ENABLE ROW LEVEL SECURITY;

-- Policy: Users can view approvals for their tenant
CREATE POLICY model_approvals_tenant_select ON federis_model_approvals
    FOR SELECT
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Policy: Users can insert approvals for their tenant
CREATE POLICY model_approvals_tenant_insert ON federis_model_approvals
    FOR INSERT
    WITH CHECK (
        tenant_id::text = current_setting('app.current_tenant_id', true)::text AND
        approver_id::text = current_setting('app.current_user_id', true)::text
    );

-- Policy: Users can update their own approvals
CREATE POLICY model_approvals_own_update ON federis_model_approvals
    FOR UPDATE
    USING (
        tenant_id::text = current_setting('app.current_tenant_id', true)::text AND
        approver_id::text = current_setting('app.current_user_id', true)::text
    );

-- Policy: View audit logs for own tenant
CREATE POLICY signature_audit_tenant_select ON federis_model_signature_audit
    FOR SELECT
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Policy: Insert audit logs for own tenant
CREATE POLICY signature_audit_tenant_insert ON federis_model_signature_audit
    FOR INSERT
    WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Policy: Admin users can see all (requires role check in application layer)
CREATE POLICY model_approvals_admin_all ON federis_model_approvals
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY signature_audit_admin_all ON federis_model_signature_audit
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin');

-- ============================================================================
-- SECTION 8: Helper views for common queries
-- ============================================================================

-- View: Models pending approval
CREATE OR REPLACE VIEW v_models_pending_approval AS
SELECT
    mc.model_id,
    mc.model_name,
    mc.approval_status,
    mc.requires_maker_checker,
    mc.approval_count,
    mc.signed_at,
    mc.signature_algorithm,
    mc.signer_identity,
    mc.sbom_ref IS NOT NULL AS has_sbom,
    mc.provenance_source_repo,
    mc.provenance_commit_sha,
    mc.tenant_id,
    COUNT(DISTINCT ma.approver_id) FILTER (WHERE ma.approval_status = 'APPROVED' AND ma.revoked_at IS NULL) AS approved_by_count,
    ARRAY_AGG(DISTINCT ma.approval_type) FILTER (WHERE ma.approval_status = 'APPROVED' AND ma.revoked_at IS NULL) AS approval_types_received
FROM federis_model_catalog mc
LEFT JOIN federis_model_approvals ma ON mc.model_id = ma.model_id
WHERE mc.requires_maker_checker = true
  AND mc.approval_status IN ('CANDIDATE', 'SECURITY_REVIEW', 'POLICY_REVIEW')
GROUP BY mc.model_id, mc.model_name, mc.approval_status, mc.requires_maker_checker,
         mc.approval_count, mc.signed_at, mc.signature_algorithm, mc.signer_identity,
         mc.sbom_ref, mc.provenance_source_repo, mc.provenance_commit_sha, mc.tenant_id;

COMMENT ON VIEW v_models_pending_approval IS 'Models requiring maker-checker approval with current status';

-- View: Model compliance summary
CREATE OR REPLACE VIEW v_model_compliance_summary AS
SELECT
    mc.model_id,
    mc.model_name,
    mc.approval_status,
    mc.signature_digest IS NOT NULL AS is_signed,
    mc.signature_algorithm,
    mc.signed_at,
    mc.sbom_ref IS NOT NULL AS has_sbom,
    mc.sbom_format,
    mc.sbom_verified_at,
    mc.provenance_source_repo IS NOT NULL AS has_provenance,
    mc.provenance_commit_sha,
    mc.provenance_build_timestamp,
    mc.requires_maker_checker,
    mc.approval_count,
    CASE
        WHEN mc.signature_digest IS NOT NULL AND
             mc.sbom_ref IS NOT NULL AND
             mc.provenance_source_repo IS NOT NULL THEN 'FULL_COMPLIANCE'
        WHEN mc.signature_digest IS NOT NULL AND
             mc.sbom_ref IS NOT NULL THEN 'PARTIAL_COMPLIANCE'
        WHEN mc.signature_digest IS NOT NULL THEN 'SIGNATURE_ONLY'
        ELSE 'NON_COMPLIANT'
    END AS compliance_level,
    mc.tenant_id
FROM federis_model_catalog mc;

COMMENT ON VIEW v_model_compliance_summary IS 'Compliance status summary for all models';

-- ============================================================================
-- SECTION 9: Grant permissions (adjust roles as needed)
-- ============================================================================

-- Note: The 'authenticated' role must be created before these grants, or use PUBLIC
-- Create authenticated role if it doesn't exist
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated;
    END IF;
END
$$;

-- Grant usage on functions to authenticated users
GRANT EXECUTE ON FUNCTION verify_model_signature(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION check_sbom_present(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION requires_model_maker_checker(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION has_sufficient_model_approvals(UUID) TO authenticated;

-- Grant select on views to authenticated users
GRANT SELECT ON v_models_pending_approval TO authenticated;
GRANT SELECT ON v_model_compliance_summary TO authenticated;

-- ============================================================================
-- Migration complete
-- ============================================================================
