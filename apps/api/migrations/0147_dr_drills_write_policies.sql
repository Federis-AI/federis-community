-- DR drills have row-level security with a SELECT policy only (platform admin,
-- devops, sre), so the restricted application role could read drills under that
-- role but could never schedule one or record its result. Writes get the same
-- rule as reads: the platform-admin, devops and sre roles.

do $$
begin
  if not exists (select 1 from pg_policies where tablename = 'federis_dr_drills' and policyname = 'dr_drills_insert') then
    create policy dr_drills_insert on federis_dr_drills for insert
      with check (is_platform_admin() or current_user_role() = any (array['devops'::text, 'sre'::text]));
  end if;
  if not exists (select 1 from pg_policies where tablename = 'federis_dr_drills' and policyname = 'dr_drills_update') then
    create policy dr_drills_update on federis_dr_drills for update
      using (is_platform_admin() or current_user_role() = any (array['devops'::text, 'sre'::text]))
      with check (is_platform_admin() or current_user_role() = any (array['devops'::text, 'sre'::text]));
  end if;
end $$;
