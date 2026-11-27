-- WAGGLES_SPLITKEY3 (UP) — server-blind identity backup for Waggles. DRAFT ONLY. NOT APPLIED.
-- Owner applies on the Waggles fork (fzmuobbboknhvpkqetxn). Rollback: 20261127130000_waggles_key_backup_v1_rollback.sql.
--
-- What it adds:
--   * bee_keys.backup_bundle / backup_kdf: one sealed identity blob per device row. The client seals
--     the identity under the split-password encKey (sk1:), so the server stores ciphertext it cannot open.
--   * bee_store_key_backup: a bee writes ITS OWN device row only (bee_id = auth.uid()).
--   * bee_read_key_backup: a bee reads its most recent backup.
--
-- Modelled on TheMANUAL.tech 20261126193108_talk_link1_device_link_v1.sql (bee_store_key_backup /
-- bee_read_key_backup), adapted to the fork. The fork schema is NOT re-verified here: the preflight
-- below refuses to run if the assumed columns are missing, so it fails loudly instead of guessing.
--
-- Grants: REVOKE from PUBLIC and anon BY NAME, then EXECUTE to authenticated only (the project
-- auto-grants anon + authenticated via default privileges). Read-back below proves it.

begin;

-- 0) preflight: refuse to run against a schema that does not match what this draft assumes.
do $pre$
begin
  if to_regclass('public.bee_keys') is null then
    raise exception 'WAGGLES_SPLITKEY3 preflight: public.bee_keys is missing';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'bee_keys'
         and column_name in ('bee_id', 'device_id', 'public_key')) <> 3 then
    raise exception 'WAGGLES_SPLITKEY3 preflight: bee_keys lacks bee_id/device_id/public_key';
  end if;
end
$pre$;

-- 1) columns (additive; no existing data is touched).
alter table public.bee_keys add column if not exists backup_bundle text;
alter table public.bee_keys add column if not exists backup_kdf jsonb;
alter table public.bee_keys add column if not exists updated_at timestamptz default now();
comment on column public.bee_keys.backup_bundle is
  'WAGGLES_SPLITKEY3: sk1: blob of the identity secret, sealed under the split-password encKey. Server-blind: the server cannot open it.';

-- 2) the device writes its OWN backup. Bee derived from auth.uid(); never trusts a client bee id.
create or replace function public.bee_store_key_backup(p_device_id text, p_backup_bundle text, p_backup_kdf jsonb)
returns jsonb language plpgsql security definer set search_path to pg_catalog, public as $fn$
declare v_bee uuid := auth.uid();
begin
  if v_bee is null then raise exception 'must be signed in'; end if;
  if p_backup_bundle is null or left(p_backup_bundle, 4) <> 'sk1:' then
    raise exception 'backup must be an sk1: sealed blob';
  end if;
  update public.bee_keys
     set backup_bundle = p_backup_bundle, backup_kdf = p_backup_kdf, updated_at = now()
   where bee_id = v_bee and device_id = p_device_id;
  if not found then
    raise exception 'no device key row to attach a backup to; register the device first';
  end if;
  return jsonb_build_object('ok', true);
end; $fn$;

-- 3) read the most recent backup for a fresh-device restore.
create or replace function public.bee_read_key_backup()
returns jsonb language sql security definer set search_path to pg_catalog, public as $fn$
  select jsonb_build_object('backup_bundle', backup_bundle, 'backup_kdf', backup_kdf)
    from public.bee_keys
   where bee_id = auth.uid() and backup_bundle is not null
   order by updated_at desc nulls last limit 1;
$fn$;

-- 4) grants: REVOKE by name from PUBLIC and anon, then authenticated only.
revoke all on function public.bee_store_key_backup(text, text, jsonb) from public, anon;
revoke all on function public.bee_read_key_backup()                   from public, anon;
grant execute on function public.bee_store_key_backup(text, text, jsonb) to authenticated;
grant execute on function public.bee_read_key_backup()                   to authenticated;

-- 5) read-back: the grants must actually be what this draft says, or the transaction aborts.
do $chk$
begin
  if has_function_privilege('anon', 'public.bee_store_key_backup(text,text,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.bee_read_key_backup()', 'EXECUTE') then
    raise exception 'WAGGLES_SPLITKEY3 grant check: anon can EXECUTE a backup RPC';
  end if;
  if not has_function_privilege('authenticated', 'public.bee_store_key_backup(text,text,jsonb)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.bee_read_key_backup()', 'EXECUTE') then
    raise exception 'WAGGLES_SPLITKEY3 grant check: authenticated cannot EXECUTE a backup RPC';
  end if;
end
$chk$;

commit;
