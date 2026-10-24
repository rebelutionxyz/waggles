-- ============================================================================
-- WAGGLES ROULETTE + PUBLIC SPACES — matchmaking + discovery (WAGGLES_ROOMS1)
--
-- Closes WAGGLES_PARITY v1 gap 1 (Rooms + Roulette) on the SCHEMA side. The fork
-- already has comms_rooms (kind call|space|roulette), comms_room_participants and
-- comms_room_create — but comms_room_create REJECTS kind='roulette' ("roulette via
-- enqueue"), and there is no matchmaking queue and no way to DISCOVER public spaces.
-- This adds exactly that, additively, without touching the existing calls surface:
--
--   * comms_roulette_queue        — one waiting row per bee; matched_room_id is
--                                   stamped when a partner is found.
--   * comms_roulette_enqueue()    — atomically MATCH an oldest waiting stranger
--                                   (creating a live kind='roulette' room with both
--                                   as participants, caller = host) or ENQUEUE self.
--   * comms_roulette_poll()       — the waiter learns the room it was matched into.
--   * comms_roulette_dequeue()    — leave the queue while still waiting.
--   * comms_rooms_list_spaces()   — discover live PUBLIC spaces + head counts.
--
-- Same fork conventions as 20260928230000_waggles_calls.sql: profiles (no bees),
-- read-only RLS with every write behind a SECURITY DEFINER RPC, grants revoked by
-- NAME then granted to authenticated only, and the whole file in ONE BEGIN/COMMIT.
--
-- PRODUCE-AND-PROPOSE: nothing here is applied by any agent. The OWNER applies it on
-- the fork Supabase project `fzmuobbboknhvpkqetxn`. Rollback:
--   20261024140000_waggles_roulette_spaces_rollback.sql  (written first).
-- Probe: supabase/probe/roulette_spaces_probe.sql.
-- ============================================================================

BEGIN;

-- ── PREFLIGHT — fail fast if the calls surface this builds on is absent ──────────
DO $preflight$
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'WAGGLES_ROOMS preflight: table public.profiles is missing (apply messaging v0.1 first)';
  END IF;
  IF to_regclass('public.comms_rooms') IS NULL OR to_regclass('public.comms_room_participants') IS NULL THEN
    RAISE EXCEPTION 'WAGGLES_ROOMS preflight: comms_rooms/comms_room_participants missing (apply 20260928230000_waggles_calls.sql first)';
  END IF;
  IF to_regprocedure('public.comms_is_blocked(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION 'WAGGLES_ROOMS preflight: function public.comms_is_blocked(uuid,uuid) is missing';
  END IF;
  -- comms_rooms.kind must already permit 'roulette' (true since WAGGLES_FORK_DB1);
  -- the INSERT below would fail the CHECK otherwise, which the BEGIN/COMMIT catches.
END
$preflight$;

-- ── TABLE — the roulette waiting queue ───────────────────────────────────────────
-- One row per bee. matched_room_id NULL = still waiting; non-NULL = a partner was
-- found and the bee should enter that room. Rows are removed on match-consume
-- (poll) or on dequeue; stale waiters are swept by enqueue (TTL below).
CREATE TABLE IF NOT EXISTS public.comms_roulette_queue (
  bee_id          uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  enqueued_at     timestamptz NOT NULL DEFAULT now(),
  matched_room_id uuid REFERENCES public.comms_rooms(id) ON DELETE SET NULL,
  matched_at      timestamptz
);
CREATE INDEX IF NOT EXISTS comms_roulette_queue_waiting
  ON public.comms_roulette_queue (enqueued_at)
  WHERE matched_room_id IS NULL;

-- How long a waiting row lives before enqueue treats it as abandoned.
-- (A tab/app closed while waiting leaves a row; this keeps the queue honest
--  without a dedicated cron — the existing reap cron handles the ROOMS.)
-- 90 seconds: longer than a client heartbeat, short enough to not pair a ghost.

-- ── RPC — enqueue: match-or-wait, atomic ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.comms_roulette_enqueue()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
DECLARE
  v_bee   uuid := auth.uid();
  v_partner uuid;
  v_room  uuid;
  v_lk    text;
BEGIN
  IF v_bee IS NULL THEN RAISE EXCEPTION 'auth required' USING errcode='28000'; END IF;

  -- Serialize all matchmaking so two simultaneous callers cannot both match the
  -- same waiter or miss each other. One constant lock keyed to the roulette queue.
  PERFORM pg_advisory_xact_lock(hashtextextended('wg_roulette_queue', 0));

  -- Sweep abandoned waiters (closed tab/app) so we never pair a ghost.
  DELETE FROM public.comms_roulette_queue
   WHERE matched_room_id IS NULL AND enqueued_at < now() - interval '90 seconds';

  -- Drop my own stale/previous row so a re-enqueue is clean.
  DELETE FROM public.comms_roulette_queue WHERE bee_id = v_bee;

  -- Find the oldest waiting stranger who is not blocked with me (either direction).
  SELECT q.bee_id INTO v_partner
    FROM public.comms_roulette_queue q
   WHERE q.matched_room_id IS NULL
     AND q.bee_id <> v_bee
     AND NOT public.comms_is_blocked(v_bee, q.bee_id)
     AND NOT public.comms_is_blocked(q.bee_id, v_bee)
   ORDER BY q.enqueued_at ASC
   LIMIT 1
   FOR UPDATE SKIP LOCKED;

  IF v_partner IS NOT NULL THEN
    -- MATCH. I am the host (I seal the call key, per the calls surface contract).
    v_room := gen_random_uuid();
    v_lk   := 'wg_'||replace(v_room::text,'-','');
    INSERT INTO public.comms_rooms (id, kind, title, host_bee_id, livekit_room, status, is_public, started_at)
      VALUES (v_room, 'roulette', NULL, v_bee, v_lk, 'live', false, now());
    INSERT INTO public.comms_room_participants (room_id, bee_id, role)
      VALUES (v_room, v_bee, 'host'), (v_room, v_partner, 'speaker');
    -- Tell the waiter which room to enter (their poll / realtime picks this up).
    UPDATE public.comms_roulette_queue
       SET matched_room_id = v_room, matched_at = now()
     WHERE bee_id = v_partner;
    RETURN jsonb_build_object('matched', true, 'room_id', v_room, 'livekit_room', v_lk, 'host', true);
  END IF;

  -- No partner — wait.
  INSERT INTO public.comms_roulette_queue (bee_id) VALUES (v_bee);
  RETURN jsonb_build_object('matched', false, 'waiting', true);
END; $fn$;

-- ── RPC — poll: has the waiter been matched yet? ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.comms_roulette_poll()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
DECLARE v_bee uuid := auth.uid(); v_room uuid; v_lk text; v_status text;
BEGIN
  IF v_bee IS NULL THEN RAISE EXCEPTION 'auth required' USING errcode='28000'; END IF;
  SELECT matched_room_id INTO v_room FROM public.comms_roulette_queue WHERE bee_id = v_bee;
  IF v_room IS NULL THEN
    -- Either not enqueued at all, or enqueued and still waiting.
    IF EXISTS (SELECT 1 FROM public.comms_roulette_queue WHERE bee_id = v_bee) THEN
      RETURN jsonb_build_object('matched', false, 'waiting', true);
    END IF;
    RETURN jsonb_build_object('matched', false, 'waiting', false);
  END IF;
  SELECT livekit_room, status INTO v_lk, v_status FROM public.comms_rooms WHERE id = v_room;
  IF v_lk IS NULL OR v_status <> 'live' THEN
    -- The room ended before the waiter arrived (partner bailed). Clear + report gone.
    DELETE FROM public.comms_roulette_queue WHERE bee_id = v_bee;
    RETURN jsonb_build_object('matched', false, 'waiting', false, 'ended', true);
  END IF;
  -- Consume the match: one-shot, so a reload does not re-enter a stale pairing.
  DELETE FROM public.comms_roulette_queue WHERE bee_id = v_bee;
  RETURN jsonb_build_object('matched', true, 'room_id', v_room, 'livekit_room', v_lk, 'host', false);
END; $fn$;

-- ── RPC — dequeue: leave the queue while waiting ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.comms_roulette_dequeue()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
DECLARE v_bee uuid := auth.uid();
BEGIN
  IF v_bee IS NULL THEN RAISE EXCEPTION 'auth required' USING errcode='28000'; END IF;
  -- Only remove an UNMATCHED row; a matched row is left for poll/leave to resolve.
  DELETE FROM public.comms_roulette_queue WHERE bee_id = v_bee AND matched_room_id IS NULL;
  RETURN jsonb_build_object('dequeued', true);
END; $fn$;

-- ── RPC — list live public spaces + head counts (discovery) ──────────────────────
CREATE OR REPLACE FUNCTION public.comms_rooms_list_spaces()
RETURNS TABLE (
  room_id           uuid,
  title             text,
  host_bee_id       uuid,
  participant_count integer,
  started_at        timestamptz
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $fn$
  SELECT r.id, r.title, r.host_bee_id,
         (SELECT count(*)::int FROM public.comms_room_participants p
           WHERE p.room_id = r.id AND p.left_at IS NULL) AS participant_count,
         r.started_at
    FROM public.comms_rooms r
   WHERE r.kind = 'space' AND r.is_public AND r.status = 'live'
   ORDER BY r.started_at DESC NULLS LAST;
$fn$;

-- ── RLS — read-only; every write is via the SECURITY DEFINER RPCs above ──────────
ALTER TABLE public.comms_roulette_queue ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS comms_roulette_queue_self_read ON public.comms_roulette_queue;
CREATE POLICY comms_roulette_queue_self_read ON public.comms_roulette_queue
  FOR SELECT USING (bee_id = auth.uid());

-- ── GRANTS — revoke by NAME, then grant only what the web surface calls ──────────
REVOKE ALL ON public.comms_roulette_queue FROM anon;
REVOKE ALL ON public.comms_roulette_queue FROM authenticated;
GRANT SELECT ON public.comms_roulette_queue TO authenticated;

REVOKE EXECUTE ON FUNCTION public.comms_roulette_enqueue()      FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.comms_roulette_poll()         FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.comms_roulette_dequeue()      FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.comms_rooms_list_spaces()     FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_roulette_enqueue()      TO authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_roulette_poll()         TO authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_roulette_dequeue()      TO authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_rooms_list_spaces()     TO authenticated;

-- ── REALTIME — the waiter subscribes to its own queue row for the match UPDATE ───
ALTER TABLE public.comms_roulette_queue REPLICA IDENTITY FULL;
DO $rt$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='comms_roulette_queue'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.comms_roulette_queue';
  END IF;
END
$rt$;

COMMIT;
