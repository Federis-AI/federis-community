-- Migration: 0144_mrmf_notification_subjects_auto_resolve.sql
-- Description: Governance notifications name what they are about and close
--   themselves when that item is done.
--   * Each delivery receipt records the item its event is about (aggregate
--     type and id, and the model when there is one), so the inbox can show
--     the item's reference and model and link to its screen.
--   * federis_governance_notification_subject() reads the item's reference
--     and status from its own table; one definition for the API and the
--     outbox worker.
--   * federis_settle_governance_notifications() is run by the outbox worker
--     after each delivery. When the item is done (handoff resolved, review
--     case decided, framework version published, draft discarded, ...) every
--     open notification about it is acknowledged by 'system' with the reason;
--     otherwise notifications from earlier changes to the same item are
--     closed as superseded. Every closure is written to the governance audit
--     trail with actor 'system'.
--   * Existing receipts are backfilled and settled in event order.
--   Also: a governance artifact awaiting sign-off can be rejected; the
--   rejection's author, time and reason are kept on the artifact.
--   Re-runnable.
-- Created: 2026-10-21

ALTER TABLE federis_governance_notifications
  ADD COLUMN IF NOT EXISTS aggregate_type    TEXT,
  ADD COLUMN IF NOT EXISTS aggregate_id      UUID,
  ADD COLUMN IF NOT EXISTS model_id          UUID,
  ADD COLUMN IF NOT EXISTS event_occurred_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS close_reason      TEXT;

CREATE INDEX IF NOT EXISTS idx_governance_notifications_open_aggregate
  ON federis_governance_notifications (tenant_id, aggregate_type, aggregate_id)
  WHERE acknowledged_at IS NULL;

UPDATE federis_governance_notifications n
   SET aggregate_type = o.aggregate_type,
       aggregate_id = o.aggregate_id,
       model_id = CASE
         WHEN o.payload->>'modelId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN (o.payload->>'modelId')::uuid
         WHEN o.aggregate_type = 'Inventory' THEN o.aggregate_id
       END,
       event_occurred_at = o.occurred_at
  FROM federis_governance_outbox o
 WHERE o.id = n.event_id
   AND n.aggregate_type IS NULL;

-- The item a notification is about: its kind, reference and status, and
-- whether it is done. One row; item_exists is false when no row of the
-- item's table has the id. A missing item counts as done only where the
-- item's table is the one place it lives and removal ends it (a discarded
-- framework draft, a handoff).
CREATE OR REPLACE FUNCTION federis_governance_notification_subject(p_aggregate_type TEXT, p_aggregate_id UUID)
RETURNS TABLE (kind TEXT, noun TEXT, ref TEXT, status TEXT, done BOOLEAN, item_exists BOOLEAN)
LANGUAGE sql STABLE AS $$
  SELECT s.kind, s.noun, s.ref, s.status, s.done, s.item_exists FROM (
    SELECT 1 AS rank, 'FRAMEWORK' AS kind, 'framework version' AS noun,
           f.name || ' v' || f.version_number AS ref, f.publication_status AS status,
           f.publication_status IN ('PUBLISHED', 'SUPERSEDED') AS done, true AS item_exists
      FROM federis_mrmf_framework_versions f
     WHERE p_aggregate_type IN ('FrameworkApproval', 'Framework') AND f.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'HANDOFF', 'handoff', e.escalation_ref, e.escalation_status,
           e.escalation_status IN ('RESOLVED', 'CLOSED'), true
      FROM federis_human_escalations e
     WHERE p_aggregate_type IN ('HumanHandoff', 'HumanOversight') AND e.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'REVIEW_CASE', 'review case', c.case_ref, c.review_status,
           c.review_status IN ('DECIDED', 'CLOSED', 'CANCELLED'), true
      FROM federis_review_cases c
     WHERE p_aggregate_type IN ('HumanOversight', 'ResponseReview', 'TierReview') AND c.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'VALIDATION_CASE', 'validation case', v.case_ref, v.status,
           v.status IN ('ACCEPTED', 'CONDITIONAL_ACCEPTANCE', 'REJECTED', 'WITHDRAWN'), true
      FROM federis_validation_cases v
     WHERE p_aggregate_type IN ('Validation', 'LedgerEvidence') AND v.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'APPROVAL_REQUEST', 'approval request', a.request_ref, a.current_state,
           a.current_state IN ('APPROVED', 'CONDITIONALLY_APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'), true
      FROM federis_approval_requests a
     WHERE p_aggregate_type IN ('Approval', 'LedgerEvidence') AND a.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'INSTITUTION_EVIDENCE', 'institution evidence', i.title, i.review_status,
           i.review_status IN ('ACCEPTED', 'REJECTED'), true
      FROM federis_institution_evidence i
     WHERE p_aggregate_type = 'InstitutionEvidence' AND i.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'MODEL', 'model', m.logical_id, m.lifecycle_state, false, true
      FROM federis_mrmf_models m
     WHERE p_aggregate_type = 'Inventory' AND m.id = p_aggregate_id
    UNION ALL
    SELECT 2, CASE p_aggregate_type WHEN 'HumanHandoff' THEN 'HANDOFF' ELSE 'FRAMEWORK' END,
           CASE p_aggregate_type WHEN 'HumanHandoff' THEN 'handoff' ELSE 'framework version' END,
           NULL, NULL, true, false
     WHERE p_aggregate_type IN ('FrameworkApproval', 'HumanHandoff')
    UNION ALL
    SELECT 3, NULL, NULL, NULL, NULL, false, false
  ) s
  ORDER BY s.rank
  LIMIT 1
