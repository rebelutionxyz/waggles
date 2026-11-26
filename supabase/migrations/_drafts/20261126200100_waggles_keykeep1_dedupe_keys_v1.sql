-- WAGGLES_KEYKEEP1 (UP) — collapse duplicate device rows by HIDING them, not deleting them. Parity draft of TALK_KEYKEEP1 item 6.
--
-- PROPOSE-FIRST. NOT APPLIED. NOT STAMPED. Draft only. Rollback: 20261126200100_waggles_keykeep1_dedupe_keys_v1_rollback.sql.
--
-- UNVERIFIED AGAINST THE FORK SCHEMA: copy of the TALK draft
-- (TheMANUAL.tech/supabase/migrations/_drafts/20261126200100_talk_keykeep1_dedupe_keys_v1.sql, fd6ad5ad).
-- Assumes bee_keys (bee_id, device_id, public_key, created_at) exists in the fork with this shape.
-- Verify against the live fork schema (project fzmuobbboknhvpkqetxn) before any apply.
--
-- WHY HIDE, NOT DELETE: a browser still holding a duplicate device_id would re-register the row on its
-- next load, so a delete would recreate the phantom. Mark the duplicate superseded (excluded from
-- fan-out), keep every row. No access changes.
--
-- Client follow-up NOT in this draft: fan-out should filter `superseded_at is null` once this applies.

begin;

alter table public.bee_keys add column if not exists superseded_at timestamptz;
alter table public.bee_keys add column if not exists superseded_by text;
comment on column public.bee_keys.superseded_at is
  'WAGGLES_KEYKEEP1: set when this row duplicates an earlier row with the same public key. Hidden from fan-out; never deleted.';

create or replace function public.waggles_admin_collapse_duplicate_keys(p_dry_run boolean default true)
returns jsonb language plpgsql security definer set search_path to pg_catalog, public as $fn$
declare v_n int := 0; v_groups int := 0;
begin
  if not public.is_platform_admin() then raise exception 'admin required' using errcode = '42501'; end if;

  drop table if exists pg_temp._dupes;
  create temporary table _dupes on commit drop as
  select d.bee_id, d.device_id, k.device_id as kept_device_id
    from public.bee_keys d
    join lateral (
      select x.device_id
        from public.bee_keys x
       where x.bee_id = d.bee_id
         and x.public_key = d.public_key
         and x.superseded_at is null
       order by x.created_at, x.device_id
       limit 1
    ) k on true
   where d.superseded_at is null
     and d.device_id is distinct from k.device_id
     and d.created_at <= (
       select min(x.created_at) from public.bee_keys x
        where x.bee_id = d.bee_id and x.public_key = d.public_key
     ) + interval '1 second';

  select count(distinct (bee_id, kept_device_id)) into v_groups from _dupes;

  if not p_dry_run then
    update public.bee_keys k
       set superseded_at = now(), superseded_by = s.kept_device_id
      from _dupes s
     where k.bee_id = s.bee_id and k.device_id = s.device_id;
    get diagnostics v_n = row_count;
  else
    select count(*) into v_n from _dupes;
  end if;

  return jsonb_build_object('ok', true, 'dry_run', p_dry_run, 'duplicate_rows', v_n, 'groups', v_groups);
end; $fn$;

revoke all on function public.waggles_admin_collapse_duplicate_keys(boolean) from public, anon;
grant execute on function public.waggles_admin_collapse_duplicate_keys(boolean) to authenticated;

commit;
