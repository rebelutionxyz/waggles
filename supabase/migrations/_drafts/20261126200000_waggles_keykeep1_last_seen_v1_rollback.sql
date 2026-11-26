-- WAGGLES_KEYKEEP1 ROLLBACK — reverses 20261126200000_waggles_keykeep1_last_seen_v1.sql.
-- DRAFT. NOT APPLIED. Written before the UP file, per the migration amendment rule.

begin;

revoke all on function public.waggles_admin_sweep_stale_devices(boolean)  from public, anon;
revoke all on function public.waggles_admin_set_stale_device_days(int)    from public, anon;
revoke all on function public.waggles_admin_stale_device_days()           from public, anon;
revoke all on function public.bee_touch_key(text)                         from public, anon;

drop function if exists public.waggles_admin_sweep_stale_devices(boolean);
drop function if exists public.waggles_admin_set_stale_device_days(int);
drop function if exists public.waggles_admin_stale_device_days();
drop function if exists public.bee_touch_key(text);

drop table if exists public.waggles_key_settings;

alter table public.bee_keys drop column if exists last_seen_at;

commit;
