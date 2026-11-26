// ============================================================================
// WAGGLES fork — push-notify edge function.
//
// WAGGLES_PUSH1 (2026-09-29). NATIVE counterpart of TheMANUAL.tech's
// push-send-message. Native devices use the Expo push service.
//
// WEBPUSH1 (2026-11-26). Browser counterpart: also sends Web Push (VAPID) to
// every subscription in bee_web_push_subscriptions for the other participants.
// Same transport as TheMANUAL.tech's push-send-message (npm:web-push).
// The web path needs the migration _drafts/20261126120000_waggles_web_push.sql
// applied first; until then bee_web_push_subscriptions does not exist and the
// web query returns an error that is treated as "no web subscriptions".
//
// CONTENT-BLIND BY CONSTRUCTION: comms_send enforces is_encrypted=true, so this
// function never has plaintext. Expo payload: generic "New message". Web payload:
// "New message from @handle" and the conversation id (routing only). No body.
//
// CLIENT-INVOKED, fire-and-forget, right after a successful comms_send
// (src/lib/push.ts → notifyNewMessage for native; web/src/lib/data → web path),
// NOT a DB trigger.
//
// DEPLOY IS OWNER/LEAD-GATED. Ships to the FORK project, not the constellation.
// Secrets (set by the owner, never read by code or agents):
//   VAPID_PUBLIC_KEY   — the public half; also NEXT_PUBLIC_VAPID_PUBLIC_KEY in web/
//   VAPID_PRIVATE_KEY  — the private half; edge secret only
//   VAPID_SUBJECT      — mailto: or https: contact URI required by web-push
// If VAPID_* are unset the web path is skipped; the Expo path is unaffected.
// ============================================================================

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const VAPID_PUBLIC = (Deno.env.get("VAPID_PUBLIC_KEY") ?? "").trim();
const VAPID_PRIVATE = (Deno.env.get("VAPID_PRIVATE_KEY") ?? "").trim();
const VAPID_SUBJECT = (Deno.env.get("VAPID_SUBJECT") ?? "").trim();

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader) return json({ error: "missing authorization" }, 401);
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: uErr } = await userClient.auth.getUser();
    if (uErr || !user) return json({ error: "invalid token" }, 401);
    const senderId = user.id;

    const { conversation_id, message_id } = await req.json().catch(() => ({}));
    if (!conversation_id || !message_id) {
      return json({ error: "conversation_id and message_id required" }, 400);
    }

    const svc = createClient(SUPABASE_URL, SERVICE_KEY);

    // The message must be real, in this conversation, and actually the caller's —
    // otherwise a bare token + arbitrary ids lets anyone ping a room.
    const { data: msg } = await svc
      .from("comms_messages")
      .select("id, sender_bee_id")
      .eq("id", message_id)
      .eq("conversation_id", conversation_id)
      .maybeSingle();
    if (!msg || msg.sender_bee_id !== senderId) return json({ ok: true, sent: 0 });

    // Every OTHER participant of the conversation.
    const { data: parts } = await svc
      .from("comms_participants")
      .select("bee_id")
      .eq("conversation_id", conversation_id)
      .neq("bee_id", senderId);
    const beeIds = (parts ?? []).map((p: { bee_id: string }) => p.bee_id);
    if (!beeIds.length) return json({ ok: true, sent: 0 });

    // Native (Expo) tokens.
    const { data: toks } = await svc
      .from("bee_push_tokens")
      .select("token")
      .in("bee_id", beeIds);
    const tokens = (toks ?? []).map((t: { token: string }) => t.token);

    // Browser (Web Push) subscriptions. Errors here (table not yet applied) mean
    // "none", so the native path is never blocked by the web migration.
    const { data: webSubs, error: webErr } = await svc
      .from("bee_web_push_subscriptions")
      .select("endpoint, p256dh, auth_secret")
      .in("bee_id", beeIds);
    const subs = webErr ? [] : (webSubs ?? []);

    if (!tokens.length && !subs.length) return json({ ok: true, sent: 0 });

    let sent = 0;

    // ── Expo (native) ────────────────────────────────────────────────────────
    if (tokens.length) {
      // Content-blind payload: generic text; the conversation id is the only datum,
      // used solely for the deep-link on tap.
      const messages = tokens.map((to) => ({
        to,
        title: "Waggles",
        body: "New message",
        sound: "default",
        channelId: "messages",
        data: { conversation_id },
      }));

      const resp = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Accept-Encoding": "gzip, deflate",
        },
        body: JSON.stringify(messages),
      });
      const result = await resp.json().catch(() => ({}));

      // Expo returns a per-message ticket array; a DeviceNotRegistered error means
      // the token is dead — delete it so the table self-heals.
      const tickets: Array<{ status?: string; details?: { error?: string } }> =
        Array.isArray(result?.data) ? result.data : [];
      const stale: string[] = [];
      tickets.forEach((tk, i) => {
        if (tk?.status === "error" && tk?.details?.error === "DeviceNotRegistered") {
          stale.push(tokens[i]);
        }
      });
      if (stale.length) {
        await svc.from("bee_push_tokens").delete().in("token", stale);
      }

      sent += tickets.filter((tk) => tk?.status === "ok").length || tokens.length;
    }

    // ── Web Push (browser) ───────────────────────────────────────────────────
    if (subs.length && VAPID_PUBLIC && VAPID_PRIVATE && VAPID_SUBJECT) {
      webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

      // Sender handle only — never content. Falls back to a generic word.
      const { data: sender } = await svc
        .from("profiles")
        .select("handle")
        .eq("id", senderId)
        .maybeSingle();
      const who = sender?.handle ? `@${sender.handle}` : "someone";
      const payload = JSON.stringify({
        title: "Waggles",
        body: `New message from ${who}`,
        conversation_id,
      });

      const stale: string[] = [];
      await Promise.all(
        subs.map(async (s: { endpoint: string; p256dh: string; auth_secret: string }) => {
          try {
            await webpush.sendNotification(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth_secret } },
              payload,
            );
            sent++;
          } catch (e) {
            const code = (e as { statusCode?: number })?.statusCode;
            if (code === 404 || code === 410) stale.push(s.endpoint);
          }
        }),
      );
      if (stale.length) {
        await svc.from("bee_web_push_subscriptions").delete().in("endpoint", stale);
      }
    }

    return json({ ok: true, sent });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
