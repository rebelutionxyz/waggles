-- ============================================================================
-- WAGGLES WEB PUSH — browser push subscriptions (WEBPUSH1)
--
-- PROPOSE-ONLY. NOT APPLIED. The owner applies this in the fork SQL editor.
-- Rollback: supabase/migrations/_drafts/20261126120000_waggles_web_push_rollback.sql
--
-- WHY A NEW TABLE: bee_push_tokens (20260929003000_waggles_push) holds Expo
-- push tokens keyed on a single token string. A Web Push subscription is an
-- endpoint plus two keys (p256dh, auth), so it cannot be stored there without
-- a schema change to a table the native app already depends on. This table is
-- separate and touches nothing the native path reads.
--
-- CONTENT-BLIND: stores endpoint and keys only. No message content.
-- Sender side: supabase/functions/push-notify (code only; LEAD/owner deploys).
-- ============================================================================

BEGIN;

DO $preflight$
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'WAGGLES_WEBPUSH preflight: public.profiles missing (apply messaging v0.1 first)';
  END IF;
END
$preflight$;

-- ── TABLE ───────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.bee_web_push_subscriptions (
  endpoint     text        PRIMARY KEY,                                   -- one row per browser subscription
  bee_id       uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  p256dh       text        NOT NULL,
  auth_secret  text        NOT NULL,                                      -- PushSubscription "auth" key
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bee_web_push_subscriptions_bee_idx
  ON public.bee_web_push_subscriptions (bee_id);

-- ── RLS: a bee sees only its OWN subscriptions; the edge function reads via service role ──
ALTER TABLE public.bee_web_push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "bee_web_push_subscriptions_select_own" ON public.bee_web_push_subscriptions;
CREATE POLICY "bee_web_push_subscriptions_select_own" ON public.bee_web_push_subscriptions
  FOR SELECT TO authenticated USING (bee_id = auth.uid());

-- Writes happen only through the SECURITY DEFINER RPCs below.

-- ── RPCs (user-callable; SECURITY DEFINER; auth.uid() is the owner) ───────────────
CREATE OR REPLACE FUNCTION public.comms_web_push_subscribe(p_endpoint text, p_p256dh text, p_auth_secret text)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  insert into public.bee_web_push_subscriptions (endpoint, bee_id, p256dh, auth_secret, updated_at)
  select p_endpoint, auth.uid(), p_p256dh, p_auth_secret, now()
  where auth.uid() is not null
    and p_endpoint is not null and length(p_endpoint) > 0
    and p_p256dh is not null and length(p_p256dh) > 0
    and p_auth_secret is not null and length(p_auth_secret) > 0
  on conflict (endpoint) do update
    set bee_id = auth.uid(),
        p256dh = excluded.p256dh,
        auth_secret = excluded.auth_secret,
        updated_at = now();
$function$;

CREATE OR REPLACE FUNCTION public.comms_web_push_unsubscribe(p_endpoint text)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  delete from public.bee_web_push_subscriptions where endpoint = p_endpoint and bee_id = auth.uid();
$function$;

-- ── GRANTS — revoke by NAMED role (not PUBLIC), then grant minimum to authenticated ──
REVOKE ALL ON public.bee_web_push_subscriptions FROM anon;
REVOKE ALL ON public.bee_web_push_subscriptions FROM authenticated;
GRANT  SELECT ON public.bee_web_push_subscriptions TO authenticated;

REVOKE EXECUTE ON FUNCTION public.comms_web_push_subscribe(text, text, text) FROM public, anon;
REVOKE EXECUTE ON FUNCTION public.comms_web_push_unsubscribe(text)           FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.comms_web_push_subscribe(text, text, text) TO authenticated;
GRANT  EXECUTE ON FUNCTION public.comms_web_push_unsubscribe(text)           TO authenticated;

COMMIT;

-- END WAGGLES WEB PUSH
