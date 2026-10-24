/* ============================================================
   Waggles web — Rooms + Roulette data layer (WAGGLES_ROOMS1, 2026-10-24).

   The client backbone for WAGGLES_PARITY v1 gap 1 (Rooms + Roulette), wired to
   the schema in supabase/migrations/20261024140000_waggles_roulette_spaces.sql:
     - PUBLIC SPACES: discover live public rooms (comms_rooms_list_spaces) and
       open one (comms_room_create kind='space', is_public).
     - ROULETTE: enqueue to match an oldest waiting stranger, or wait; the waiter
       learns its match via realtime on its own comms_roulette_queue row (poll is
       the fallback). Leave with dequeue.

   Same idioms as lib/calls.ts: getBrowserClient(), direct RPCs, LIVE_ONLY off a
   live backend. This module does NOT enter the E2EE media room itself — that is
   the CallProvider's job (see WAGGLES_ROOMS1-Q: the conversationless host-seal
   path is the gating E2EE leg). It returns the matched/opened room id + livekit
   name for the caller to hand to the call layer.
   ============================================================ */

import { DATA_SOURCE } from '@/lib/data/provider';
import { getBrowserClient } from '@/lib/supabase/client';

const LIVE_ONLY = 'Rooms are only available on the live deployment.';

function req() {
  return getBrowserClient();
}

export interface PublicSpace {
  roomId: string;
  title: string | null;
  hostBeeId: string | null;
  participantCount: number;
  startedAt: string | null;
}

export interface RouletteResult {
  matched: boolean;
  waiting?: boolean;
  ended?: boolean;
  roomId?: string;
  livekitRoom?: string;
  /** true when THIS bee hosts the matched room (it seals the call key). */
  host?: boolean;
}

/** Discover live public spaces with head counts (most recent first). */
export async function listPublicSpaces(): Promise<PublicSpace[]> {
  if (DATA_SOURCE !== 'live') return [];
  const { data, error } = await req().rpc('comms_rooms_list_spaces');
  if (error) throw error;
  const rows = (data ?? []) as Array<{
    room_id: string;
    title: string | null;
    host_bee_id: string | null;
    participant_count: number | null;
    started_at: string | null;
  }>;
  return rows.map((r) => ({
    roomId: r.room_id,
    title: r.title,
    hostBeeId: r.host_bee_id,
    participantCount: r.participant_count ?? 0,
    startedAt: r.started_at,
  }));
}

/** Open a new public space I host. Returns its room id + livekit room name. */
export async function createSpace(title: string): Promise<{ roomId: string; livekitRoom: string }> {
  if (DATA_SOURCE !== 'live') throw new Error(LIVE_ONLY);
  const clean = title.trim();
  const { data, error } = await req().rpc('comms_room_create', {
    p_kind: 'space',
    p_conversation_id: null,
    p_atom_id: null,
    p_title: clean || null,
    p_is_public: true,
    p_max: null,
  });
  if (error) throw error;
  const r = data as { room_id?: string; livekit_room?: string } | null;
  if (!r?.room_id || !r.livekit_room) throw new Error('comms_room_create returned no room.');
  return { roomId: r.room_id, livekitRoom: r.livekit_room };
}

/** Join the roulette queue: either match a waiting stranger now (matched:true,
 *  host:true, a fresh roulette room) or wait (matched:false, waiting:true). */
export async function rouletteEnqueue(): Promise<RouletteResult> {
  if (DATA_SOURCE !== 'live') throw new Error(LIVE_ONLY);
  const { data, error } = await req().rpc('comms_roulette_enqueue');
  if (error) throw error;
  const r = (data ?? {}) as {
    matched?: boolean;
    waiting?: boolean;
    room_id?: string;
    livekit_room?: string;
    host?: boolean;
  };
  return {
    matched: !!r.matched,
    waiting: !!r.waiting,
    roomId: r.room_id,
    livekitRoom: r.livekit_room,
    host: !!r.host,
  };
}

/** Poll whether the waiter has been matched into a room yet (realtime is the
 *  primary signal; this is the fallback / match-consume). */
export async function roulettePoll(): Promise<RouletteResult> {
  if (DATA_SOURCE !== 'live') return { matched: false, waiting: false };
  const { data, error } = await req().rpc('comms_roulette_poll');
  if (error) throw error;
  const r = (data ?? {}) as {
    matched?: boolean;
    waiting?: boolean;
    ended?: boolean;
    room_id?: string;
    livekit_room?: string;
    host?: boolean;
  };
  return {
    matched: !!r.matched,
    waiting: !!r.waiting,
    ended: !!r.ended,
    roomId: r.room_id,
    livekitRoom: r.livekit_room,
    host: !!r.host,
  };
}

/** Leave the roulette queue while still waiting (a matched row is left for
 *  poll / the room's own leave to resolve). */
export async function rouletteDequeue(): Promise<void> {
  if (DATA_SOURCE !== 'live') return;
  await req().rpc('comms_roulette_dequeue').then(() => {}, () => {});
}

/** Subscribe to MY roulette queue row so a match arrives without polling. Calls
 *  `onMatched` once a matched_room_id appears on my row. Returns an unsubscribe.
 *  RLS scopes the row to me (bee_id = auth.uid()), so the filter is belt-and-braces. */
export function subscribeRouletteMatch(myBeeId: string, onMatched: () => void): { close: () => void } {
  if (DATA_SOURCE !== 'live') return { close: () => {} };
  const client = getBrowserClient();
  const channel = client
    .channel(`roulette:${myBeeId}`)
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'comms_roulette_queue',
        filter: `bee_id=eq.${myBeeId}`,
      },
      (payload) => {
        const matched = (payload.new as { matched_room_id?: string | null } | null)?.matched_room_id;
        if (matched) onMatched();
      },
    )
    .subscribe();
  return {
    close: () => {
      client.removeChannel(channel);
    },
  };
}
