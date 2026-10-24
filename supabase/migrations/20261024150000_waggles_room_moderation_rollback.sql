-- ============================================================================
-- ROLLBACK for 20261024150000_waggles_room_moderation.sql  (WAGGLES_MOD1)
--
-- Written FIRST, per the migration amendment. Drops ONLY the moderation
-- authorization RPC this pass adds. Touches nothing else — comms_rooms,
-- comms_room_participants and the calls/roulette surface predate this pass
-- and must survive a rollback. (The livekit-mod edge function is removed by
-- the owner with `supabase functions delete livekit-mod`; a SQL rollback
-- cannot reach an edge function.)
--
-- APPLY: paste into the fork Supabase SQL editor (project fzmuobbboknhvpkqetxn).
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.comms_room_mod_authorize(uuid, uuid, text);

COMMIT;
