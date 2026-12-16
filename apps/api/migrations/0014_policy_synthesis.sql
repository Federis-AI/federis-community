-- Migration: 0014_policy_synthesis.sql
-- Description: Add AI-assisted policy generation, conflict detection, and template management
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005) and session variable support for RLS (app.current_tenant_id)

-- ============================================================================
-- SECTION 1: Create policy synthesis jobs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_policy_synthesis_jobs (
    job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (
        status IN ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED')
    ),
    prompt TEXT NOT NULL,
    framework TEXT CHECK (
        framework IS NULL OR framework IN (
            'SOC2', 'ISO27001', 'GDPR', 'HIPAA', 'FEDRAMP', 'PCI_DSS',
            'DPDP_ACT', 'NIST_800_53', 'CCPA', 'LGPD'
        )
    ),
    template_id UUID,
    template_parameters JSONB DEFAULT '{}'::jsonb,
    generated_policy_id UUID,
    error_message TEXT,
    processing_time_ms INTEGER,
    model_used TEXT,
    confidence_score NUMERIC(3, 2) CHECK (
        confidence_score IS NULL OR (confidence_score >= 0.0 AND confidence_score <= 1.0)
    ),
    tenant_id UUID NOT NULL,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_policy_synthesis_jobs IS 'Tracks AI-assisted policy generation jobs';
COMMENT ON COLUMN federis_policy_synthesis_jobs.prompt IS 'Natural language policy requirement or description';
COMMENT ON COLUMN federis_policy_synthesis_jobs.framework IS 'Target compliance framework for generated policy';
COMMENT ON COLUMN federis_policy_synthesis_jobs.template_id IS 'Optional template used for generation';
COMMENT ON COLUMN federis_policy_synthesis_jobs.template_parameters IS 'Parameters passed to template (regions, roles, etc.)';
COMMENT ON COLUMN federis_policy_synthesis_jobs.generated_policy_id IS 'ID of generated policy if successful';
COMMENT ON COLUMN federis_policy_synthesis_jobs.confidence_score IS 'AI confidence in generated policy quality 0.0-1.0';
COMMENT ON COLUMN federis_policy_synthesis_jobs.model_used IS 'AI model used for generation (e.g., claude-opus-4)';

-- ============================================================================
-- SECTION 2: Create generated policies table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_generated_policies (
    policy_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL,
    title TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1.0.0',
    framework TEXT NOT NULL CHECK (
        framework IN (
            'SOC2', 'ISO27001', 'GDPR', 'HIPAA', 'FEDRAMP', 'PCI_DSS',
            'DPDP_ACT', 'NIST_800_53', 'CCPA', 'LGPD'
        )
    ),
    description TEXT NOT NULL,
    rules JSONB NOT NULL DEFAULT '[]'::jsonb,
    applicable_tenants TEXT[] DEFAULT ARRAY['all']::TEXT[],
    applicable_services TEXT[] DEFAULT ARRAY[]::TEXT[],
    effective_date TIMESTAMP WITH TIME ZONE,
    expiry_date TIMESTAMP WITH TIME ZONE,
    confidence NUMERIC(3, 2) NOT NULL CHECK (
        confidence >= 0.0 AND confidence <= 1.0
    ),
    synthesis_method TEXT NOT NULL CHECK (
        synthesis_method IN ('NATURAL_LANGUAGE', 'TEMPLATE_BASED', 'HYBRID', 'RULE_COMPOSITION')
    ),
    approval_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        approval_status IN ('PENDING', 'APPROVED', 'REJECTED', 'NEEDS_REVISION')
    ),
    approved_by UUID,
    approved_by_name TEXT,
    approved_at TIMESTAMP WITH TIME ZONE,
    rejection_reason TEXT,
    deployed BOOLEAN NOT NULL DEFAULT false,
    deployed_at TIMESTAMP WITH TIME ZONE,
    metadata JSONB DEFAULT '{}'::jsonb,
    tenant_id UUID NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_generated_policies_job
        FOREIGN KEY (job_id)
        REFERENCES federis_policy_synthesis_jobs(job_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_generated_policies IS 'AI-generated policies awaiting approval and deployment';
COMMENT ON COLUMN federis_generated_policies.rules IS 'JSON array of policy rules with conditions, actions, and effects';
COMMENT ON COLUMN federis_generated_policies.applicable_tenants IS 'Array of tenant IDs this policy applies to';
COMMENT ON COLUMN federis_generated_policies.synthesis_method IS 'How the policy was generated';
COMMENT ON COLUMN federis_generated_policies.approval_status IS 'Current approval workflow status';
COMMENT ON COLUMN federis_generated_policies.deployed IS 'Whether policy is active in enforcement engine';

-- ============================================================================
-- SECTION 3: Create policy templates table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_policy_templates (
    template_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    category TEXT NOT NULL CHECK (
        category IN (
            'DATA_RESIDENCY', 'ACCESS_CONTROL', 'PII_HANDLING',
            'MODEL_GOVERNANCE', 'RETENTION', 'ENCRYPTION',
            'AUDIT_LOGGING', 'INCIDENT_RESPONSE', 'BACKUP_DR'
        )
    ),
    framework TEXT NOT NULL CHECK (
        framework IN (
            'SOC2', 'ISO27001', 'GDPR', 'HIPAA', 'FEDRAMP', 'PCI_DSS',
            'DPDP_ACT', 'NIST_800_53', 'CCPA', 'LGPD'
        )
    ),
    description TEXT NOT NULL,
    parameters JSONB NOT NULL DEFAULT '[]'::jsonb,
    rule_template JSONB NOT NULL DEFAULT '[]'::jsonb,
    rule_count INTEGER NOT NULL DEFAULT 0 CHECK (rule_count >= 0),
    adoption_count INTEGER NOT NULL DEFAULT 0 CHECK (adoption_count >= 0),
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_policy_templates IS 'Reusable policy templates for common compliance scenarios';
COMMENT ON COLUMN federis_policy_templates.parameters IS 'JSON array of template parameters with name, type, required, description';
COMMENT ON COLUMN federis_policy_templates.rule_template IS 'Template rule structure with parameter placeholders';
COMMENT ON COLUMN federis_policy_templates.adoption_count IS 'Number of policies generated from this template';
COMMENT ON COLUMN federis_policy_templates.tenant_id IS 'Tenant-specific template if not global';

-- ============================================================================
-- SECTION 4: Create policy conflicts table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_policy_conflicts (
    conflict_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_a_id UUID NOT NULL,
    policy_a_title TEXT NOT NULL,
    policy_a_rule_id TEXT,
    policy_b_id UUID NOT NULL,
    policy_b_title TEXT NOT NULL,
    policy_b_rule_id TEXT,
    conflict_type TEXT NOT NULL CHECK (
        conflict_type IN (
            'CONTRADICTORY', 'OVERLAPPING_CONDITIONS', 'PRIORITY_AMBIGUITY',
            'SCOPE_CONFLICT', 'TEMPORAL_CONFLICT', 'AUTHORIZATION_CONFLICT'
        )
    ),
    severity TEXT NOT NULL DEFAULT 'WARNING' CHECK (
        severity IN ('BLOCKING', 'WARNING', 'INFO')
    ),
    description TEXT NOT NULL,
    detection_method TEXT NOT NULL CHECK (
        detection_method IN ('RULE_ANALYSIS', 'SEMANTIC_SIMILARITY', 'MANUAL_REPORT', 'RUNTIME_COLLISION')
    ),
    resolution_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
        resolution_status IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'ACCEPTED', 'WONT_FIX')
    ),
    suggested_resolution TEXT,
    resolved_by UUID,
    resolved_by_name TEXT,
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolution_notes TEXT,
    tenant_id UUID NOT NULL,
    detected_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_conflicts_policy_a
        FOREIGN KEY (policy_a_id)
        REFERENCES federis_generated_policies(policy_id)
        ON DELETE CASCADE,
    CONSTRAINT fk_conflicts_policy_b
        FOREIGN KEY (policy_b_id)
        REFERENCES federis_generated_policies(policy_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_policy_conflicts IS 'Detected conflicts between policies requiring resolution';
COMMENT ON COLUMN federis_policy_conflicts.conflict_type IS 'Type of conflict detected';
COMMENT ON COLUMN federis_policy_conflicts.severity IS 'BLOCKING prevents deployment, WARNING allows with caution, INFO is advisory';
COMMENT ON COLUMN federis_policy_conflicts.detection_method IS 'How conflict was discovered';
COMMENT ON COLUMN federis_policy_conflicts.suggested_resolution IS 'AI-generated suggestion for resolving conflict';

-- ============================================================================
-- SECTION 5: Create policy test results table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_policy_test_results (
    test_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_id UUID NOT NULL,
    test_suite TEXT NOT NULL,
    test_case_name TEXT NOT NULL,
    test_input JSONB NOT NULL,
    expected_outcome TEXT NOT NULL,
    actual_outcome TEXT NOT NULL,
    passed BOOLEAN NOT NULL,
    execution_time_ms INTEGER,
    failure_reason TEXT,
    tenant_id UUID NOT NULL,
    executed_by UUID,
    executed_by_name TEXT,
    executed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_test_results_policy
        FOREIGN KEY (policy_id)
        REFERENCES federis_generated_policies(policy_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_policy_test_results IS 'Test results for policy validation before deployment';
COMMENT ON COLUMN federis_policy_test_results.test_suite IS 'Test suite name (compliance, security, performance, etc.)';
COMMENT ON COLUMN federis_policy_test_results.test_input IS 'Test case input data';
COMMENT ON COLUMN federis_policy_test_results.expected_outcome IS 'Expected policy decision (ALLOW, DENY, AUDIT)';
COMMENT ON COLUMN federis_policy_test_results.actual_outcome IS 'Actual policy engine decision';

-- ============================================================================
-- SECTION 6: Create policy suggestions table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_policy_suggestions (
    suggestion_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    suggestion_type TEXT NOT NULL CHECK (
        suggestion_type IN (
            'IMPROVEMENT', 'MISSING_COVERAGE', 'DEPRECATED',
            'CONFLICT_RESOLUTION', 'OPTIMIZATION', 'COMPLIANCE_GAP'
        )
    ),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    affected_policy_ids UUID[] DEFAULT ARRAY[]::UUID[],
    framework TEXT CHECK (
        framework IS NULL OR framework IN (
            'SOC2', 'ISO27001', 'GDPR', 'HIPAA', 'FEDRAMP', 'PCI_DSS',
            'DPDP_ACT', 'NIST_800_53', 'CCPA', 'LGPD'
        )
    ),
    confidence NUMERIC(3, 2) CHECK (
        confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)
    ),
    impact TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        impact IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
        status IN ('OPEN', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'OBSOLETE')
    ),
    suggested_changes JSONB,
    applied_by UUID,
    applied_by_name TEXT,
    applied_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID NOT NULL,
    suggested_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_policy_suggestions IS 'AI-generated suggestions for policy improvements';
COMMENT ON COLUMN federis_policy_suggestions.affected_policy_ids IS 'Array of policy IDs this suggestion affects';
COMMENT ON COLUMN federis_policy_suggestions.suggested_changes IS 'JSON describing specific changes to apply';

-- ============================================================================
-- SECTION 7: Create indexes for performance
-- ============================================================================

-- Jobs indexes
CREATE INDEX IF NOT EXISTS idx_synthesis_jobs_tenant ON federis_policy_synthesis_jobs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_synthesis_jobs_status ON federis_policy_synthesis_jobs(status);
CREATE INDEX IF NOT EXISTS idx_synthesis_jobs_created ON federis_policy_synthesis_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_synthesis_jobs_framework ON federis_policy_synthesis_jobs(framework);

-- Generated policies indexes
CREATE INDEX IF NOT EXISTS idx_generated_policies_tenant ON federis_generated_policies(tenant_id);
CREATE INDEX IF NOT EXISTS idx_generated_policies_job ON federis_generated_policies(job_id);
CREATE INDEX IF NOT EXISTS idx_generated_policies_approval ON federis_generated_policies(approval_status);
CREATE INDEX IF NOT EXISTS idx_generated_policies_framework ON federis_generated_policies(framework);
CREATE INDEX IF NOT EXISTS idx_generated_policies_deployed ON federis_generated_policies(deployed) WHERE deployed = true;

-- Templates indexes
CREATE INDEX IF NOT EXISTS idx_policy_templates_category ON federis_policy_templates(category);
CREATE INDEX IF NOT EXISTS idx_policy_templates_framework ON federis_policy_templates(framework);
CREATE INDEX IF NOT EXISTS idx_policy_templates_enabled ON federis_policy_templates(enabled) WHERE enabled = true;
CREATE INDEX IF NOT EXISTS idx_policy_templates_adoption ON federis_policy_templates(adoption_count DESC);

-- Conflicts indexes
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_tenant ON federis_policy_conflicts(tenant_id);
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_policy_a ON federis_policy_conflicts(policy_a_id);
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_policy_b ON federis_policy_conflicts(policy_b_id);
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_severity ON federis_policy_conflicts(severity);
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_status ON federis_policy_conflicts(resolution_status);
CREATE INDEX IF NOT EXISTS idx_policy_conflicts_open ON federis_policy_conflicts(tenant_id, resolution_status)
    WHERE resolution_status IN ('OPEN', 'INVESTIGATING');

-- Test results indexes
CREATE INDEX IF NOT EXISTS idx_policy_test_results_policy ON federis_policy_test_results(policy_id);
CREATE INDEX IF NOT EXISTS idx_policy_test_results_tenant ON federis_policy_test_results(tenant_id);
CREATE INDEX IF NOT EXISTS idx_policy_test_results_passed ON federis_policy_test_results(passed);

-- Suggestions indexes
CREATE INDEX IF NOT EXISTS idx_policy_suggestions_tenant ON federis_policy_suggestions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_policy_suggestions_type ON federis_policy_suggestions(suggestion_type);
CREATE INDEX IF NOT EXISTS idx_policy_suggestions_status ON federis_policy_suggestions(status);
CREATE INDEX IF NOT EXISTS idx_policy_suggestions_impact ON federis_policy_suggestions(impact);

-- ============================================================================
-- SECTION 8: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_policy_synthesis_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_synthesis_jobs_updated_at ON federis_policy_synthesis_jobs;
CREATE TRIGGER trigger_synthesis_jobs_updated_at
    BEFORE UPDATE ON federis_policy_synthesis_jobs
    FOR EACH ROW
    EXECUTE FUNCTION update_policy_synthesis_updated_at();

DROP TRIGGER IF EXISTS trigger_generated_policies_updated_at ON federis_generated_policies;
CREATE TRIGGER trigger_generated_policies_updated_at
    BEFORE UPDATE ON federis_generated_policies
    FOR EACH ROW
    EXECUTE FUNCTION update_policy_synthesis_updated_at();

DROP TRIGGER IF EXISTS trigger_policy_templates_updated_at ON federis_policy_templates;
CREATE TRIGGER trigger_policy_templates_updated_at
    BEFORE UPDATE ON federis_policy_templates
    FOR EACH ROW
    EXECUTE FUNCTION update_policy_synthesis_updated_at();

DROP TRIGGER IF EXISTS trigger_policy_conflicts_updated_at ON federis_policy_conflicts;
CREATE TRIGGER trigger_policy_conflicts_updated_at
    BEFORE UPDATE ON federis_policy_conflicts
    FOR EACH ROW
    EXECUTE FUNCTION update_policy_synthesis_updated_at();

DROP TRIGGER IF EXISTS trigger_policy_suggestions_updated_at ON federis_policy_suggestions;
CREATE TRIGGER trigger_policy_suggestions_updated_at
    BEFORE UPDATE ON federis_policy_suggestions
    FOR EACH ROW
    EXECUTE FUNCTION update_policy_synthesis_updated_at();

-- Trigger to increment adoption count
CREATE OR REPLACE FUNCTION increment_template_adoption()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.template_id IS NOT NULL THEN
        UPDATE federis_policy_templates
        SET adoption_count = adoption_count + 1
        WHERE template_id = NEW.template_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_increment_template_adoption ON federis_policy_synthesis_jobs;
CREATE TRIGGER trigger_increment_template_adoption
    AFTER INSERT ON federis_policy_synthesis_jobs
    FOR EACH ROW
    WHEN (NEW.template_id IS NOT NULL)
    EXECUTE FUNCTION increment_template_adoption();

-- ============================================================================
-- SECTION 9: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_policy_synthesis_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_generated_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_policy_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_policy_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_policy_test_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_policy_suggestions ENABLE ROW LEVEL SECURITY;

-- Jobs policies
DROP POLICY IF EXISTS synthesis_jobs_tenant_isolation ON federis_policy_synthesis_jobs;
CREATE POLICY synthesis_jobs_tenant_isolation ON federis_policy_synthesis_jobs
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Generated policies policies
DROP POLICY IF EXISTS generated_policies_tenant_isolation ON federis_generated_policies;
CREATE POLICY generated_policies_tenant_isolation ON federis_generated_policies
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Templates policies (allow access to global templates + tenant-specific)
DROP POLICY IF EXISTS policy_templates_access ON federis_policy_templates;
CREATE POLICY policy_templates_access ON federis_policy_templates
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Conflicts policies
DROP POLICY IF EXISTS policy_conflicts_tenant_isolation ON federis_policy_conflicts;
CREATE POLICY policy_conflicts_tenant_isolation ON federis_policy_conflicts
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Test results policies
DROP POLICY IF EXISTS policy_test_results_tenant_isolation ON federis_policy_test_results;
CREATE POLICY policy_test_results_tenant_isolation ON federis_policy_test_results
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Suggestions policies
DROP POLICY IF EXISTS policy_suggestions_tenant_isolation ON federis_policy_suggestions;
CREATE POLICY policy_suggestions_tenant_isolation ON federis_policy_suggestions
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- ============================================================================
-- SECTION 10: Seed default templates
-- ============================================================================

-- Add unique constraint to prevent duplicate template inserts
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_policy_templates_name_framework'
    ) THEN
        ALTER TABLE federis_policy_templates ADD CONSTRAINT uq_policy_templates_name_framework UNIQUE (name, framework);
    END IF;
END $$;

-- Insert default policy templates
INSERT INTO federis_policy_templates (
    name,
    category,
    framework,
    description,
    parameters,
    rule_template,
    rule_count,
    enabled
) VALUES
(
    'Sovereign Data Residency',
    'DATA_RESIDENCY',
    'GDPR',
    'Enforces data localization within specified geographic boundaries with configurable exception handling.',
    '[
        {"name": "regions", "type": "string[]", "required": true, "description": "Allowed storage regions"},
        {"name": "dataClassifications", "type": "string[]", "required": true, "description": "Data types subject to residency"},
        {"name": "exceptionApprovalRole", "type": "string", "required": false, "description": "Role that can approve exceptions"}
    ]'::jsonb,
    '[]'::jsonb,
    5,
    true
),
(
    'Four-Eyes Principle Access Control',
    'ACCESS_CONTROL',
    'SOC2',
    'Requires dual approval for critical operations with separation of duties.',
    '[
        {"name": "resources", "type": "string[]", "required": true, "description": "Resources requiring dual approval"},
        {"name": "operations", "type": "string[]", "required": true, "description": "Operations requiring approval"},
        {"name": "approverRoles", "type": "string[]", "required": true, "description": "Roles authorized to approve"}
    ]'::jsonb,
    '[]'::jsonb,
    3,
    true
),
(
    'PII Data Retention Policy',
    'RETENTION',
    'GDPR',
    'Automatic data retention and deletion based on data classification and legal requirements.',
    '[
        {"name": "retentionPeriodDays", "type": "integer", "required": true, "description": "Retention period in days"},
        {"name": "dataTypes", "type": "string[]", "required": true, "description": "PII data types"},
        {"name": "deletionMethod", "type": "string", "required": true, "description": "SOFT_DELETE or HARD_DELETE"}
    ]'::jsonb,
    '[]'::jsonb,
    4,
    true
)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Migration complete
-- ============================================================================
