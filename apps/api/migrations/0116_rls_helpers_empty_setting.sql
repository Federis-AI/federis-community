-- current_user_tenant_id() / current_user_role() (0007) fall back to their
-- defaults only when the session setting is NULL. On a pooled connection,
-- once any transaction has run set_config('app.current_tenant_id', …, true),
-- the setting reads '' afterwards — not NULL — so COALESCE returned '' and
-- every policy built on these helpers matched nothing on that connection:
-- system-tenant rows (federis_control_plane_records' model catalog, read by
-- the inference gateway) intermittently came back empty, depending on which
-- pooled connection served the read. An empty setting now means unset,
-- same as 0115 did for the policies that read the setting directly.
-- Same names, signatures and grants; only roles subject to RLS see a change.

CREATE OR REPLACE FUNCTION current_user_tenant_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('app.current_tenant_id', true), ''),
    'default-system-tenant'
  );
$$;

CREATE OR REPLACE FUNCTION current_user_role()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('app.current_user_role', true), ''),
    'guest'
  );
$$;
