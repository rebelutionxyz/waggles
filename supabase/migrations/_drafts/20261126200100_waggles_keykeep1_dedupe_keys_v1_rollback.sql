-- WAGGLES_KEYKEEP1 ROLLBACK — reverses 20261126200100_waggles_keykeep1_dedupe_keys_v1.sql.
-- DRAFT. NOT APPLIED. Written before the UP file.

begin;

revoke all on function public.waggles_admin_collapse_duplicate_keys(boolean) from public, anon;
drop function if exists public.waggles_admin_collapse_duplicate_keys(boolean);

alter table public.bee_keys drop column if exists superseded_by;
alter table public.bee_keys drop column if exists superseded_at;

commit;
