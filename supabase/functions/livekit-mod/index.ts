// ============================================================================
// WAGGLES fork — livekit-mod edge function (WAGGLES_MOD1, 2026-10-24).
//
// Server-side live MUTE / UNMUTE / KICK for a Waggles call/space/roulette room.
// Closes WAGGLES_PARITY v1 gap 3 (TALK_CALL_EDGE1) for the fork. Talk's livekit-mod
// is NOT mirrored — it is constellation-coupled; this is the fork's own, keyed to
// the Waggles HOST-FLAG model. The authorization decision lives in SQL
// (comms_room_mod_authorize, called AS THE CALLER so auth.uid() is enforced); this
// function is thin and only touches the LiveKit server API with the project secrets.
//
// DEPLOY IS OWNER-GATED (DEPLOY AMENDMENT): ships to the FORK project
// fzmuobbboknhvpkqetxn, never the constellation. Reads only this project's own env:
//   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET,
//   SUPABASE_URL, SUPABASE_ANON_KEY  (service role is NOT needed — the RPC is SECURITY
//   DEFINER and authorizes the caller itself).
//
// Request (POST, JSON): { room_id: uuid, target_bee_id: uuid, action: "mute"|"unmute"|"kick" }
// Response: { ok: true, action } or { error } with an HTTP status.
// ============================================================================

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { RoomServiceClient, TrackType } from "npm:livekit-server-sdk@2.15.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const LK_KEY = Deno.env.get("LIVEKIT_API_KEY")?.trim();
const LK_SECRET = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
const LK_URL = Deno.env.get("LIVEKIT_URL")?.trim();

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

/** RoomServiceClient needs the HTTP(S) host, but LK_URL is the ws(s):// client URL. */
function httpHost(wsUrl: string): string {
  return wsUrl.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
}

/** Map a raised Postgres error from the authz RPC to an HTTP status. */
function statusFor(message: string): number {
  const m = message.toLowerCase();
  if (m.includes("auth required")) return 401;
  if (m.includes("only the room host") || m.includes("cannot moderate")) return 403;
  if (m.includes("room not found")) return 404;
  if (m.includes("room has ended")) return 409;
  if (m.includes("not an active participant")) return 404;
  if (m.includes("action must be")) return 400;
  return 400;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!LK_KEY || !LK_SECRET || !LK_URL) {
      return json(
        { error: "LiveKit not configured. Set LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL." },
        503,
      );
    }
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader) return json({ error: "missing authorization" }, 401);

    const { room_id, target_bee_id, action } = await req.json().catch(() => ({}));
    if (!room_id || !target_bee_id || !action) {
      return json({ error: "room_id, target_bee_id and action are required" }, 400);
    }

    // 1) Authorize AS THE CALLER — the SECURITY DEFINER RPC enforces host-only and
    //    returns the LiveKit room + target identity (and marks a kick target left).
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: authz, error: aErr } = await userClient.rpc("comms_room_mod_authorize", {
      p_room_id: room_id,
      p_target_bee: target_bee_id,
      p_action: action,
    });
    if (aErr) return json({ error: aErr.message }, statusFor(aErr.message));
    const a = authz as { livekit_room?: string; target_identity?: string; action?: string } | null;
    if (!a?.livekit_room || !a.target_identity) {
      return json({ error: "authorization did not return a room" }, 403);
    }

    // 2) Act on the LiveKit server.
    const svc = new RoomServiceClient(httpHost(LK_URL), LK_KEY, LK_SECRET);

    if (action === "kick") {
      await svc.removeParticipant(a.livekit_room, a.target_identity);
      return json({ ok: true, action: "kick" });
    }

    // mute / unmute: flip every AUDIO track the target publishes.
    const muted = action === "mute";
    const parts = await svc.listParticipants(a.livekit_room);
    const target = parts.find((p) => p.identity === a.target_identity);
    if (!target) {
      // Not connected to LiveKit (never joined media / already gone) — authz passed,
      // so report success: there is nothing to mute.
      return json({ ok: true, action, note: "target not connected to media" });
    }
    const audioTracks = (target.tracks ?? []).filter((t) => t.type === TrackType.AUDIO);
    for (const t of audioTracks) {
      await svc.mutePublishedTrack(a.livekit_room, a.target_identity, t.sid, muted);
    }
    return json({ ok: true, action, tracks: audioTracks.length });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
