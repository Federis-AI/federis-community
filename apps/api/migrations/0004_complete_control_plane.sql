-- Migration 0004: Complete Control Plane State
-- Migrate remaining file-backed state to Postgres for production deployments

-- Operations catalog table
create table if not exists federis_operations_catalog (
  id bigserial primary key,
  operation_id text unique not null,
  operation_type text not null,
  category text not null, -- readiness_remediation, devops_check, model_release, etc
  details jsonb not null default '{}'::jsonb,
  status text,
  priority text,
  owner text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by text not null,
  updated_by text not null,

  constraint federis_operations_catalog_type_check
    check (operation_type in (
      'readiness_remediation',
      'devops_check',
      'model_release',
      'platform_user',
      'platform_role',
      'platform_api_key',
      'developer_api_key',
      'llm_provider',
      'developer_model_instance',
      'developer_application_upload',
      'guardrail',
      'policy_update',
      'operation_event'
    ))
);

-- Index for fast filtering by type and status
create index if not exists federis_operations_catalog_type_status_idx
  on federis_operations_catalog(operation_type, status);

-- Index for temporal queries
create index if not exists federis_operations_catalog_created_at_idx
  on federis_operations_catalog(created_at desc);

-- Backup targets table
create table if not exists federis_backup_targets (
  id bigserial primary key,
  target_id text unique not null,
  target_name text not null,
  target_type text not null, -- postgres, keycloak, audit_vault, retrieval_index, model_cache
  config jsonb not null default '{}'::jsonb,
  schedule_cron text,
  retention_days integer default 30,
  last_backup_at timestamptz,
  last_backup_status text, -- SUCCESS, FAILED, IN_PROGRESS
  last_backup_size_bytes bigint,
  last_backup_duration_seconds integer,
  next_scheduled_at timestamptz,
  enabled boolean default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint federis_backup_targets_type_check
    check (target_type in ('postgres', 'keycloak', 'audit_vault', 'retrieval_index', 'model_cache', 'config_bundle')),
  constraint federis_backup_targets_status_check
    check (last_backup_status is null or last_backup_status in ('SUCCESS', 'FAILED', 'IN_PROGRESS', 'PARTIAL'))
);

-- Index for enabled targets
create index if not exists federis_backup_targets_enabled_idx
  on federis_backup_targets(enabled, next_scheduled_at)
  where enabled = true;

-- DR drills table
create table if not exists federis_dr_drills (
  id bigserial primary key,
  drill_id text unique not null,
  drill_name text not null,
  drill_type text not null, -- failover, restore, split_brain, network_partition, node_failure
  target_component text not null,
  scheduled_at timestamptz not null,
  started_at timestamptz,
  completed_at timestamptz,
  duration_seconds integer,
  status text not null default 'SCHEDULED', -- SCHEDULED, IN_PROGRESS, PASSED, FAILED, CANCELLED
  test_results jsonb default '{}'::jsonb,
  rpo_measured_seconds integer,
  rto_measured_seconds integer,
  operator text not null,
  notes text,
  created_at timestamptz not null default now(),

  constraint federis_dr_drills_type_check
    check (drill_type in ('failover', 'restore', 'split_brain', 'network_partition', 'node_failure', 'data_corruption', 'full_disaster')),
  constraint federis_dr_drills_status_check
    check (status in ('SCHEDULED', 'IN_PROGRESS', 'PASSED', 'FAILED', 'CANCELLED'))
);

-- Index for upcoming drills
create index if not exists federis_dr_drills_scheduled_idx
  on federis_dr_drills(scheduled_at desc);

-- Index for drill status
create index if not exists federis_dr_drills_status_idx
  on federis_dr_drills(status, scheduled_at desc);

-- SLO status table
create table if not exists federis_slo_status (
  id bigserial primary key,
  slo_id text unique not null,
  slo_name text not null,
  slo_description text,
  metric_type text not null, -- latency, availability, error_rate, throughput
  threshold_value numeric not null,
  threshold_unit text not null, -- ms, percent, count, requests_per_second
  current_value numeric,
  breach_status text not null default 'OK', -- OK, WARNING, BREACH, UNKNOWN
  breach_count_24h integer default 0,
  breach_count_7d integer default 0,
  breach_count_30d integer default 0,
  last_breach_at timestamptz,
  prometheus_query text, -- Query to fetch live value
  check_interval_seconds integer default 60,
  last_checked_at timestamptz,
  next_check_at timestamptz,
  enabled boolean default true,
  alert_channels jsonb default '[]'::jsonb, -- Array of alert destinations
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint federis_slo_status_metric_type_check
    check (metric_type in ('latency', 'availability', 'error_rate', 'throughput', 'queue_depth', 'resource_utilization')),
  constraint federis_slo_status_breach_check
    check (breach_status in ('OK', 'WARNING', 'BREACH', 'UNKNOWN'))
);

-- Index for enabled SLOs
create index if not exists federis_slo_status_enabled_idx
  on federis_slo_status(enabled, next_check_at)
  where enabled = true;

-- Index for breach tracking
create index if not exists federis_slo_status_breach_idx
  on federis_slo_status(breach_status, last_breach_at desc)
  where breach_status != 'OK';

-- SLO history table for trending
create table if not exists federis_slo_history (
  id bigserial primary key,
  slo_id text not null references federis_slo_status(slo_id) on delete cascade,
  measured_value numeric not null,
  breach_status text not null,
  measured_at timestamptz not null default now(),

  constraint federis_slo_history_breach_check
    check (breach_status in ('OK', 'WARNING', 'BREACH', 'UNKNOWN'))
);