$$;

-- Closes what an event makes moot, returning how many receipts it closed.
-- Run after the event's receipts are recorded; runs under the caller's
-- tenant (RLS) and writes nothing to the outbox, so it cannot loop.
CREATE OR REPLACE FUNCTION federis_settle_governance_notifications(p_event_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  v_event   RECORD;
  v_subject RECORD;
  v_reason  TEXT;
  v_ids     UUID[];
BEGIN
  SELECT tenant_id, aggregate_type, aggregate_id, event_occurred_at INTO v_event
    FROM federis_governance_notifications
   WHERE event_id = p_event_id AND aggregate_type IS NOT NULL
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  SELECT * INTO v_subject
    FROM federis_governance_notification_subject(v_event.aggregate_type, v_event.aggregate_id);

  IF v_subject.done THEN
    v_reason := CASE
      WHEN v_subject.item_exists THEN 'Resolved: the ' || v_subject.noun || ' is now ' || v_subject.status
      ELSE 'Resolved: the ' || v_subject.noun || ' no longer exists'
    END;
    WITH closed AS (
      UPDATE federis_governance_notifications
         SET acknowledged_at = now(), acknowledged_by = 'system', close_reason = v_reason, updated_at = now()
       WHERE tenant_id = v_event.tenant_id
         AND aggregate_type = v_event.aggregate_type
         AND aggregate_id = v_event.aggregate_id
         AND acknowledged_at IS NULL
         AND status = 'DELIVERED'
      RETURNING id
    )
    SELECT array_agg(id) INTO v_ids FROM closed;
  ELSE
    v_reason := 'Superseded: the item changed after this notification';
    WITH closed AS (
      UPDATE federis_governance_notifications
         SET acknowledged_at = now(), acknowledged_by = 'system', close_reason = v_reason, updated_at = now()
       WHERE tenant_id = v_event.tenant_id
         AND aggregate_type = v_event.aggregate_type
         AND aggregate_id = v_event.aggregate_id
         AND event_id <> p_event_id
         AND event_occurred_at < v_event.event_occurred_at
         AND acknowledged_at IS NULL
         AND status = 'DELIVERED'
      RETURNING id
    )
    SELECT array_agg(id) INTO v_ids FROM closed;
  END IF;

  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;

  INSERT INTO federis_governance_audit_events
    (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, actor_id, event_payload)
  VALUES (
    v_event.tenant_id, 'GOVERNANCE_NOTIFICATIONS_RESOLVED', 'GovernanceNotification', p_event_id, 1, 'system',
    jsonb_build_object(
      'reason', v_reason,
      'receiptIds', to_jsonb(v_ids),
      'subjectAggregateType', v_event.aggregate_type,
      'subjectAggregateId', v_event.aggregate_id
    )
  );
  RETURN array_length(v_ids, 1);
END;
$$;

-- Settle the receipts already delivered, oldest event first.
DO $$
DECLARE
  v_event RECORD;
BEGIN
  FOR v_event IN
    SELECT e.event_id, e.tenant_id
      FROM (SELECT DISTINCT event_id, tenant_id, event_occurred_at
              FROM federis_governance_notifications
             WHERE aggregate_type IS NOT NULL AND acknowledged_at IS NULL) e
     ORDER BY e.event_occurred_at, e.event_id
  LOOP
    PERFORM set_config('app.current_tenant_id', v_event.tenant_id, true);
    PERFORM federis_settle_governance_notifications(v_event.event_id);
  END LOOP;
END $$;

ALTER TABLE federis_governance_artifacts
  ADD COLUMN IF NOT EXISTS rejected_by      TEXT,
  ADD COLUMN IF NOT EXISTS rejected_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
