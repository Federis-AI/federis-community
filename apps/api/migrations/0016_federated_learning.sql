-- Migration: 0016_federated_learning.sql
-- Description: Add multi-tenant federated learning orchestration with differential privacy and secure aggregation
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005), model catalog tables

-- ============================================================================
-- SECTION 1: Create federated learning experiments table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_experiments (
    experiment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
        status IN ('DRAFT', 'RECRUITING', 'TRAINING', 'AGGREGATING', 'COMPLETED', 'FAILED', 'CANCELLED')
    ),
    model_architecture TEXT NOT NULL,
    base_model_id UUID,
    base_model_name TEXT,
    aggregation_strategy TEXT NOT NULL DEFAULT 'FED_AVG' CHECK (
        aggregation_strategy IN ('FED_AVG', 'FED_PROX', 'FED_ADAM', 'SECURE_AGG', 'WEIGHTED_AVG')
    ),
    target_rounds INTEGER NOT NULL DEFAULT 10 CHECK (target_rounds > 0),
    completed_rounds INTEGER NOT NULL DEFAULT 0 CHECK (completed_rounds >= 0),
    current_round_id UUID,
    min_participants_per_round INTEGER NOT NULL DEFAULT 2 CHECK (min_participants_per_round > 0),
    max_participants_per_round INTEGER,
    hyperparameters JSONB NOT NULL DEFAULT '{
        "learningRate": 0.001,
        "batchSize": 32,
        "localEpochs": 5,
        "clientFraction": 0.1
    }'::jsonb,
    privacy_config JSONB NOT NULL DEFAULT '{
        "differentialPrivacy": {
            "enabled": true,
            "epsilon": 8.0,
            "delta": 0.00001,
            "noiseMultiplier": 1.1,
            "maxGradNorm": 1.0
        },
        "secureAggregation": {
            "enabled": true,
            "protocol": "SECRET_SHARING",
            "threshold": 0.67
        },
        "privacyBudget": {
            "totalEpsilon": 8.0,
            "spentEpsilon": 0.0,
            "remainingEpsilon": 8.0,
            "accountingMethod": "RDP"
        }
    }'::jsonb,
    global_metrics JSONB DEFAULT '{
        "globalLoss": null,
        "globalAccuracy": null,
        "convergenceRate": null
    }'::jsonb,
    coordinator_tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT check_max_participants CHECK (
        max_participants_per_round IS NULL OR
        max_participants_per_round >= min_participants_per_round
    ),
    CONSTRAINT check_completed_rounds CHECK (completed_rounds <= target_rounds)
);

COMMENT ON TABLE federis_fl_experiments IS 'Federated learning experiments with privacy-preserving training';
COMMENT ON COLUMN federis_fl_experiments.aggregation_strategy IS 'Algorithm for aggregating local model updates';
COMMENT ON COLUMN federis_fl_experiments.hyperparameters IS 'Training hyperparameters (learning rate, batch size, local epochs, client fraction)';
COMMENT ON COLUMN federis_fl_experiments.privacy_config IS 'Differential privacy and secure aggregation configuration';
COMMENT ON COLUMN federis_fl_experiments.coordinator_tenant_id IS 'Tenant coordinating the experiment (if tenant-specific)';

-- ============================================================================
-- SECTION 2: Create training rounds table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_training_rounds (
    round_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL,
    round_number INTEGER NOT NULL CHECK (round_number > 0),
    status TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (
        status IN ('SCHEDULED', 'DISTRIBUTING', 'TRAINING', 'COLLECTING', 'AGGREGATING', 'COMPLETED', 'FAILED')
    ),
    participants_selected INTEGER NOT NULL DEFAULT 0 CHECK (participants_selected >= 0),
    participants_completed INTEGER NOT NULL DEFAULT 0 CHECK (participants_completed >= 0),
    participants_failed INTEGER NOT NULL DEFAULT 0 CHECK (participants_failed >= 0),
    global_model_version TEXT,
    global_model_weights_ref TEXT,
    aggregated_model_ref TEXT,
    metrics JSONB DEFAULT '{
        "avgLocalLoss": null,
        "avgLocalAccuracy": null,
        "aggregatedLoss": null,
        "aggregatedAccuracy": null,
        "communicationCostMB": 0,
        "privacyBudgetSpent": 0
    }'::jsonb,
    secure_aggregation JSONB DEFAULT '{
        "enabled": false,
        "protocol": null,
        "sharesCollected": 0,
        "sharesRequired": 0
    }'::jsonb,
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_rounds_experiment
        FOREIGN KEY (experiment_id)
        REFERENCES federis_fl_experiments(experiment_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_round_per_experiment
        UNIQUE (experiment_id, round_number)
);

