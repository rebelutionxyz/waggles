-- ============================================================================
-- WAGGLES ROOM MODERATION — host mute / kick authorization (WAGGLES_MOD1)
--
-- Closes WAGGLES_PARITY v1 gap 3 (TALK_CALL_EDGE1: server-side live mute + kick)
-- on the fork, DB side. Talk's livekit-mod is NOT copied — it is coupled to the
-- constellation. This is the fork's own authorization RPC, keyed to the Waggles
-- HOST-FLAG model (comms_rooms.host_bee_id), paired with the livekit-mod edge
-- function (supabase/functions/livekit-mod) which calls the LiveKit server API.
--
-- The authz decision lives HERE (SQL), so it is testable and runs as the CALLER
-- (auth.uid()); the edge function stays thin and only touches LiveKit with the
-- project secrets. A 'kick' also marks the target's participant row left (the DB
-- reflects the removal); 'mute'/'unmute' are LiveKit-track-level and carry no DB
-- state. Same fork conventions as the calls surface: profiles, SECURITY DEFINER,
-- grants revoked by name then granted to authenticated, one BEGIN/COMMIT.
--
-- PRODUCE-AND-PROPOSE: the OWNER applies on the fork project `fzmuobbboknhvpkqetxn`
-- and deploys the edge function. Rollback: 20261024150000_waggles_room_moderation_rollback.sql
-- (written first). Probe: supabase/probe/room_moderation_probe.sql.
-- ============================================================================

BEGIN;

-- ── PREFLIGHT — the host-flag call model this builds on must exist ───────────────
DO $preflight$
BEGIN
  IF to_regclass('public.comms_rooms') IS NULL OR to_regclass('public.comms_room_participants') IS NULL THEN
    RAISE EXCEPTION 'WAGGLES_MOD preflight: comms_rooms/comms_room_participants missing (apply 20260928230000_waggles_calls.sql first)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='comms_rooms' AND column_name='host_bee_id'
  ) THEN
    RAISE EXCEPTION 'WAGGLES_MOD preflight: comms_rooms.host_bee_id is missing';
  END IF;
END
$preflight$;

-- ── RPC — host-only moderation authorization ─────────────────────────────────────
-- Returns the LiveKit room name + target identity the edge fn needs, ONLY when the
-- caller is the live room's host and the target is an active non-host participant.
-- On 'kick' it also marks the target left so the roster is correct even before the
-- LiveKit removal lands. RAISES (never returns ok:false) so the edge fn maps the
-- Postgres error to an HTTP status.
CREATE OR REPLACE FUNCTION public.comms_room_mod_authorize(
  p_room_id uuid, p_target_bee uuid, p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
DECLARE
  v_bee uuid := auth.uid();
  v_host uuid; v_status text; v_lk text; v_active boolean;
BEGIN
  IF v_bee IS NULL THEN RAISE EXCEPTION 'auth required' USING errcode='28000'; END IF;
  IF p_action NOT IN ('mute','unmute','kick') THEN
    RAISE EXCEPTION 'action must be mute|unmute|kick'; END IF;

  SELECT host_bee_id, status, livekit_room INTO v_host, v_status, v_lk
    FROM public.comms_rooms WHERE id = p_room_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'room not found'; END IF;
  IF v_status <> 'live' THEN RAISE EXCEPTION 'room has ended'; END IF;
  IF v_host IS NULL OR v_host <> v_bee THEN
    RAISE EXCEPTION 'only the room host can moderate' USING errcode='42501'; END IF;
  IF p_target_bee = v_host THEN
    RAISE EXCEPTION 'cannot moderate the host'; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.comms_room_participants
     WHERE room_id = p_room_id AND bee_id = p_target_bee AND left_at IS NULL
  ) INTO v_active;
  IF NOT v_active THEN RAISE EXCEPTION 'target is not an active participant'; END IF;

  IF p_action = 'kick' THEN
    UPDATE public.comms_room_participants SET left_at = now()
     WHERE room_id = p_room_id AND bee_id = p_target_bee AND left_at IS NULL;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'livekit_room', v_lk,
    'target_identity', p_target_bee::text,
    'action', p_action);
END; $fn$;

-- ── GRANTS — revoke by NAME, grant only to authenticated ─────────────────────────
REVOKE EXECUTE ON FUNCTION public.comms_room_mod_authorize(uuid,uuid,text) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_room_mod_authorize(uuid,uuid,text) TO authenticated;

COMMIT;
