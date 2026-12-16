-- Workflows and Data Connectors extensions for Federis AI.
-- This sets up the tables for visual agent studio blueprints, connector registries,
-- consent domains, maker-checker indexing approvals, and execution traces.

create table if not exists federis_workflows (
  id text primary key,
  name text not null,
  version bigint not null default 1,
  tenant text not null default 'tenant_federis_internal',
  workspace text not null default 'workspace_mission_ops',
  lifecycle_status text not null default 'DRAFT',
  trigger text not null,
  data_domains jsonb not null default '[]'::jsonb,
  connector text not null,
  retrieval_policy text not null,
  guardrail_policy text not null,
  model_route text not null,
  approver text not null,
  audit_export text not null,
  sla text not null,
  purpose text not null default 'Governed workflow execution',
  consent_basis text not null default 'approved_internal_use',
  risk_tier text not null default 'HIGH',
  owner_department text not null default 'AI Governance',
  retention text not null default '7 Years',
  classification text not null default 'CONFIDENTIAL',
  mrm_evidence jsonb not null default '[]'::jsonb,
  nodes jsonb not null default '[]'::jsonb,
  edges jsonb not null default '[]'::jsonb,
  approval_history jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint federis_workflows_lifecycle_status_chk
    check (lifecycle_status in ('DRAFT', 'VALIDATED', 'APPROVED', 'DEPLOYED', 'RETIRED')),
  constraint federis_workflows_risk_tier_chk
    check (risk_tier in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  constraint federis_workflows_classification_chk
    check (classification in ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'))
);

create table if not exists federis_data_connectors (
  id text primary key,
  name text not null,
  type text not null,
  config jsonb not null default '{}'::jsonb,
  status text not null default 'ACTIVE',
  approval_status text not null default 'PENDING',
  registered_by text not null,
  registered_at timestamptz not null default now(),
  last_freshness_check timestamptz not null default now(),
  tenant text not null,
  workspace text not null default 'workspace_mission_ops',
  data_domain text not null,
  purpose text not null,
  retention text not null,
  source_owner text not null,
  approval_history jsonb not null default '[]'::jsonb,
  constraint federis_data_connectors_type_chk
    check (type in ('document_store', 'ticketing_case', 'core_banking', 'aml', 'policy_repo', 'data_warehouse', 'geospatial', 'isr_radar', 'partner_intel', 'incident_management', 'helpline_case', 'emergency_resource', 'public_source_monitor')),
  constraint federis_data_connectors_status_chk
    check (status in ('ACTIVE', 'INACTIVE', 'DEGRADED')),
  constraint federis_data_connectors_approval_status_chk
    check (approval_status in ('PENDING', 'APPROVED', 'REJECTED'))
);

create table if not exists federis_workflow_traces (
  id text primary key,
  workflow_id text not null,
  status text not null,
  logs jsonb not null default '[]'::jsonb,
  node_results jsonb not null default '[]'::jsonb,
  trace_id text not null,
  request_id text not null,
  executed_by text not null,
  executed_at timestamptz not null default now(),
  constraint federis_workflow_traces_status_chk
    check (status in ('SUCCEEDED', 'FAILED', 'BLOCKED')),
  constraint federis_workflow_traces_workflow_fk
    foreign key (workflow_id) references federis_workflows(id) on delete cascade
);

create index if not exists federis_workflows_updated_at_idx
  on federis_workflows (updated_at desc);

create index if not exists federis_data_connectors_updated_at_idx
  on federis_data_connectors (registered_at desc);

create index if not exists federis_workflow_traces_executed_at_idx
  on federis_workflow_traces (executed_at desc);

alter table federis_workflows
  add column if not exists tenant text not null default 'tenant_federis_internal',
  add column if not exists workspace text not null default 'workspace_mission_ops',
  add column if not exists purpose text not null default 'Governed workflow execution',
  add column if not exists consent_basis text not null default 'approved_internal_use',
  add column if not exists risk_tier text not null default 'HIGH',
  add column if not exists owner_department text not null default 'AI Governance',
  add column if not exists retention text not null default '7 Years',
  add column if not exists classification text not null default 'CONFIDENTIAL',
  add column if not exists mrm_evidence jsonb not null default '[]'::jsonb;

alter table federis_workflows
  add column if not exists approval_history jsonb not null default '[]'::jsonb;

alter table federis_data_connectors
  add column if not exists workspace text not null default 'workspace_mission_ops';

alter table federis_data_connectors
  add column if not exists approval_history jsonb not null default '[]'::jsonb;

alter table federis_workflow_traces
  add column if not exists node_results jsonb not null default '[]'::jsonb;

alter table federis_data_connectors
  drop constraint if exists federis_data_connectors_type_chk;

alter table federis_data_connectors
  add constraint federis_data_connectors_type_chk
  check (type in ('document_store', 'ticketing_case', 'core_banking', 'aml', 'policy_repo', 'data_warehouse', 'geospatial', 'isr_radar', 'partner_intel', 'incident_management', 'helpline_case', 'emergency_resource', 'public_source_monitor'));

create index if not exists federis_workflows_tenant_workspace_idx
  on federis_workflows (tenant, workspace, updated_at desc);

create index if not exists federis_data_connectors_tenant_workspace_domain_idx
  on federis_data_connectors (tenant, workspace, data_domain);

create index if not exists federis_workflow_traces_workflow_executed_idx
  on federis_workflow_traces (workflow_id, executed_at desc);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'federis_workflows_lifecycle_status_chk') then
    alter table federis_workflows
      add constraint federis_workflows_lifecycle_status_chk
      check (lifecycle_status in ('DRAFT', 'VALIDATED', 'APPROVED', 'DEPLOYED', 'RETIRED'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_workflows_risk_tier_chk') then
    alter table federis_workflows
      add constraint federis_workflows_risk_tier_chk
      check (risk_tier in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_workflows_classification_chk') then
    alter table federis_workflows
      add constraint federis_workflows_classification_chk
      check (classification in ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_data_connectors_type_chk') then
    alter table federis_data_connectors
      add constraint federis_data_connectors_type_chk
      check (type in ('document_store', 'ticketing_case', 'core_banking', 'aml', 'policy_repo', 'data_warehouse', 'geospatial', 'isr_radar', 'partner_intel', 'incident_management', 'helpline_case', 'emergency_resource', 'public_source_monitor'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_data_connectors_status_chk') then
    alter table federis_data_connectors
      add constraint federis_data_connectors_status_chk
      check (status in ('ACTIVE', 'INACTIVE', 'DEGRADED'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_data_connectors_approval_status_chk') then
    alter table federis_data_connectors
      add constraint federis_data_connectors_approval_status_chk
      check (approval_status in ('PENDING', 'APPROVED', 'REJECTED'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_workflow_traces_status_chk') then
    alter table federis_workflow_traces
      add constraint federis_workflow_traces_status_chk
      check (status in ('SUCCEEDED', 'FAILED', 'BLOCKED'));
  end if;

  if not exists (select 1 from pg_constraint where conname = 'federis_workflow_traces_workflow_fk') then
    alter table federis_workflow_traces
      add constraint federis_workflow_traces_workflow_fk
      foreign key (workflow_id) references federis_workflows(id) on delete cascade;
  end if;
end $$;

comment on table federis_workflows is 'Agent Studio logically governed workflow configurations.';
comment on table federis_data_connectors is 'Sector connector catalogs with lineage, source trust, and indexing approval states.';
comment on table federis_workflow_traces is 'Execution tracing log records mapping workflows to governed query traces.';