COMMENT ON TABLE federis_fl_training_rounds IS 'Individual training rounds in federated learning experiments';
COMMENT ON COLUMN federis_fl_training_rounds.global_model_weights_ref IS 'Reference to global model weights (S3 path, model registry ID, etc.)';
COMMENT ON COLUMN federis_fl_training_rounds.aggregated_model_ref IS 'Reference to aggregated model after this round';
COMMENT ON COLUMN federis_fl_training_rounds.secure_aggregation IS 'Secure aggregation protocol details and status';

-- ============================================================================
-- SECTION 3: Create participants table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_participants (
    participant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL,
    tenant_id UUID NOT NULL,
    tenant_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
        status IN ('ACTIVE', 'IDLE', 'TRAINING', 'UPLOADING', 'DISCONNECTED', 'EXCLUDED')
    ),
    dataset_size INTEGER NOT NULL CHECK (dataset_size > 0),
    dataset_description TEXT,
    data_quality_score NUMERIC(3, 2) CHECK (
        data_quality_score IS NULL OR (data_quality_score >= 0.0 AND data_quality_score <= 1.0)
    ),
    rounds_participated INTEGER NOT NULL DEFAULT 0 CHECK (rounds_participated >= 0),
    rounds_completed INTEGER NOT NULL DEFAULT 0 CHECK (rounds_completed >= 0),
    rounds_failed INTEGER NOT NULL DEFAULT 0 CHECK (rounds_failed >= 0),
    avg_training_time_seconds INTEGER,
    privacy_budget_remaining NUMERIC(8, 4) CHECK (privacy_budget_remaining >= 0),
    compute_capability JSONB DEFAULT '{
        "gpuType": "unknown",
        "gpuMemoryGB": 0,
        "networkBandwidthMbps": 0
    }'::jsonb,
    last_heartbeat_at TIMESTAMP WITH TIME ZONE,
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    left_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_participants_experiment
        FOREIGN KEY (experiment_id)
        REFERENCES federis_fl_experiments(experiment_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_participant_per_experiment
        UNIQUE (experiment_id, tenant_id)
);

COMMENT ON TABLE federis_fl_participants IS 'Tenants participating in federated learning experiments';
COMMENT ON COLUMN federis_fl_participants.dataset_size IS 'Number of training samples contributed by this participant';
COMMENT ON COLUMN federis_fl_participants.data_quality_score IS 'Quality score of participant data (0.0-1.0)';
COMMENT ON COLUMN federis_fl_participants.privacy_budget_remaining IS 'Remaining epsilon budget for this participant';
COMMENT ON COLUMN federis_fl_participants.compute_capability IS 'Hardware specs for training performance estimation';

-- ============================================================================
-- SECTION 4: Create participant updates table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_participant_updates (
    update_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id UUID NOT NULL,
    participant_id UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'TRAINING', 'COMPLETED', 'FAILED', 'REJECTED')
    ),
    local_model_ref TEXT,
    update_weights_ref TEXT,
    update_size_mb NUMERIC(10, 2),
    local_metrics JSONB DEFAULT '{
        "loss": null,
        "accuracy": null,
        "samples": 0,
        "epochs": 0
    }'::jsonb,
    training_time_seconds INTEGER,
    communication_time_seconds INTEGER,
    privacy_budget_used NUMERIC(8, 4) DEFAULT 0,
    gradient_norm NUMERIC(10, 6),
    noise_scale NUMERIC(10, 6),
    verification_hash TEXT,
    error_message TEXT,
    started_at TIMESTAMP WITH TIME ZONE,
    submitted_at TIMESTAMP WITH TIME ZONE,
    verified_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_updates_round
        FOREIGN KEY (round_id)
        REFERENCES federis_fl_training_rounds(round_id)
        ON DELETE CASCADE,
    CONSTRAINT fk_updates_participant
        FOREIGN KEY (participant_id)
        REFERENCES federis_fl_participants(participant_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_update_per_round_participant
        UNIQUE (round_id, participant_id)
);

