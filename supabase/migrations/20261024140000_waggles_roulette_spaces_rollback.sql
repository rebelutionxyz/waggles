-- ============================================================================
-- ROLLBACK for 20261024140000_waggles_roulette_spaces.sql  (WAGGLES_ROOMS1)
--
-- Written FIRST, per the migration amendment. Reverses the roulette-matchmaking
-- + public-spaces-listing surface to the exact prior state: BEFORE this pass the
-- fork had comms_rooms (kind allows 'roulette') + comms_room_create (which REJECTS
-- roulette) but NO roulette queue, NO roulette/match RPCs, and NO list-spaces RPC.
--
-- This drops ONLY what the forward migration adds. It does NOT touch comms_rooms,
-- comms_room_participants, comms_call_keys, or comms_room_create — those predate
-- this pass (WAGGLES_FORK_DB1 / WAGGLES_ROOMLIFECYCLE1) and must survive a rollback.
--
-- APPLY: paste into the fork Supabase SQL editor (project fzmuobbboknhvpkqetxn).
-- Wrapped in one BEGIN/COMMIT; any failure rolls the whole thing back.
-- ============================================================================

BEGIN;

-- Realtime: drop the queue table from the publication (ignore if absent).
DO $rb$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public' AND tablename = 'comms_roulette_queue'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime DROP TABLE public.comms_roulette_queue';
  END IF;
END
$rb$;

-- RPCs added by the forward migration.
DROP FUNCTION IF EXISTS public.comms_roulette_enqueue();
DROP FUNCTION IF EXISTS public.comms_roulette_poll();
DROP FUNCTION IF EXISTS public.comms_roulette_dequeue();
DROP FUNCTION IF EXISTS public.comms_rooms_list_spaces();

-- The queue table (its RLS policy + grants drop with it).
DROP TABLE IF EXISTS public.comms_roulette_queue;

COMMIT;
