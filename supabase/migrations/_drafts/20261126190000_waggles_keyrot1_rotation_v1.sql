-- WAGGLES_KEYROT1 (PROPOSED - NOT APPLIED). Parity for TALK_KEYROT1,
-- owner ruling OWNER_RULING_TALK_V1_20261126 2a. Target: the fork project
-- fzmuobbboknhvpkqetxn. OWNER applies; nothing here has been run or rehearsed.
--
--   1. comms_conversations.key_rotation_needed - set when a member is removed/leaves;
--      the next sender must rotate the content key.
--   2. comms_group_remove / comms_leave - the fork's CURRENT bodies (from
--      20260928233000_waggles_groups.sql and db/waggles-core-v0.1/003_rpcs.sql)
--      PLUS the flag. Nothing else changed.
--   3. comms_rotate_conversation_key(conv, new_epoch, wrapped) - server-atomic rotate:
--      row-locks the conversation, refuses a taken epoch ('epoch_taken'), seals ONLY
--      to current participants, clears the flag.
--
-- The clients (src/lib/e2ee.ts, web/src/lib/e2ee.ts) cope with all three being absent
-- (flag read error -> false; RPC missing -> plain comms_put_conversation_keys), so this
-- can land any time. Rollback: _drafts/..._rollback.sql.
begin;

alter table public.comms_conversations
  add column if not exists key_rotation_needed boolean not null default false;

create or replace function public.comms_group_remove(p_conversation_id uuid, p_bee_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_bee  uuid := auth.uid();
  v_kind text;
  v_role text;
begin
  if v_bee is null then raise exception 'auth required' using errcode = '28000'; end if;

  select c.kind, p.role
    into v_kind, v_role
    from public.comms_conversations c
    join public.comms_participants p
      on p.conversation_id = c.id and p.bee_id = v_bee
    where c.id = p_conversation_id;

  if not found then raise exception 'not a participant of this group' using errcode = '42501'; end if;
  if v_kind <> 'group' then raise exception 'not a group'; end if;
  if v_role <> 'owner' then raise exception 'only the owner can remove members' using errcode = '42501'; end if;
  if p_bee_id = v_bee then raise exception 'the owner cannot remove themselves — leave the group instead'; end if;

  -- Removing from participants cuts their RLS access immediately. KEYROT1: they still
  -- hold the old content key, so flag that the next sender must rotate it. Never remove
  -- an owner row.
  delete from public.comms_participants
   where conversation_id = p_conversation_id and bee_id = p_bee_id and role <> 'owner';

  if found then
    update public.comms_conversations set key_rotation_needed = true where id = p_conversation_id;
  end if;

  return jsonb_build_object('conversation_id', p_conversation_id, 'removed', p_bee_id);
end;
$function$;

create or replace function public.comms_leave(p_conversation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare v_bee uuid := auth.uid();
begin
  if v_bee is null then raise exception 'auth required' using errcode='28000'; end if;
  delete from public.comms_participants where conversation_id = p_conversation_id and bee_id = v_bee;
  -- KEYROT1: the leaver keeps the old content key; the next sender must rotate.
  if found then
    update public.comms_conversations set key_rotation_needed = true where id = p_conversation_id;
  end if;
  delete from public.comms_conversations c where c.id = p_conversation_id
    and not exists (select 1 from public.comms_participants p where p.conversation_id = c.id);
  return jsonb_build_object('conversation_id', p_conversation_id, 'left', true);
end; $$;

create or replace function public.comms_rotate_conversation_key(
  p_conversation_id uuid, p_new_epoch integer, p_wrapped jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_bee uuid := auth.uid(); v_row jsonb; v_target uuid; v_dev text;
  v_max int; v_n int := 0;
begin
  if v_bee is null then raise exception 'auth required' using errcode = '28000'; end if;
  if not public.is_comms_participant(p_conversation_id, v_bee) then
    raise exception 'not a participant' using errcode = '42501'; end if;

  perform 1 from public.comms_conversations where id = p_conversation_id for update;

  select coalesce(max(epoch), 0) into v_max
    from public.comms_conversation_keys where conversation_id = p_conversation_id;
  if p_new_epoch is null or p_new_epoch <> v_max + 1 then
    raise exception 'epoch_taken: highest is %, asked for %', v_max, p_new_epoch using errcode = 'P0001';
  end if;

  for v_row in select jsonb_array_elements(p_wrapped) loop
    v_target := (v_row->>'bee_id')::uuid;
    v_dev    := coalesce(nullif(v_row->>'device_id', ''), 'legacy');
    if public.is_comms_participant(p_conversation_id, v_target) then
      insert into public.comms_conversation_keys
        (conversation_id, bee_id, device_id, epoch, wrapped_key, wrapped_by)
      values (p_conversation_id, v_target, v_dev, p_new_epoch, v_row->>'wrapped_key', v_bee);
      v_n := v_n + 1;
    end if;
  end loop;

  update public.comms_conversations set key_rotation_needed = false where id = p_conversation_id;
  return jsonb_build_object('ok', true, 'epoch', p_new_epoch, 'count', v_n);
end; $function$;

revoke all on function public.comms_rotate_conversation_key(uuid, integer, jsonb) from public;
revoke all on function public.comms_rotate_conversation_key(uuid, integer, jsonb) from anon;
grant execute on function public.comms_rotate_conversation_key(uuid, integer, jsonb) to authenticated;

commit;
