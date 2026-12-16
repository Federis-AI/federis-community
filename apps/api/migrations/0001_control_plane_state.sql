-- Federis AI control-plane state baseline.
-- External PostgreSQL remains a separately deployed integration. Federis AI owns
-- governance state and writes through the API; it does not bundle Postgres.

create table if not exists federis_control_plane_records (
  record_key text primary key,
  payload jsonb not null,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists federis_control_plane_records_updated_at_idx
  on federis_control_plane_records (updated_at desc);

comment on table federis_control_plane_records is
  'Transactional JSONB-backed control-plane records for Federis AI production mode.';

comment on column federis_control_plane_records.record_key is
  'Logical aggregate key, for example model_catalog, ingestion_jobs, operations.';

comment on column federis_control_plane_records.version is
  'Monotonic optimistic-concurrency marker incremented on every aggregate write.';

