-- Migration: 0126_mrmf_outbox_delivery.sql
-- Description: Governance outbox delivery (RBI MRMF finding F11).
--   federis_governance_outbox (0079) is FORCE RLS and the app role
--   (federis_app) is NOBYPASSRLS, so a worker running as the app role can
--   only ever see one tenant's rows. Delivery is a cross-tenant system job,
--   so claiming and completing events go through two SECURITY DEFINER
--   functions owned by the migration role; the app role gets EXECUTE on
--   those functions only, and its ordinary reads of the outbox stay
--   tenant-scoped. Each delivery is recorded as a tenant-scoped receipt in
--   federis_governance_notifications, which recipients acknowledge.
-- Created: 2026-10-19
-- Dependencies: Migration 0079

BEGIN;

-- ── Outbox delivery state ───────────────────────────────────────────────────

ALTER TABLE federis_governance_outbox
  ADD COLUMN IF NOT EXISTS dead_lettered_at TIMESTAMPTZ;
-- Set on events recorded before delivery existed: they were delivered as
-- part of this per-tenant summary event instead of one by one.
ALTER TABLE federis_governance_outbox
  ADD COLUMN IF NOT EXISTS backlog_summary_event_id UUID;
-- The lease of the worker that claimed the event: only that claim may record
-- its outcome, so a worker whose lease expired (and was re-claimed) cannot
-- count a second attempt or mark it delivered under the new claim.
ALTER TABLE federis_governance_outbox
  ADD COLUMN IF NOT EXISTS lease_token UUID;

CREATE INDEX IF NOT EXISTS idx_outbox_claimable
  ON federis_governance_outbox (next_attempt_at, occurred_at)
  WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;

-- Target of the receipts' composite foreign key, so a receipt can only ever
-- reference an event of its own tenant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_id_tenant
  ON federis_governance_outbox (id, tenant_id);

-- The definer must be able to see every tenant's rows. If the functions end
-- up owned by a role subject to RLS, FORCE RLS would make them return zero
-- rows silently — exactly the F11 failure — so they raise instead.
CREATE OR REPLACE FUNCTION federis_outbox_assert_definer_bypasses_rls()
RETURNS VOID
LANGUAGE plpgsql
-- Invoker rights on purpose: current_user is then the owner of the calling
-- SECURITY DEFINER function, which is the role whose RLS exemption matters.
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'MRMF_OUTBOX: function owner % is subject to row-level security and cannot deliver events across tenants', current_user;
  END IF;
END;
$$;

-- Atomically leases up to batch_size due events across tenants. The lease
-- (next_attempt_at = now() + lease) keeps a crashed or stopped worker's
-- claim from being lost: the event becomes claimable again once it expires.
CREATE OR REPLACE FUNCTION federis_claim_governance_outbox(
  batch_size INTEGER,
  lease_seconds INTEGER
)
RETURNS SETOF federis_governance_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM federis_outbox_assert_definer_bypasses_rls();
  IF batch_size IS NULL OR batch_size < 1 OR batch_size > 500 THEN
    RAISE EXCEPTION 'MRMF_OUTBOX: batch_size must be between 1 and 500 (got %)', batch_size;
  END IF;
  IF lease_seconds IS NULL OR lease_seconds < 1 OR lease_seconds > 86400 THEN
    RAISE EXCEPTION 'MRMF_OUTBOX: lease_seconds must be between 1 and 86400 (got %)', lease_seconds;
  END IF;

  RETURN QUERY
  UPDATE federis_governance_outbox AS o
     SET next_attempt_at = now() + make_interval(secs => lease_seconds),
         lease_token = gen_random_uuid()
   WHERE o.id IN (
     SELECT c.id
       FROM federis_governance_outbox AS c
      WHERE c.delivered_at IS NULL
        AND c.dead_lettered_at IS NULL
        AND (c.next_attempt_at IS NULL OR c.next_attempt_at <= now())
      ORDER BY c.occurred_at, c.id
      LIMIT batch_size
      FOR UPDATE SKIP LOCKED
   )
  RETURNING o.*;
END;
$$;

