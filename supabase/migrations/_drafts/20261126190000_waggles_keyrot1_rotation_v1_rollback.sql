-- ROLLBACK for 20261126190000_waggles_keyrot1_rotation_v1.sql (WAGGLES_KEYROT1).
-- Restores comms_group_remove / comms_leave to the fork's repo bodies, drops the
-- rotate RPC and the flag column. Note: dropping the column discards any pending
-- rotation flags; clients then rely on their on-device pending marker only.
begin;

drop function if exists public.comms_rotate_conversation_key(uuid, integer, jsonb);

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

  delete from public.comms_participants
   where conversation_id = p_conversation_id and bee_id = p_bee_id and role <> 'owner';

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
  delete from public.comms_conversations c where c.id = p_conversation_id
    and not exists (select 1 from public.comms_participants p where p.conversation_id = c.id);
  return jsonb_build_object('conversation_id', p_conversation_id, 'left', true);
end; $$;

alter table public.comms_conversations drop column if exists key_rotation_needed;

commit;
