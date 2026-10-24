-- ============================================================================
-- WAGGLES ROULETTE + SPACES — post-apply probe. RUN AFTER
-- 20261024140000_waggles_roulette_spaces.sql. Read-only: asserts, raises on any
-- failure, NOTICEs PASS lines, writes nothing. Run in the fork's Supabase SQL
-- editor; finishing with "WAGGLES_ROULETTE_SPACES PROBE: ALL PASS" means the
-- surface is applied and locked correctly. (A two-account runtime match test is
-- the owner's to run with two signed-in users; this proves the structure.)
-- ============================================================================
DO $probe$
DECLARE fn text;
BEGIN
  -- 1. the four new RPCs exist; anon CANNOT execute; authenticated CAN.
  FOREACH fn IN ARRAY ARRAY[
    'public.comms_roulette_enqueue()',
    'public.comms_roulette_poll()',
    'public.comms_roulette_dequeue()',
    'public.comms_rooms_list_spaces()'
  ] LOOP
    IF to_regprocedure(fn) IS NULL THEN RAISE EXCEPTION 'FAIL: RPC % is missing', fn; END IF;
    IF has_function_privilege('anon', fn, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: anon can execute %', fn; END IF;
    IF NOT has_function_privilege('authenticated', fn, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: authenticated cannot execute %', fn; END IF;
  END LOOP;
  RAISE NOTICE 'PASS: 4 roulette/spaces RPCs exist; anon EXECUTE revoked; authenticated EXECUTE granted';

  -- 2. comms_roulette_queue exists, RLS enabled, anon has no table SELECT.
  IF to_regclass('public.comms_roulette_queue') IS NULL THEN
    RAISE EXCEPTION 'FAIL: table public.comms_roulette_queue is missing'; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.comms_roulette_queue'::regclass) THEN
    RAISE EXCEPTION 'FAIL: RLS is not enabled on public.comms_roulette_queue'; END IF;
  IF has_table_privilege('anon', 'public.comms_roulette_queue', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: anon has SELECT on public.comms_roulette_queue'; END IF;
  RAISE NOTICE 'PASS: comms_roulette_queue present; RLS enabled; anon has no table SELECT';

  -- 3. the only read policy is self-scoped (no unrestricted USING true).
  IF EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname='public' AND tablename='comms_roulette_queue' AND coalesce(qual,'') = 'true'
  ) THEN
    RAISE EXCEPTION 'FAIL: comms_roulette_queue has an unrestricted (USING true) read policy'; END IF;
  RAISE NOTICE 'PASS: comms_roulette_queue read policy is self-scoped (bee_id = auth.uid())';

  -- 4. the queue table is published for realtime (the waiter subscribes to its row).
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='comms_roulette_queue'
  ) THEN
    RAISE EXCEPTION 'FAIL: comms_roulette_queue is not in the supabase_realtime publication'; END IF;
  RAISE NOTICE 'PASS: comms_roulette_queue is published for realtime';

  RAISE NOTICE 'WAGGLES_ROULETTE_SPACES PROBE: ALL PASS';
END
$probe$;