-- Records the outcome of one delivery attempt. p_error NULL = delivered.
-- On failure: attempts + 1, backoff p_backoff_base_seconds * 2^(attempts
-- before this one) capped at p_backoff_max_seconds, dead-letter on the
-- p_max_attempts-th failed attempt (the worker passes its configured retry
-- policy). Returns the updated row, or nothing if the event was already
-- delivered/dead-lettered or p_lease_token is no longer its lease.
DROP FUNCTION IF EXISTS federis_complete_governance_outbox(UUID, TEXT);
DROP FUNCTION IF EXISTS federis_complete_governance_outbox(UUID, TEXT, INTEGER, INTEGER, INTEGER);
CREATE OR REPLACE FUNCTION federis_complete_governance_outbox(
  p_event_id UUID,
  p_lease_token UUID,
  p_error TEXT,
  p_backoff_base_seconds INTEGER,
  p_backoff_max_seconds INTEGER,
  p_max_attempts INTEGER
)
RETURNS SETOF federis_governance_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM federis_outbox_assert_definer_bypasses_rls();
  IF p_backoff_base_seconds IS NULL OR p_backoff_base_seconds <= 0
     OR p_backoff_max_seconds IS NULL OR p_backoff_max_seconds < p_backoff_base_seconds
     OR p_max_attempts IS NULL OR p_max_attempts <= 0 THEN
    RAISE EXCEPTION 'invalid outbox retry policy (base %, max %, attempts %)',
      p_backoff_base_seconds, p_backoff_max_seconds, p_max_attempts;
  END IF;

  IF p_error IS NULL THEN
    RETURN QUERY
    UPDATE federis_governance_outbox AS o
       SET delivered_at = now(),
           next_attempt_at = NULL,
           lease_token = NULL
     WHERE o.id = p_event_id
       AND o.lease_token = p_lease_token
       AND o.delivered_at IS NULL
       AND o.dead_lettered_at IS NULL
    RETURNING o.*;
  ELSE
    RETURN QUERY
    UPDATE federis_governance_outbox AS o
       SET delivery_attempts = o.delivery_attempts + 1,
           last_error = left(p_error, 2000),
           dead_lettered_at = CASE WHEN o.delivery_attempts + 1 >= p_max_attempts THEN now() END,
           next_attempt_at = CASE
             WHEN o.delivery_attempts + 1 >= p_max_attempts THEN NULL
             ELSE now() + make_interval(secs => LEAST(
               p_backoff_base_seconds * power(2, o.delivery_attempts),
               p_backoff_max_seconds
             ))
           END,
           lease_token = NULL
     WHERE o.id = p_event_id
       AND o.lease_token = p_lease_token
       AND o.delivered_at IS NULL
       AND o.dead_lettered_at IS NULL
    RETURNING o.*;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION federis_outbox_assert_definer_bypasses_rls() FROM PUBLIC;
