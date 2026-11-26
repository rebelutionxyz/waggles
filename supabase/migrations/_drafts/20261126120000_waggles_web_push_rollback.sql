-- ROLLBACK for 20261126120000_waggles_web_push.sql (WEBPUSH1). PROPOSE-ONLY. NOT APPLIED.
-- Drops only what the UP draft creates. The native Expo path (bee_push_tokens) is untouched.

BEGIN;

DROP FUNCTION IF EXISTS public.comms_web_push_unsubscribe(text);
DROP FUNCTION IF EXISTS public.comms_web_push_subscribe(text, text, text);
DROP TABLE IF EXISTS public.bee_web_push_subscriptions;

COMMIT;
