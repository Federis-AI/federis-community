-- Migration 0003: Status Model
-- Add status tracking columns to control plane records and data connectors

-- Add status columns to control plane records
alter table federis_control_plane_records
  add column if not exists component_status text default 'DEMO',
  add column if not exists status_checks jsonb default '[]'::jsonb,
  add column if not exists last_checked_at timestamptz,
  add column if not exists last_verified_at timestamptz,
  add column if not exists status_reason text,
  add column if not exists configured_at timestamptz;

-- Add check constraint for valid status values
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'federis_control_plane_records_status_check'
  ) then
    alter table federis_control_plane_records
      add constraint federis_control_plane_records_status_check
      check (component_status in ('DEMO', 'CONFIGURED', 'CONNECTED', 'VERIFIED', 'DEGRADED', 'UNAVAILABLE'));
  end if;
end $$;

-- Add status columns to data connectors
alter table federis_data_connectors
  add column if not exists health_status text default 'DEMO',
  add column if not exists health_checks jsonb default '[]'::jsonb,
  add column if not exists last_health_check_at timestamptz,
  add column if not exists health_reason text;

-- Add check constraint for data connector health status
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'federis_data_connectors_health_status_check'
  ) then
    alter table federis_data_connectors
      add constraint federis_data_connectors_health_status_check
      check (health_status in ('DEMO', 'CONFIGURED', 'CONNECTED', 'VERIFIED', 'DEGRADED', 'UNAVAILABLE'));
  end if;
end $$;

-- Create status transition audit table
create table if not exists federis_status_transitions (
  id bigserial primary key,
  component_id text not null,
  component_type text not null,
  from_status text not null,
  to_status text not null,
  reason text not null,
  triggered_by text not null, -- MANUAL_PROBE, PERIODIC_CHECK, STARTUP_VALIDATION, CONFIGURATION_CHANGE
  metadata jsonb default '{}'::jsonb,
  created_at timestamptz not null default now(),

  constraint federis_status_transitions_from_status_check
    check (from_status in ('DEMO', 'CONFIGURED', 'CONNECTED', 'VERIFIED', 'DEGRADED', 'UNAVAILABLE')),
  constraint federis_status_transitions_to_status_check
    check (to_status in ('DEMO', 'CONFIGURED', 'CONNECTED', 'VERIFIED', 'DEGRADED', 'UNAVAILABLE')),
  constraint federis_status_transitions_triggered_by_check
    check (triggered_by in ('MANUAL_PROBE', 'PERIODIC_CHECK', 'STARTUP_VALIDATION', 'CONFIGURATION_CHANGE'))
);

-- Create index on component_id for fast lookup
create index if not exists federis_status_transitions_component_id_idx
  on federis_status_transitions(component_id);

-- Create index on created_at for time-based queries
create index if not exists federis_status_transitions_created_at_idx
  on federis_status_transitions(created_at desc);

-- Create component status view for easy querying
create or replace view federis_component_statuses as
select
  'control_plane_record' as source_table,
  record_key as component_id,
  'CONTROL_PLANE_STORE' as component_type,
  component_status as status,
  status_checks as checks,
  last_checked_at,
  last_verified_at,
  status_reason,
  configured_at
from federis_control_plane_records
where component_status is not null

union all

select
  'data_connector' as source_table,
  id as component_id,
  'DATA_CONNECTOR' as component_type,
  health_status as status,
  health_checks as checks,
  last_health_check_at as last_checked_at,
  null as last_verified_at,
  health_reason as status_reason,
  registered_at as configured_at
from federis_data_connectors
where health_status is not null;

-- Create function to record status transition
create or replace function record_status_transition(
  p_component_id text,
  p_component_type text,
  p_from_status text,
  p_to_status text,
  p_reason text,
  p_triggered_by text,
  p_metadata jsonb default '{}'::jsonb
) returns void as $$
begin
  insert into federis_status_transitions (
    component_id,
    component_type,
    from_status,
    to_status,
    reason,
    triggered_by,
    metadata
  ) values (
    p_component_id,
    p_component_type,
    p_from_status,
    p_to_status,
    p_reason,
    p_triggered_by,
    p_metadata
  );
end;
$$ language plpgsql;

-- Comments for documentation
comment on table federis_status_transitions is 'Audit log for component status transitions';
comment on column federis_control_plane_records.component_status is 'Current operational status: DEMO, CONFIGURED, CONNECTED, VERIFIED, DEGRADED, UNAVAILABLE';
comment on column federis_control_plane_records.status_checks is 'Array of health check results';
comment on column federis_control_plane_records.last_checked_at is 'Timestamp of last health check';
comment on column federis_control_plane_records.last_verified_at is 'Timestamp of last successful full verification';
comment on column federis_data_connectors.health_status is 'Current health status of data connector';
comment on view federis_component_statuses is 'Unified view of component statuses across tables';
