-- WAGGLES_KEYKEEP1 (UP) — last_seen for bee_keys + stale-device sweep. Parity draft of TALK_KEYKEEP1 item 5.
--
-- PROPOSE-FIRST. NOT APPLIED. NOT STAMPED. Draft only. Rollback: 20261126200000_waggles_keykeep1_last_seen_v1_rollback.sql.
-- Apply is ask-gated (owner click) against fzmuobbboknhvpkqetxn (the fork's own Supabase project).
--
-- UNVERIFIED AGAINST THE FORK SCHEMA: this is a copy of the TALK draft
-- (TheMANUAL.tech/supabase/migrations/_drafts/20261126200000_talk_keykeep1_last_seen_v1.sql, fd6ad5ad).
-- It assumes bee_keys, comms_conversation_keys, public.bees, public.is_platform_admin() and
-- comms_conversation_keys.device_id exist in the fork with the same shape. The fork's migrations
-- in-repo do NOT define bee_keys. Verify every object against the live fork schema before apply.
--
-- Client note: web/native do NOT call bee_touch_key yet (the touch call was left out of the port),
-- so this draft has no client dependency until a follow-up adds the call.

begin;

-- 1) last-seen stamp on each published device key.
alter table public.bee_keys add column if not exists last_seen_at timestamptz;
comment on column public.bee_keys.last_seen_at is
  'WAGGLES_KEYKEEP1: last time this device key was used (bee_touch_key). NULL = never stamped.';

-- 2) settings (single knob). RLS on, no policies: the RPCs are the only path.
create table if not exists public.waggles_key_settings (
  key        text primary key,
  int_value  int not null check (int_value >= 1),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.bees(id) on delete set null
);
alter table public.waggles_key_settings enable row level security;
insert into public.waggles_key_settings (key, int_value)
  values ('stale_device_days', 90)
  on conflict (key) do nothing;

-- 3) device heartbeat — the client calls this once per load for its own device.
create or replace function public.bee_touch_key(p_device_id text)
returns jsonb language plpgsql security definer set search_path to pg_catalog, public as $fn$
declare v_bee uuid := auth.uid(); v_n int;
begin
  if v_bee is null then raise exception 'must be signed in'; end if;
  if p_device_id is null then raise exception 'device id required'; end if;
  update public.bee_keys set last_seen_at = now()
   where bee_id = v_bee and device_id = p_device_id;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'touched', v_n > 0);
end; $fn$;

-- 4) admin read + set for the stale-device window.
create or replace function public.waggles_admin_stale_device_days()
returns int language sql security definer set search_path to pg_catalog, public as $fn$
  select int_value from public.waggles_key_settings where key = 'stale_device_days';
$fn$;

create or replace function public.waggles_admin_set_stale_device_days(p_days int)
returns int language plpgsql security definer set search_path to pg_catalog, public as $fn$
begin
  if not public.is_platform_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  if p_days is null or p_days < 7 or p_days > 3650 then
    raise exception 'stale_device_days must be between 7 and 3650';
  end if;
  update public.waggles_key_settings
     set int_value = p_days, updated_at = now(), updated_by = auth.uid()
   where key = 'stale_device_days';
  return p_days;
end; $fn$;

-- 5) stale-device sweep. DRY RUN BY DEFAULT. Revokes a device unseen for N days.
-- Never revokes a bee's newest device; never leaves a bee with zero devices.
-- Does NOT rekey conversations (a server function cannot mint keys).
create or replace function public.waggles_admin_sweep_stale_devices(p_dry_run boolean default true)
returns jsonb language plpgsql security definer set search_path to pg_catalog, public as $fn$
declare
  v_days int;
  v_cands jsonb;
  v_keys int := 0;
  v_dev int := 0;
begin
  if not public.is_platform_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  select int_value into v_days from public.waggles_key_settings where key = 'stale_device_days';

  drop table if exists pg_temp._stale_cands;
  create temporary table _stale_cands on commit drop as
  select k.bee_id, k.device_id, coalesce(k.last_seen_at, k.created_at) as seen_at
    from public.bee_keys k
   where k.device_id is not null
     and coalesce(k.last_seen_at, k.created_at) < now() - make_interval(days => v_days)
     and (select count(*) from public.bee_keys x where x.bee_id = k.bee_id) > 1
     and not exists (
       select 1 from public.bee_keys y
        where y.bee_id = k.bee_id
          and coalesce(y.last_seen_at, y.created_at) > coalesce(k.last_seen_at, k.created_at));

  select coalesce(jsonb_agg(jsonb_build_object('bee_id', bee_id, 'device_id', device_id, 'seen_at', seen_at)), '[]'::jsonb)
    into v_cands from _stale_cands;

  if not p_dry_run then
    delete from public.comms_conversation_keys c
     using _stale_cands s
     where c.bee_id = s.bee_id and c.device_id = s.device_id;
    get diagnostics v_keys = row_count;

    delete from public.bee_keys k
     using _stale_cands s
     where k.bee_id = s.bee_id and k.device_id = s.device_id;
    get diagnostics v_dev = row_count;
  end if;

  return jsonb_build_object(
    'ok', true,
    'dry_run', p_dry_run,
    'stale_device_days', v_days,
    'candidates', jsonb_array_length(v_cands),
    'sealed_rows_removed', v_keys,
    'device_keys_removed', v_dev,
    'sample', v_cands
  );
end; $fn$;

-- grants: revoke by NAME from public + anon, grant execute to authenticated only.
revoke all on function public.bee_touch_key(text)                         from public, anon;
revoke all on function public.waggles_admin_stale_device_days()           from public, anon;
revoke all on function public.waggles_admin_set_stale_device_days(int)    from public, anon;
revoke all on function public.waggles_admin_sweep_stale_devices(boolean)  from public, anon;
grant execute on function public.bee_touch_key(text)                      to authenticated;
grant execute on function public.waggles_admin_stale_device_days()        to authenticated;
grant execute on function public.waggles_admin_set_stale_device_days(int) to authenticated;
grant execute on function public.waggles_admin_sweep_stale_devices(boolean) to authenticated;

commit;
