-- ============================================================================
-- WAGGLES ROOM MODERATION — post-apply probe. RUN AFTER
-- 20261024150000_waggles_room_moderation.sql. Read-only: asserts, raises on any
-- failure, NOTICEs PASS lines, writes nothing. Finishing with
-- "WAGGLES_ROOM_MODERATION PROBE: ALL PASS" means the authz RPC is present and
-- locked. (The live mute/kick against LiveKit is the owner's two-account runtime
-- test with the deployed edge function; this proves the SQL authz surface.)
-- ============================================================================
DO $probe$
DECLARE fn text := 'public.comms_room_mod_authorize(uuid,uuid,text)';
BEGIN
  IF to_regprocedure(fn) IS NULL THEN RAISE EXCEPTION 'FAIL: RPC % is missing', fn; END IF;
  IF has_function_privilege('anon', fn, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: anon can execute %', fn; END IF;
  IF NOT has_function_privilege('authenticated', fn, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL: authenticated cannot execute %', fn; END IF;
  RAISE NOTICE 'PASS: comms_room_mod_authorize exists; anon EXECUTE revoked; authenticated EXECUTE granted';

  -- SECURITY DEFINER (so it reads host_bee_id past RLS) and search_path pinned.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = fn::regprocedure AND prosecdef
  ) THEN RAISE EXCEPTION 'FAIL: comms_room_mod_authorize is not SECURITY DEFINER'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = fn::regprocedure
      AND array_to_string(coalesce(proconfig,'{}'),',') ILIKE '%search_path=%'
  ) THEN RAISE EXCEPTION 'FAIL: comms_room_mod_authorize has no pinned search_path'; END IF;
  RAISE NOTICE 'PASS: comms_room_mod_authorize is SECURITY DEFINER with a pinned search_path';

  RAISE NOTICE 'WAGGLES_ROOM_MODERATION PROBE: ALL PASS';
END
$probe$;
