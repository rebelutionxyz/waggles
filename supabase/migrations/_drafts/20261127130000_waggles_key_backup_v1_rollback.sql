-- WAGGLES_SPLITKEY3 (ROLLBACK) — reverses 20261127130000_waggles_key_backup_v1.sql. DRAFT ONLY.
-- Rollback is written first. Owner applies on the Waggles fork (fzmuobbboknhvpkqetxn) if ever needed.
--
-- Refuses to drop backup_bundle / backup_kdf while any row still holds a backup: dropping the
-- columns would destroy the only sealed copies of users' identities. Clear them deliberately first.

begin;

do $pre$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'bee_keys' and column_name = 'backup_bundle'
  ) and exists (select 1 from public.bee_keys where backup_bundle is not null) then
    raise exception 'WAGGLES_SPLITKEY3 rollback refused: bee_keys.backup_bundle holds backups; clear them deliberately first';
  end if;
end
$pre$;

drop function if exists public.bee_read_key_backup();
drop function if exists public.bee_store_key_backup(text, text, jsonb);

alter table public.bee_keys drop column if exists backup_kdf;
alter table public.bee_keys drop column if exists backup_bundle;

commit;
