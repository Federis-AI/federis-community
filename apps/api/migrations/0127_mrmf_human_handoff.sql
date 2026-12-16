-- Migration: 0127_mrmf_human_handoff.sql
-- Description: Human handoff and answer review holds (RBI MRMF §§59(iii),
--   60-61, finding F12).
--   - A customer's request for human assistance in chat is queued as an
--     escalation of type CUSTOMER_HANDOFF with the time it must be picked up
--     by (the tenant profile's humanHandoff.slaMinutes). One handoff per
--     assistant message (escalation_ref HANDOFF-<message id>), so a repeated
--     request returns the same case.
--   - An answer held for a reviewer (a human-in-the-loop use case) is a
--     review case of type RESPONSE_RELEASE on its use case's
--     RESPONSE_REVIEW queue; the requester receives it once approved.
-- Created: 2026-10-19
-- Dependencies: Migration 0093 (federis_human_escalations)

BEGIN;

ALTER TABLE federis_human_escalations DROP CONSTRAINT IF EXISTS escalation_type_valid;
ALTER TABLE federis_human_escalations ADD CONSTRAINT escalation_type_valid CHECK (
  escalation_type IN ('ADMISSION', 'INCIDENT', 'EXCEPTION', 'CHANGE_APPROVAL',
                      'COMPLAINT', 'TECHNICAL', 'MONITORING_BREACH', 'MANAGEMENT',
                      'CUSTOMER_HANDOFF')
);

-- When the handoff must be picked up; NULL for escalations without an SLA.
ALTER TABLE federis_human_escalations ADD COLUMN IF NOT EXISTS sla_due_at TIMESTAMPTZ;

-- The handler's queue: open handoffs, most urgent first.
CREATE INDEX IF NOT EXISTS idx_human_escalations_open_queue
  ON federis_human_escalations (tenant_id, escalation_type, sla_due_at)
  WHERE escalation_status IN ('PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS');

ALTER TABLE federis_review_cases DROP CONSTRAINT IF EXISTS review_case_type_valid;
ALTER TABLE federis_review_cases ADD CONSTRAINT review_case_type_valid CHECK (
  case_type IN ('ADMISSION_DECISION', 'TIER_CONFIRMATION', 'EXCEPTION_APPROVAL',
                'INCIDENT_RESPONSE', 'CHANGE_APPROVAL', 'VALIDATION_OUTCOME',
                'MONITORING_BREACH', 'CONSUMER_IMPACT', 'RESPONSE_RELEASE')
);

ALTER TABLE federis_human_review_queues DROP CONSTRAINT IF EXISTS review_queue_type_valid;
ALTER TABLE federis_human_review_queues ADD CONSTRAINT review_queue_type_valid CHECK (
  queue_type IN ('ADMISSION_REVIEW', 'TIER_CONFIRMATION', 'EXCEPTION_REVIEW',
                 'INCIDENT_REVIEW', 'CHANGE_APPROVAL', 'VALIDATION_REVIEW',
                 'ESCALATION_REVIEW', 'CONSUMER_IMPACT', 'RESPONSE_REVIEW')
);

COMMIT;