COMMENT ON TABLE federis_fl_participant_updates IS 'Model updates submitted by participants for each training round';
COMMENT ON COLUMN federis_fl_participant_updates.update_weights_ref IS 'Reference to model update/gradient file';
COMMENT ON COLUMN federis_fl_participant_updates.privacy_budget_used IS 'Epsilon consumed for this round';
COMMENT ON COLUMN federis_fl_participant_updates.gradient_norm IS 'L2 norm of gradients (for clipping verification)';
COMMENT ON COLUMN federis_fl_participant_updates.noise_scale IS 'Noise scale applied for differential privacy';
COMMENT ON COLUMN federis_fl_participant_updates.verification_hash IS 'Cryptographic hash for update integrity verification';

-- ============================================================================
-- SECTION 5: Create privacy budget tracking table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_privacy_budget (
    budget_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL,
    participant_id UUID,
    budget_type TEXT NOT NULL CHECK (
        budget_type IN ('GLOBAL', 'PARTICIPANT', 'ROUND')
    ),
    total_epsilon NUMERIC(8, 4) NOT NULL CHECK (total_epsilon > 0),
    spent_epsilon NUMERIC(8, 4) NOT NULL DEFAULT 0 CHECK (spent_epsilon >= 0),
    remaining_epsilon NUMERIC(8, 4) GENERATED ALWAYS AS (total_epsilon - spent_epsilon) STORED,
    delta NUMERIC(12, 10) NOT NULL,
    accounting_method TEXT NOT NULL DEFAULT 'RDP' CHECK (
        accounting_method IN ('RDP', 'GDP', 'MOMENTS', 'BASIC')
    ),
    privacy_loss_history JSONB DEFAULT '[]'::jsonb,
    exceeded_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_budget_experiment
        FOREIGN KEY (experiment_id)
        REFERENCES federis_fl_experiments(experiment_id)
        ON DELETE CASCADE,
    CONSTRAINT fk_budget_participant
        FOREIGN KEY (participant_id)
        REFERENCES federis_fl_participants(participant_id)
        ON DELETE CASCADE,
    CONSTRAINT check_epsilon_bounds CHECK (spent_epsilon <= total_epsilon)
);

COMMENT ON TABLE federis_fl_privacy_budget IS 'Differential privacy budget tracking and accounting';
COMMENT ON COLUMN federis_fl_privacy_budget.budget_type IS 'GLOBAL (experiment-wide), PARTICIPANT (per-tenant), ROUND (per-round)';
COMMENT ON COLUMN federis_fl_privacy_budget.accounting_method IS 'Privacy accounting method: RDP (Rényi), GDP (Gaussian), MOMENTS, BASIC';
COMMENT ON COLUMN federis_fl_privacy_budget.privacy_loss_history IS 'JSON array of privacy loss events with (round, epsilon, delta)';