REVOKE ALL ON FUNCTION federis_claim_governance_outbox(INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION federis_complete_governance_outbox(UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC;

-- ── Backlog from before delivery existed ────────────────────────────────────
-- Every event since 0079 sits undelivered with a routing-free payload.
-- Delivering them one by one on first deploy would flood recipients (one
-- receipt and one webhook call each). Instead, per tenant, one summary event
-- is written to the outbox — delivered by the worker like any other — and
-- the backlog rows are marked delivered with a pointer to it. Nothing is
-- dropped: the rows stay, and the audit ledger remains the record.

-- When delivery was enabled. Written once, so re-running this migration
-- never sweeps events recorded after it into a summary.
CREATE TABLE IF NOT EXISTS federis_governance_outbox_delivery_cutover (
  singleton   BOOLEAN     PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  enabled_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO federis_governance_outbox_delivery_cutover (singleton) VALUES (TRUE)
  ON CONFLICT (singleton) DO NOTHING;

CREATE OR REPLACE FUNCTION federis_summarize_governance_outbox_backlog(p_cutover TIMESTAMPTZ)
RETURNS TABLE (tenant_id TEXT, summary_event_id UUID, event_count BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_summary_id UUID;
BEGIN
  PERFORM federis_outbox_assert_definer_bypasses_rls();
  FOR r IN
    SELECT o.tenant_id AS tid, COUNT(*) AS n,
           MIN(o.occurred_at) AS first_at, MAX(o.occurred_at) AS last_at
      FROM federis_governance_outbox AS o
     WHERE o.delivered_at IS NULL
       AND o.dead_lettered_at IS NULL
       AND o.created_at < p_cutover
     GROUP BY o.tenant_id
  LOOP
    v_summary_id := gen_random_uuid();
    INSERT INTO federis_governance_outbox (
      id, tenant_id, event_type, schema_version, aggregate_type, aggregate_id,
      aggregate_version, payload, actor_id
    ) VALUES (
      v_summary_id, r.tid, 'GOVERNANCE_BACKLOG_SUMMARY', '1.0', 'GovernanceOutbox', v_summary_id, 1,
      jsonb_build_object(
        'state', '{}'::jsonb,
        'summary', jsonb_build_object(
          'eventCount', r.n,
          'firstOccurredAt', r.first_at,
          'lastOccurredAt', r.last_at,
          'note', format(
            '%s governance events were recorded before notification delivery was enabled; see the audit ledger',
            r.n
          )
        )
      ),
      'system'
    );
    UPDATE federis_governance_outbox AS o
       SET delivered_at = now(),
           next_attempt_at = NULL,
           backlog_summary_event_id = v_summary_id
     WHERE o.tenant_id = r.tid
       AND o.delivered_at IS NULL
       AND o.dead_lettered_at IS NULL
       AND o.created_at < p_cutover
       AND o.id <> v_summary_id;
    tenant_id := r.tid;
    summary_event_id := v_summary_id;
    event_count := r.n;
    RETURN NEXT;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION federis_summarize_governance_outbox_backlog(TIMESTAMPTZ) FROM PUBLIC;

SELECT * FROM federis_summarize_governance_outbox_backlog(
  (SELECT enabled_at FROM federis_governance_outbox_delivery_cutover)
);

-- ── Delivery receipts ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_governance_notifications (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            TEXT        NOT NULL,
  event_id             UUID        NOT NULL,
  event_type           TEXT        NOT NULL,
  channel              TEXT        NOT NULL,
  -- "role:<ROLE>" or "user:<user id>"
  recipient            TEXT        NOT NULL,
  status               TEXT        NOT NULL,
  provider_message_id  TEXT,
  delivered_at         TIMESTAMPTZ,
  acknowledged_at      TIMESTAMPTZ,
  acknowledged_by      TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT governance_notifications_event_fk
    FOREIGN KEY (event_id, tenant_id)
    REFERENCES federis_governance_outbox (id, tenant_id),
  CONSTRAINT governance_notifications_unique_receipt
    UNIQUE (event_id, channel, recipient),
  CONSTRAINT governance_notifications_status_check
    CHECK (status IN ('DELIVERED', 'DEAD_LETTERED')),
  CONSTRAINT governance_notifications_recipient_check
    CHECK (recipient ~ '^(role|user):.+$'),
  CONSTRAINT governance_notifications_ack_pair
    CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL)),
  CONSTRAINT governance_notifications_ack_requires_delivery
    CHECK (acknowledged_at IS NULL OR status = 'DELIVERED')
);

CREATE INDEX IF NOT EXISTS idx_governance_notifications_tenant_open
  ON federis_governance_notifications (tenant_id, created_at DESC)
  WHERE acknowledged_at IS NULL;

ALTER TABLE federis_governance_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governance_notifications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS governance_notifications_rls_tenant ON federis_governance_notifications;
CREATE POLICY governance_notifications_rls_tenant
  ON federis_governance_notifications
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

-- An acknowledgement is a recorded fact: once set it cannot be changed or
-- withdrawn by any write path.
CREATE OR REPLACE FUNCTION federis_governance_notifications_ack_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.acknowledged_at IS NOT NULL AND (
       NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at
    OR NEW.acknowledged_by IS DISTINCT FROM OLD.acknowledged_by
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'MRMF_INVARIANT: notification ' || OLD.id || ' is already acknowledged';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS governance_notifications_ack_immutable ON federis_governance_notifications;
CREATE TRIGGER governance_notifications_ack_immutable
  BEFORE UPDATE ON federis_governance_notifications
  FOR EACH ROW EXECUTE FUNCTION federis_governance_notifications_ack_immutable();

COMMENT ON TABLE federis_governance_notifications IS
  'Delivery receipt per governance outbox event, channel and recipient, '
  'with the recipient''s acknowledgement.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'federis_app') THEN
    GRANT EXECUTE ON FUNCTION federis_claim_governance_outbox(INTEGER, INTEGER) TO federis_app;
    GRANT EXECUTE ON FUNCTION federis_complete_governance_outbox(UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER) TO federis_app;
    GRANT SELECT, INSERT, UPDATE ON federis_governance_notifications TO federis_app;
    -- Default privileges (0071) would grant it; the app has no use for it.
    REVOKE ALL ON federis_governance_outbox_delivery_cutover FROM federis_app;
  END IF;
END
$$;

COMMIT;
