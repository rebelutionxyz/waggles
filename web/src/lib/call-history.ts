/* ============================================================
   WAGGLES TOOLBAR (ported from TALK_TOOLBAR1) - the Calls tab's history.

   Built ONLY from rows that exist on the Waggles fork backend:
     - `comms_room_participants` joined to `comms_rooms` (kind='call') for call rooms this bee took part
       in: OUTGOING when the bee hosted the room, INCOMING otherwise.

   MISSED calls are NOT shown. TALK derives them from `notifications` (`call_incoming`), and the fork has
   no notifications table (WAGGLES_WEBCALLS1: the ring is comms_rooms realtime instead). So this list is
   outgoing + incoming only.

   Best-effort: a failed read degrades to an empty list (the tab shows its empty state), never an error.
   LIVE ONLY, like calls.ts.
   ============================================================ */

import { DATA_SOURCE } from '@/lib/data/provider';
import { getBrowserClient } from '@/lib/supabase/client';

export interface CallHistoryEntry {
  roomId: string;
  conversationId: string | null;
  direction: 'outgoing' | 'incoming';
  video: boolean;
  at: string;
}

export async function listCallHistory(myBeeId: string | null): Promise<CallHistoryEntry[]> {
  if (DATA_SOURCE !== 'live' || !myBeeId) return [];
  const { data, error } = await getBrowserClient()
    .from('comms_room_participants')
    .select('room_id, joined_at, comms_rooms!inner(kind, conversation_id, title, host_bee_id)')
    .eq('bee_id', myBeeId)
    .eq('comms_rooms.kind', 'call')
    .order('joined_at', { ascending: false })
    .limit(50);
  if (error) return [];

  const out: CallHistoryEntry[] = [];
  for (const row of (data ?? []) as {
    room_id: string;
    joined_at: string;
    comms_rooms: unknown;
  }[]) {
    const r = (Array.isArray(row.comms_rooms) ? row.comms_rooms[0] : row.comms_rooms) as {
      conversation_id?: string | null;
      title?: string | null;
      host_bee_id?: string | null;
    } | null;
    out.push({
      roomId: row.room_id,
      conversationId: r?.conversation_id ?? null,
      direction: r?.host_bee_id === myBeeId ? 'outgoing' : 'incoming',
      // createCallRoom stores the mode ('video' | 'audio') in the room title (same as TALK).
      video: r?.title !== 'audio',
      at: row.joined_at,
    });
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 50);
}