-- ============================================================================
-- SECTION 6: Create aggregation logs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_fl_aggregation_logs (
    log_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id UUID NOT NULL,
    aggregation_method TEXT NOT NULL,
    updates_included INTEGER NOT NULL CHECK (updates_included > 0),
    updates_rejected INTEGER NOT NULL DEFAULT 0 CHECK (updates_rejected >= 0),
    rejection_reasons JSONB DEFAULT '{}'::jsonb,
    weights_applied JSONB,
    convergence_delta NUMERIC(10, 6),
    aggregation_time_seconds INTEGER,
    secure_aggregation_used BOOLEAN NOT NULL DEFAULT false,
    aggregated_model_ref TEXT,
    aggregation_metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_aggregation_round
        FOREIGN KEY (round_id)
        REFERENCES federis_fl_training_rounds(round_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_fl_aggregation_logs IS 'Logs of model aggregation operations per round';
COMMENT ON COLUMN federis_fl_aggregation_logs.weights_applied IS 'Weights applied to each participant update (for weighted averaging)';
COMMENT ON COLUMN federis_fl_aggregation_logs.convergence_delta IS 'Change in global model from previous round';
COMMENT ON COLUMN federis_fl_aggregation_logs.rejection_reasons IS 'Counts of updates rejected by reason (gradient_norm, timeout, verification_failed)';

-- ============================================================================
-- SECTION 7: Create indexes for performance
-- ============================================================================

-- Experiments indexes
CREATE INDEX idx_fl_experiments_status ON federis_fl_experiments(status);
CREATE INDEX idx_fl_experiments_coordinator ON federis_fl_experiments(coordinator_tenant_id);
CREATE INDEX idx_fl_experiments_created ON federis_fl_experiments(created_at DESC);

-- Training rounds indexes
CREATE INDEX idx_fl_rounds_experiment ON federis_fl_training_rounds(experiment_id, round_number);
CREATE INDEX idx_fl_rounds_status ON federis_fl_training_rounds(status);
CREATE INDEX idx_fl_rounds_started ON federis_fl_training_rounds(started_at DESC);

-- Participants indexes
CREATE INDEX idx_fl_participants_experiment ON federis_fl_participants(experiment_id);
CREATE INDEX idx_fl_participants_tenant ON federis_fl_participants(tenant_id);
CREATE INDEX idx_fl_participants_status ON federis_fl_participants(status);
CREATE INDEX idx_fl_participants_active ON federis_fl_participants(experiment_id, status)
    WHERE status IN ('ACTIVE', 'IDLE', 'TRAINING');

-- Participant updates indexes
CREATE INDEX idx_fl_updates_round ON federis_fl_participant_updates(round_id);
CREATE INDEX idx_fl_updates_participant ON federis_fl_participant_updates(participant_id);
CREATE INDEX idx_fl_updates_status ON federis_fl_participant_updates(status);
CREATE INDEX idx_fl_updates_submitted ON federis_fl_participant_updates(submitted_at DESC);

-- Privacy budget indexes
CREATE INDEX idx_fl_budget_experiment ON federis_fl_privacy_budget(experiment_id);
CREATE INDEX idx_fl_budget_participant ON federis_fl_privacy_budget(participant_id);
CREATE INDEX idx_fl_budget_type ON federis_fl_privacy_budget(budget_type);

-- Aggregation logs indexes
CREATE INDEX idx_fl_aggregation_round ON federis_fl_aggregation_logs(round_id);
CREATE INDEX idx_fl_aggregation_created ON federis_fl_aggregation_logs(created_at DESC);

-- ============================================================================
-- SECTION 8: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_fl_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_fl_experiments_updated_at ON federis_fl_experiments;
CREATE TRIGGER trigger_fl_experiments_updated_at
    BEFORE UPDATE ON federis_fl_experiments
    FOR EACH ROW
    EXECUTE FUNCTION update_fl_updated_at();

DROP TRIGGER IF EXISTS trigger_fl_rounds_updated_at ON federis_fl_training_rounds;
CREATE TRIGGER trigger_fl_rounds_updated_at
    BEFORE UPDATE ON federis_fl_training_rounds
    FOR EACH ROW
    EXECUTE FUNCTION update_fl_updated_at();

DROP TRIGGER IF EXISTS trigger_fl_participants_updated_at ON federis_fl_participants;
CREATE TRIGGER trigger_fl_participants_updated_at
    BEFORE UPDATE ON federis_fl_participants
    FOR EACH ROW
    EXECUTE FUNCTION update_fl_updated_at();

DROP TRIGGER IF EXISTS trigger_fl_updates_updated_at ON federis_fl_participant_updates;
CREATE TRIGGER trigger_fl_updates_updated_at
    BEFORE UPDATE ON federis_fl_participant_updates
    FOR EACH ROW
    EXECUTE FUNCTION update_fl_updated_at();

DROP TRIGGER IF EXISTS trigger_fl_budget_updated_at ON federis_fl_privacy_budget;
CREATE TRIGGER trigger_fl_budget_updated_at
    BEFORE UPDATE ON federis_fl_privacy_budget
    FOR EACH ROW
    EXECUTE FUNCTION update_fl_updated_at();

-- ============================================================================
-- SECTION 9: Create helper functions
-- ============================================================================

-- Function to check if participant can join round (privacy budget check)
CREATE OR REPLACE FUNCTION can_participant_join_round(
    p_participant_id UUID,
    p_required_epsilon NUMERIC
)
RETURNS BOOLEAN AS $$
DECLARE
    v_remaining_epsilon NUMERIC;
BEGIN
    SELECT remaining_epsilon INTO v_remaining_epsilon
    FROM federis_fl_privacy_budget
    WHERE participant_id = p_participant_id
      AND budget_type = 'PARTICIPANT'
    ORDER BY created_at DESC
    LIMIT 1;

    RETURN v_remaining_epsilon IS NOT NULL AND v_remaining_epsilon >= p_required_epsilon;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION can_participant_join_round IS 'Check if participant has sufficient privacy budget for next round';

-- ============================================================================
-- SECTION 10: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_fl_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fl_training_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fl_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fl_participant_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fl_privacy_budget ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fl_aggregation_logs ENABLE ROW LEVEL SECURITY;

-- Experiments policies (allow access to coordinator + participating tenants)
DROP POLICY IF EXISTS fl_experiments_access ON federis_fl_experiments;
CREATE POLICY fl_experiments_access ON federis_fl_experiments
    FOR ALL
    USING (
        coordinator_tenant_id IS NULL OR
        coordinator_tenant_id::text = current_setting('app.current_tenant_id', true)::text OR
        experiment_id IN (
            SELECT experiment_id FROM federis_fl_participants
            WHERE tenant_id::text = current_setting('app.current_tenant_id', true)::text
        )
    );

-- Training rounds policies (inherit from experiment access)
DROP POLICY IF EXISTS fl_rounds_access ON federis_fl_training_rounds;
CREATE POLICY fl_rounds_access ON federis_fl_training_rounds
    FOR ALL
    USING (
        experiment_id IN (
            SELECT experiment_id FROM federis_fl_experiments
            -- Inherits experiment access policy
        )
    );

-- Participants policies
DROP POLICY IF EXISTS fl_participants_access ON federis_fl_participants;
CREATE POLICY fl_participants_access ON federis_fl_participants
    FOR ALL
    USING (
        tenant_id::text = current_setting('app.current_tenant_id', true)::text OR
        experiment_id IN (
            SELECT experiment_id FROM federis_fl_experiments
            WHERE coordinator_tenant_id::text = current_setting('app.current_tenant_id', true)::text
        )
    );

-- Participant updates policies (can see own updates + coordinator can see all)
DROP POLICY IF EXISTS fl_updates_access ON federis_fl_participant_updates;
CREATE POLICY fl_updates_access ON federis_fl_participant_updates
    FOR ALL
    USING (
        participant_id IN (
            SELECT participant_id FROM federis_fl_participants
            WHERE tenant_id::text = current_setting('app.current_tenant_id', true)::text
        ) OR
        round_id IN (
            SELECT r.round_id FROM federis_fl_training_rounds r
            JOIN federis_fl_experiments e ON r.experiment_id = e.experiment_id
            WHERE e.coordinator_tenant_id::text = current_setting('app.current_tenant_id', true)::text
        )
    );

-- Privacy budget policies
DROP POLICY IF EXISTS fl_budget_access ON federis_fl_privacy_budget;
CREATE POLICY fl_budget_access ON federis_fl_privacy_budget
    FOR ALL
    USING (
        participant_id IS NULL OR
        participant_id IN (
            SELECT participant_id FROM federis_fl_participants
            WHERE tenant_id::text = current_setting('app.current_tenant_id', true)::text
        )
    );

-- Aggregation logs policies
DROP POLICY IF EXISTS fl_aggregation_access ON federis_fl_aggregation_logs;
CREATE POLICY fl_aggregation_access ON federis_fl_aggregation_logs
    FOR ALL
    USING (
        round_id IN (
            SELECT r.round_id FROM federis_fl_training_rounds r
            JOIN federis_fl_experiments e ON r.experiment_id = e.experiment_id
            -- Inherits experiment access
        )
    );

-- ============================================================================
-- Migration complete
-- ============================================================================