-- Index for time-series queries
create index if not exists federis_slo_history_slo_time_idx
  on federis_slo_history(slo_id, measured_at desc);

-- Partition by month for better performance (optional - commented out by default)
-- create table federis_slo_history_y2026m06 partition of federis_slo_history
--   for values from ('2026-06-01') to ('2026-07-01');

-- Function to update SLO breach counts
create or replace function update_slo_breach_counts() returns trigger as $$
begin
  if NEW.breach_status != 'OK' and (OLD.breach_status is null or OLD.breach_status = 'OK') then
    -- New breach detected
    update federis_slo_status
    set breach_count_24h = breach_count_24h + 1,
        breach_count_7d = breach_count_7d + 1,
        breach_count_30d = breach_count_30d + 1,
        last_breach_at = now()
    where slo_id = NEW.slo_id;
  end if;
  return NEW;
end;
$$ language plpgsql;

-- Trigger to update breach counts
create trigger federis_slo_status_breach_trigger
  after update on federis_slo_status
  for each row
  when (NEW.breach_status != 'OK')
  execute function update_slo_breach_counts();

-- Function to clean old SLO history (keep 90 days)
create or replace function cleanup_old_slo_history() returns void as $$
begin
  delete from federis_slo_history
  where measured_at < now() - interval '90 days';
end;
$$ language plpgsql;

-- Seed default SLOs
insert into federis_slo_status (
  slo_id,
  slo_name,
  slo_description,
  metric_type,
  threshold_value,
  threshold_unit,
  prometheus_query,
  enabled
) values
  (
    'query-latency-p99',
    'Query Latency P99 < 2s',
    'Query latency 99th percentile must be under 2 seconds',
    'latency',
    2000,
    'ms',
    'histogram_quantile(0.99, rate(federis_query_duration_ms_bucket[5m]))',
    true
  ),
  (
    'api-availability',
    'API Availability > 99.9%',
    'API endpoints must maintain 99.9% availability',
    'availability',
    99.9,
    'percent',
    '100 * (1 - rate(federis_http_requests_total{status=~"5.."}[5m]) / rate(federis_http_requests_total[5m]))',
    true
  ),
  (
    'inference-error-rate',
    'Inference Error Rate < 1%',
    'Inference provider error rate must stay below 1%',
    'error_rate',
    1.0,
    'percent',
    '100 * rate(federis_inference_errors_total[5m]) / rate(federis_inference_requests_total[5m])',
    true
  ),
  (
    'audit-write-latency',
    'Audit Write Latency < 100ms',
    'Audit vault write operations must complete within 100ms',
    'latency',
    100,
    'ms',
    'histogram_quantile(0.95, rate(federis_audit_write_duration_ms_bucket[5m]))',
    true
  ),
  (
    'retrieval-throughput',
    'Retrieval Throughput > 100 req/s',
    'Retrieval provider must sustain at least 100 requests per second',
    'throughput',
    100,
    'requests_per_second',
    'rate(federis_retrieval_requests_total[1m])',
    true
  )
on conflict (slo_id) do nothing;

-- Seed default backup targets
insert into federis_backup_targets (
  target_id,
  target_name,
  target_type,
  schedule_cron,
  retention_days,
  config
) values
  (
    'backup-postgres',
    'PostgreSQL Control Plane Database',
    'postgres',
    '0 2 * * *',
    30,
    '{"method": "pg_dump", "compression": "gzip", "destination": "s3://backups/postgres/"}'::jsonb
  ),
  (
    'backup-audit-vault',
    'Audit Vault Archive',
    'audit_vault',
    '0 */6 * * *',
    90,
    '{"method": "rsync", "destination": "s3://backups/audit/", "verify_chain": true}'::jsonb
  ),
  (
    'backup-keycloak',
    'Keycloak Realm Export',
    'keycloak',
    '0 3 * * 0',
    14,
    '{"method": "realm_export", "destination": "s3://backups/keycloak/"}'::jsonb
  ),
  (
    'backup-retrieval-index',
    'Retrieval Index Snapshot',
    'retrieval_index',
    '0 4 * * 0',
    7,
    '{"method": "snapshot", "destination": "s3://backups/retrieval/", "providers": ["opensearch", "qdrant"]}'::jsonb
  )
on conflict (target_id) do nothing;

-- Comments for documentation
comment on table federis_operations_catalog is 'Unified operations and action log';
comment on table federis_backup_targets is 'Backup configuration and status tracking';
comment on table federis_dr_drills is 'Disaster recovery drill schedule and results';
comment on table federis_slo_status is 'Service Level Objective definitions and current status';
comment on table federis_slo_history is 'Historical SLO measurements for trending';

comment on column federis_backup_targets.schedule_cron is 'Cron expression for backup schedule';
comment on column federis_backup_targets.retention_days is 'Number of days to retain backups';
comment on column federis_dr_drills.rpo_measured_seconds is 'Recovery Point Objective measured during drill';
comment on column federis_dr_drills.rto_measured_seconds is 'Recovery Time Objective measured during drill';
comment on column federis_slo_status.prometheus_query is 'PromQL query to fetch live SLO value';
comment on column federis_slo_status.check_interval_seconds is 'Seconds between SLO checks';
