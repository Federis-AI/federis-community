-- Data connectors previously required `workspace` (defaulting to
-- 'workspace_mission_ops' whenever omitted) and `data_domain` (required,
-- no default), and had no `department` column at all. That made a
-- connector's workspace/dataDomain effectively mandatory, so it could
-- never actually be tenant-global the way a document source already can
-- be (see retrieval-engine.ts's "unset = global" handling for
-- workspaceId/dataDomainId). Relax both to nullable and add department so
-- a connector can carry the same optional department/dataDomain/workspace
-- triad document sources do, with the same "none set = visible to every
-- authenticated user of the tenant" semantics.
alter table federis_data_connectors
  alter column workspace drop not null,
  alter column workspace drop default,
  alter column data_domain drop not null;

alter table federis_data_connectors
  add column if not exists department text;
