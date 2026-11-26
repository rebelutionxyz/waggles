/* ============================================================
   REBELUTION.talk - the LIVE implementation of `TalkData`.

   Reads the SAME rows the in-Manual messenger uses - `comms_conversations`,
   `comms_participants` (joined to `bees` for handle/name), `comms_messages` -
   through the SAME `TalkData` interface the mock impl fulfils. ZERO new
   tables (TALK_CONCEPT v0.1). RLS decides who can see what; this file adds no
   visibility guard of its own.

   E2E HONESTY (HARD LAW - do not soften this): `comms_messages.body` is
   ciphertext for any `is_encrypted` row. TALK_E2E1 ported the Manual's real
   device-key/unwrap client (`lib/e2ee.ts`) - see the header comment there for
   the full model. This file NEVER introduces a plaintext path or a weaker key
   flow than the Manual's messenger: every write goes through the SAME
   `comms_send` RPC the Manual calls (`lib/comms.ts:sendEncrypted`), never a
   raw table insert, and a message this device cannot decrypt is reported
   honestly (`undecryptable` or `keyPending` - see contract.ts for why those
   are two different things) rather than guessed or silently dropped.
   ============================================================ */

import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  ActionResult,
  ConversationKind,
  SendResult,
  StartDirectResult,
  TalkConversation,
  TalkData,
  TalkFilter,
  TalkFollow,
  TalkMediaKind,
  TalkMediaPayload,
  TalkMessage,
  TalkOutgoingFile,
  TalkParticipant,
  TalkPin,
} from '@/lib/contract';
import { canAuthenticate, getClient } from '@/lib/supabase/client';
import {
  decryptBodyAnyEpoch,
  decryptBytes,
  encryptBody,
  encryptBytes,
  establishConversationKey,
  getConversationKey,
  getConversationKeyring,
  getHeldHighestEpoch,
  isEncryptedBody,
  resealConversationKey,
  rotateConversationKey,
} from '@/lib/e2ee';
import { decryptAnyEpoch, newestKey, shouldRotate } from '@/lib/keyEpochCore';

/**
 * TALK_MEDIA1: TALK's OWN storage bucket, proposed (not applied - see
 * db/proposed/) as `talk-media`, never `creator-media` - same "keep deploys
 * independent" reasoning TALK_E2E1's header comment gives for verbatim-
 * copying e2ee.ts rather than importing it cross-repo. Every object under
 * this bucket is CIPHERTEXT (encryptBytes output) - the bucket's own
 * allowlist is `application/octet-stream` ONLY, so unlike the Manual's
 * `creator-media` (whose allowlist has no octet-stream entry, forcing voice
 * notes to lie about their mime type as a workaround), nothing here needs to
 * disguise itself as a real media type. The true mime rides inside the
 * encrypted pointer (`TalkMediaPayload.mime`) for playback either way.
 */
const TALK_MEDIA_BUCKET = 'talk-media';
const TALK_MEDIA_UPLOAD_TYPE = 'application/octet-stream';

/**
 * TALK_STUDIOSAVE1: the SAME bucket TheMANUAL.tech's own Creator Studio
 * library uses (`src/lib/media.ts`'s `MEDIA_BUCKET` there) - deliberately
 * NOT `talk-media` (that bucket holds only ciphertext, per the header
 * comment above). A saved file is the Bee's own plaintext copy in the same
 * per-Bee `library/{bee_id}/*` shelf every Astra's Studio picker already
 * reads from - no new bucket, matching the dispatch's own instruction.
 */

/** Minimal mime->extension map for a saved Studio copy's storage path -
    mirrors TheMANUAL.tech's media.ts `extFor`, scoped to the mime types
    TALK's own media kinds actually produce (see TalkMediaKind). */
function extForStudioMime(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/webm': 'weba',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
  };
  return map[mime] ?? 'bin';
}

function parseMediaPayload(body: string): TalkMediaPayload | null {
  try {
    const p = JSON.parse(body) as Partial<TalkMediaPayload>;
    if (
      typeof p.url === 'string' &&
      /^https?:\/\//i.test(p.url) &&
      typeof p.mime === 'string' &&
      (p.kind === 'image' || p.kind === 'video' || p.kind === 'audio' || p.kind === 'document')
    ) {
      return {
        url: p.url,
        kind: p.kind,
        name: typeof p.name === 'string' ? p.name : 'attachment',
        mime: p.mime,
        dur: typeof p.dur === 'number' && Number.isFinite(p.dur) ? p.dur : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Shared by sendMedia/sendVoice: seal bytes, upload ciphertext, seal+send the pointer. */
async function sendSealedMedia(
  client: SupabaseClient,
  myId: string,
  conversationId: string,
  bytes: Uint8Array,
  media: Omit<TalkMediaPayload, 'url'>,
): Promise<SendResult> {
  const ck = await getSendKey(client, myId, conversationId);
  if (!ck) {
    return {
      ok: false,
      reason:
        'Encryption is still linking this device - open this chat in the Manual messenger ' +
        'once, then try again here.',
    };
  }
  const sealed = await encryptBytes(ck, bytes);
  const cipherBlob = new Blob([sealed.slice().buffer as ArrayBuffer], { type: TALK_MEDIA_UPLOAD_TYPE });
  const path = `library/${myId}/talk-${crypto.randomUUID()}.bin`;
  const { error: upErr } = await client.storage
    .from(TALK_MEDIA_BUCKET)
    .upload(path, cipherBlob, { contentType: TALK_MEDIA_UPLOAD_TYPE, upsert: false });
  if (upErr) return { ok: false, reason: upErr.message?.trim() || 'Could not upload that file.' };
  const url = client.storage.from(TALK_MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
  const payload: TalkMediaPayload = { ...media, url };
  const enc = await encryptBody(ck, JSON.stringify(payload));
  const { data, error } = await client.rpc('comms_send', {
    p_conversation_id: conversationId,
    p_body: enc,
    p_content_type: 'media',
    p_is_encrypted: true,
    p_reply_to: null,
  });
  if (error) return { ok: false, reason: error.message?.trim() || 'Could not send that file.' };
  const messageId = (data as { message_id?: string } | null)?.message_id ?? '';
  if (messageId) ringMessagePush(client, conversationId, messageId);
  const message: TalkMessage = {
    id: messageId,
    conversationId,
    senderBeeId: myId,
    senderHandle: '', // never rendered for `mine: true` (MessageBubble.tsx)
    body: '',
    undecryptable: false,
    keyPending: false,
    createdAt: new Date().toISOString(),
    mine: true,
    editedAt: null,
    deletedAt: null,
    reactions: [],
    media: payload,
  };
  return { ok: true, message };
}

function db(): SupabaseClient {
  return getClient();
}

// ── WAGGLES_KEYROT1 (parity for TALK_KEYROT1): key rotation on removal / leave ──
// Owner ruling OWNER_RULING_TALK_V1_20261126 2a. A removed member must not be able to
// read anything sent after the removal, so a remaining member's client rotates the
// conversation key. Two triggers: (1) the remover rotates right after removing; (2) the
// server flags `comms_conversations.key_rotation_needed` on removal AND on leave, and
// the NEXT SENDER rotates before sending. The remover also remembers an unfinished
// rotation locally, so it still rotates on its next send if it went offline mid-way.
const ROT_PENDING_LS = 'hc_waggles_rotation_pending';
function readRotationPending(): string[] {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(ROT_PENDING_LS) ?? '[]') as string[];
  } catch {
    return [];
  }
}
function writeRotationPending(ids: string[]): void {
  try {
    globalThis.localStorage?.setItem(ROT_PENDING_LS, JSON.stringify(Array.from(new Set(ids))));
  } catch {
    /* storage unavailable - the server flag still covers this */
  }
}

/** Server-side "rotation owed" flag. Column absent (draft not applied) reads as false. */
async function serverRotationFlag(client: SupabaseClient, conversationId: string): Promise<boolean> {
  const { data, error } = await client
    .from('comms_conversations')
    .select('key_rotation_needed')
    .eq('id', conversationId)
    .maybeSingle();
  if (error) return false;
  return !!(data as { key_rotation_needed?: boolean } | null)?.key_rotation_needed;
}

/** Rotate to the CURRENT participants (call only AFTER the removal/leave has landed). */
async function rotateToCurrentMembers(
  client: SupabaseClient,
  myId: string,
  conversationId: string,
): Promise<boolean> {
  try {
    const { data, error } = await client
      .from('comms_participants')
      .select('bee_id')
      .eq('conversation_id', conversationId);
    if (error) return false;
    const members = ((data ?? []) as { bee_id: string }[]).map((r) => r.bee_id);
    if (!members.includes(myId)) return false;
    await rotateConversationKey(myId, conversationId, members);
    writeRotationPending(readRotationPending().filter((id) => id !== conversationId));
    // the server flag is cleared inside comms_rotate_conversation_key (draft); on the
    // plain-put fallback it stays set and the next send rotates once more (harmless).
    return true;
  } catch {
    return false;
  }
}

/**
 * The key a SENDER must encrypt under: the newest epoch this device holds, after
 * (a) picking up a rotation another member already did, and (b) performing a rotation
 * that a removal/leave left owed. Null = no key on this device yet (never rotates
 * keyless - that would orphan history).
 */
async function getSendKey(
  client: SupabaseClient,
  myId: string,
  conversationId: string,
): Promise<Uint8Array | null> {
  let ring = await getConversationKeyring(myId, conversationId).catch(() => null);
  if (!ring || !ring.size) return null;
  try {
    const held = await getHeldHighestEpoch(myId, conversationId);
    if (held > (newestKey(ring)?.epoch ?? 0)) {
      ring = await getConversationKeyring(myId, conversationId, { fresh: true });
    }
    const owed = shouldRotate({
      serverFlag: await serverRotationFlag(client, conversationId),
      localPending: readRotationPending().includes(conversationId),
      holdsKey: ring.size > 0,
    });
    if (owed && (await rotateToCurrentMembers(client, myId, conversationId))) {
      ring = await getConversationKeyring(myId, conversationId);
    }
  } catch {
    /* rotation is best-effort here: send under the newest key we hold rather than
       block the message; the flag stays set so the next send retries. */
  }
  return newestKey(ring)?.ck ?? null;
}

/** Shared by decryptMediaToObjectUrl/saveMediaToStudio: fetch the ciphertext
    at `media.url` and decrypt it under the conversation key. Throws an
    honest, user-facing message on either failure - never a guess. */
async function decryptMediaBytes(
  client: SupabaseClient,
  myId: string,
  conversationId: string,
  media: TalkMediaPayload,
): Promise<Uint8Array> {
  const ring = await getConversationKeyring(myId, conversationId).catch(() => null);
  if (!ring || !ring.size) throw new Error('Encryption is still linking this device - try again in a moment.');
  const res = await fetch(media.url);
  if (!res.ok) throw new Error(`fetch failed (${res.status})`);
  const sealed = new Uint8Array(await res.arrayBuffer());
  // media may predate a key rotation: open under whichever held epoch fits.
  return (await decryptAnyEpoch(ring, (ck) => decryptBytes(ck, sealed))).value;
}

/**
 * TALK_MSGPUSH1 — off-site alert to the OTHER participants' registered
 * devices, best-effort, mirroring `lib/calls.ts`'s `ringOtherDevices`
 * (`functions.invoke('push-send', …).catch(() => {})`) exactly: a message
 * send must never fail or feel slower because a push notification's
 * network round-trip is slow or the function errors. `push-send-message`
 * is PROPOSED, NOT DEPLOYED this pass (see its own file header) — this
 * call is real client code, ready the moment that function ships; until
 * then `functions.invoke` 404s and the `.catch(() => {})` silently absorbs
 * it, exactly like every other not-yet-deployed edge function this
 * constellation's clients already call ahead of its own deploy.
 */
function ringMessagePush(client: SupabaseClient, conversationId: string, messageId: string): void {
  // WEBPUSH1: the fork's sender is `push-notify` (Expo for native + Web Push for
  // browsers). `push-send-message` is TheMANUAL's name and is not on this project.
  client.functions
    .invoke('push-notify', { body: { conversation_id: conversationId, message_id: messageId } })
    .catch(() => {});
}

function fail(error: { message?: string } | null, fallback: string): never {
  const message = error?.message?.trim();
  throw new Error(message && message.length ? message : fallback);
}

function normKind(k: string): ConversationKind {
  return k === 'group' ? 'group' : 'direct';
}

/** A `bees` embed can come back as an object or a one-item array depending on the FK hint. */
/*
 * The embedded identity row (WAGGLES_F3).
 *
 * `profiles`, NOT `bees`: the fork bundle renames that table on purpose
 * (`profiles` carries no email) and every `bee_id` references
 * `public.profiles(id)`, so that is what PostgREST embeds on. The column is
 * `display_name`, mapped to `name` here so callers are unchanged.
 *
 * WAGGLES_F2 fixed this same break in the native client; the web client had it
 * too and it survived that sweep for the same reason — a PostgREST embed is
 * not a `.from()` call, so neither grep finds it.
 */
function oneProfile(row: unknown): { handle: string; name: string | null } | null {
  const b = Array.isArray(row) ? row[0] : row;
  if (!b || typeof b !== 'object') return null;
  const rec = b as { handle?: string; display_name?: string | null };
  return rec.handle ? { handle: rec.handle, name: rec.display_name ?? null } : null;
}

async function myBeeId(client: SupabaseClient): Promise<string | null> {
  if (!canAuthenticate()) return null;
  const { data } = await client.auth.getSession();
  return data.session?.user.id ?? null;
}

interface ParticipantRow {
  conversation_id: string;
  bee_id: string;
  last_read_at: string | null;
  muted: boolean | null;
  role: string | null;
  profiles: unknown;
}

/** Participants (+ handle/name/role) for a batch of conversation ids, grouped. */
async function participantsByConversation(
  client: SupabaseClient,
  ids: string[],
): Promise<Map<string, TalkParticipant[]>> {
  const out = new Map<string, TalkParticipant[]>();
  if (ids.length === 0) return out;
  const { data, error } = await client
    .from('comms_participants')
    .select('conversation_id, bee_id, last_read_at, muted, role, profiles(handle, display_name)')
    .in('conversation_id', ids);
  if (error) fail(error, 'Could not load conversation participants.');
  for (const row of (data ?? []) as unknown as ParticipantRow[]) {
    const bee = oneProfile(row.profiles);
    const list = out.get(row.conversation_id) ?? [];
    list.push({
      beeId: row.bee_id,
      handle: bee?.handle ?? 'bee',
      name: bee?.name ?? null,
      role: row.role === 'owner' ? 'owner' : 'member',
    });
    out.set(row.conversation_id, list);
  }
  return out;
}

/** Latest message per conversation, for the list preview - '' whenever it is ciphertext.
    TALK_E2E1 scope note: previews stay undecrypted (unchanged from TALK1) - the approved
    plan for this pass was listMessages/canSend/sendMessage; decrypting previews too is a
    natural small follow-up, not folded in here. */
async function latestPreviews(
  client: SupabaseClient,
  ids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const { data, error } = await client
    .from('comms_messages')
    .select('conversation_id, body, is_encrypted, deleted_at, created_at')
    .in('conversation_id', ids)
    .order('conversation_id', { ascending: true })
    .order('created_at', { ascending: false });
  if (error) fail(error, 'Could not load recent messages.');
  for (const row of (data ?? []) as {
    conversation_id: string;
    body: string | null;
    is_encrypted: boolean;
    deleted_at: string | null;
  }[]) {
    if (out.has(row.conversation_id)) continue; // first row per id, thanks to the ORDER BY above
    if (row.deleted_at) {
      out.set(row.conversation_id, '');
    } else {
      out.set(row.conversation_id, row.is_encrypted ? '' : row.body ?? '');
    }
  }
  return out;
}

async function loadConversations(
  client: SupabaseClient,
  ids: string[],
  myId: string | null,
): Promise<TalkConversation[]> {
  if (ids.length === 0) return [];
  const [{ data, error }, participants, previews, myReads] = await Promise.all([
    client
      .from('comms_conversations')
      .select('id, kind, title, created_by, last_message_at, members_can_add, disappear_seconds')
      .in('id', ids),
    participantsByConversation(client, ids),
    latestPreviews(client, ids),
    myId
      ? client
          .from('comms_participants')
          .select('conversation_id, last_read_at, muted')
          .eq('bee_id', myId)
          .in('conversation_id', ids)
      : Promise.resolve({ data: [] as { conversation_id: string; last_read_at: string | null; muted: boolean | null }[] }),
  ]);
  if (error) fail(error, 'Could not load your conversations.');

  const readAt = new Map<string, string | null>();
  const mutedBy = new Map<string, boolean>();
  for (const r of (myReads.data ?? []) as { conversation_id: string; last_read_at: string | null; muted: boolean | null }[]) {
    readAt.set(r.conversation_id, r.last_read_at);
    mutedBy.set(r.conversation_id, !!r.muted);
  }

  return ((data ?? []) as {
    id: string;
    kind: string;
    title: string | null;
    created_by: string | null;
    last_message_at: string | null;
    members_can_add: boolean | null;
    disappear_seconds: number | null;
  }[])
    .map((row) => {
      const lastMessageAt = row.last_message_at;
      const lastRead = readAt.get(row.id) ?? null;
      const unread = Boolean(
        lastMessageAt && (!lastRead || Date.parse(lastMessageAt) > Date.parse(lastRead)),
      );
      return {
        id: row.id,
        kind: normKind(row.kind),
        title: row.title,
        participants: participants.get(row.id) ?? [],
        createdBy: row.created_by,
        lastMessageAt,
        lastMessagePreview: previews.get(row.id) ?? '',
        unread,
        membersCanAdd: !!row.members_can_add,
        disappearSeconds: row.disappear_seconds ?? null,
        muted: mutedBy.get(row.id) ?? false,
      } satisfies TalkConversation;
    })
    .sort((a, b) => Date.parse(b.lastMessageAt ?? '') - Date.parse(a.lastMessageAt ?? ''));
}

/**
 * TALK_E2E1 - ported from `TheMANUAL.tech/src/lib/comms.ts:syncConversationKey`.
 * Call whenever a thread opens (here: at the top of `listMessages`, the one
 * place every screen already calls when a conversation is selected).
 *
 * Creator mints on first open (or on THIS device's first-ever open of a
 * conversation it created before this device existed); a member who already
 * holds the key re-seals so late key-publishers - including a bee's very own
 * `rebelution.talk` device, the first time it shows up in `bee_keys` - get
 * access. Best-effort throughout (matches the source: a reseal/establish
 * failure here must never block reading whatever this device CAN already
 * decrypt) - never surfaced as a thrown error to the caller.
 */
async function ensureConversationKeySynced(
  myId: string,
  conversation: { id: string; createdBy: string | null; participants: TalkParticipant[] },
): Promise<void> {
  const members = conversation.participants.map((p) => p.beeId);
  try {
    const ck = await getConversationKey(myId, conversation.id);
    if (ck) {
      if (members.length <= 25) {
        try {
          await resealConversationKey(myId, conversation.id, members);
        } catch {
          /* best-effort, matches comms.ts's own swallow */
        }
      }
      return;
    }
    if (conversation.createdBy === myId) {
      try {
        await establishConversationKey(myId, conversation.id, members);
      } catch {
        /* locked out on this device - recovery (rekeyConversation) is not
           built here; the conversation just stays keyPending until a device
           that DOES hold the key reseals to this one. */
      }
    }
    // else: another member holds the key and will seal to us on their next open.
  } catch {
    /* getConversationKey itself failed (network, RLS) - leave keyPending;
       listMessages below re-derives the same state independently. */
  }
}

/*
 * Capabilities absent from the fork backend (WAGGLES_F3-ACK ruling).
 *
 * Eight RPCs this client was ported with are NOT in `db/waggles-core-v0.1/` -
 * groups, reactions, disappearing messages, mute and report - each excluded
 * from the bundle on purpose with a named owning pass. v1 MVP is E2EE 1:1
 * TEXT, and every table a self-hoster must run is a cost paid by everyone who
 * runs their own Waggles, so LEAD ruled: GATE THE CLIENT, do not widen the
 * bundle.
 *
 * These return the SAME honest `{ok:false, reason}` shape every other failure
 * on this seam returns, so the UI already knows how to surface them - it has
 * no special case for "feature missing", just a reason it can show. Never
 * silently succeed: telling a Bee their message was pinned, reaction saved or
 * group created when no RPC existed to do it is the one outcome worse than an
 * error. Flip these when a bundle version ships the functions.
 */
// WAGGLES_FLIP_GROUPS1 (OWNER_RULINGS_20260929A): all feature migrations applied — flags ON.
const GROUPS_ENABLED = true;
const REACTIONS_ENABLED = true;
const DISAPPEARING_ENABLED = true;
const MUTE_ENABLED = true;
const REPORTING_ENABLED = true;
const PINS_ENABLED = true;

const notInBuild = (what: string) => ({ ok: false as const, reason: `${what} is not available in this build.` });

export const supabaseTalkData: TalkData = {
  async listConversations(filter: TalkFilter = {}) {
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return []; // signed out - the door hands into sign-in, never a fake list

    const { data: mine, error } = await client
      .from('comms_participants')
      .select('conversation_id')
      .eq('bee_id', myId);
    if (error) fail(error, 'Could not load your conversations.');
    const ids = ((mine ?? []) as { conversation_id: string }[]).map((r) => r.conversation_id);

    let rows = await loadConversations(client, ids, myId);
    if (filter.kind === 'dm') rows = rows.filter((c) => c.kind === 'direct');
    if (filter.kind === 'group') rows = rows.filter((c) => c.kind === 'group');
    if (filter.search?.trim()) {
      const t = filter.search.trim().toLowerCase();
      rows = rows.filter(
        (c) =>
          (c.title ?? '').toLowerCase().includes(t) ||
          c.participants.some((p) => p.handle.toLowerCase().includes(t)),
      );
    }
    return rows;
  },

  async getConversation(id) {
    const client = db();
    const myId = await myBeeId(client);
    const rows = await loadConversations(client, [id], myId);
    return rows[0] ?? null;
  },

  async listMessages(conversationId) {
    const client = db();
    const myId = await myBeeId(client);
    const participants = await participantsByConversation(client, [conversationId]);
    const members = participants.get(conversationId) ?? [];
    const handleOf = new Map(members.map((p) => [p.beeId, p.handle]));

    let ring: Awaited<ReturnType<typeof getConversationKeyring>> | null = null;
    if (myId) {
      const { data: convRow } = await client
        .from('comms_conversations')
        .select('created_by')
        .eq('id', conversationId)
        .maybeSingle();
      await ensureConversationKeySynced(myId, {
        id: conversationId,
        createdBy: (convRow as { created_by: string | null } | null)?.created_by ?? null,
        participants: members,
      });
      // KEYROT1: every epoch this device holds, fresh (a rotation may have landed).
      ring = await getConversationKeyring(myId, conversationId, { fresh: true }).catch(() => null);
    }

    const { data, error } = await client
      .from('comms_messages')
      .select(
        // No `comms_reactions` embed: reactions are gated off and the table is
        // not in the fork bundle, so embedding it fails the whole query.
        'id, conversation_id, sender_bee_id, body, content_type, is_encrypted, deleted_at, edited_at, created_at',
      )
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true });
    if (error) fail(error, 'Could not load this conversation.');

    const rows = (data ?? []) as {
      id: string;
      conversation_id: string;
      sender_bee_id: string;
      body: string | null;
      content_type: string | null;
      is_encrypted: boolean;
      deleted_at: string | null;
      edited_at: string | null;
      created_at: string;
      comms_reactions: unknown;
    }[];

    const out: TalkMessage[] = [];
    for (const row of rows) {
      let body = '';
      let media: TalkMediaPayload | null = null;
      let undecryptable = false;
      let keyPending = false;
      const raw = row.body ?? '';
      const isCiphertext = row.is_encrypted && !row.deleted_at && isEncryptedBody(raw);
      if (row.deleted_at) {
        // tombstone - nothing to show, and never a decrypt attempt on it.
      } else if (isCiphertext) {
        if (!ring || !ring.size) {
          keyPending = true; // no key on THIS device yet - see e2ee.ts's header comment
        } else {
          try {
            const decrypted = await decryptBodyAnyEpoch(ring, raw);
            if (row.content_type === 'media') {
              // TALK_MEDIA1: the pointer JSON was itself the encrypted body -
              // a malformed/unparseable pointer renders as `undecryptable`,
              // never a guessed attachment.
              const parsed = parseMediaPayload(decrypted);
              if (parsed) media = parsed;
              else undecryptable = true;
            } else {
              body = decrypted;
            }
          } catch {
            undecryptable = true; // key present, decrypt genuinely failed
          }
        }
      } else {
        body = raw; // legacy/unencrypted row, if any ever existed
      }
      const reactionRows = (
        Array.isArray(row.comms_reactions) ? row.comms_reactions : []
      ) as { bee_id: string; emoji: string }[];
      const byEmoji = new Map<string, { count: number; mine: boolean }>();
      for (const r of reactionRows) {
        const cur = byEmoji.get(r.emoji) ?? { count: 0, mine: false };
        cur.count += 1;
        if (myId && r.bee_id === myId) cur.mine = true;
        byEmoji.set(r.emoji, cur);
      }
      out.push({
        id: row.id,
        conversationId: row.conversation_id,
        senderBeeId: row.sender_bee_id,
        senderHandle: handleOf.get(row.sender_bee_id) ?? 'bee',
        body,
        undecryptable,
        keyPending,
        createdAt: row.created_at,
        mine: row.sender_bee_id === myId,
        editedAt: row.edited_at ?? null,
        deletedAt: row.deleted_at ?? null,
        reactions: Array.from(byEmoji, ([emoji, v]) => ({ emoji, count: v.count, mine: v.mine })),
        media,
      } satisfies TalkMessage);
    }
    return out;
  },

  canSend() {
    // Can this device even attempt E2E? (browser context - ensureIdentity
    // needs `window`/IndexedDB, which SSR never has.) Whether a SPECIFIC
    // conversation's key is actually resolvable yet is a per-conversation
    // question, answered honestly by sendMessage below rather than baked
    // into this static, contract-wide capability check.
    return canAuthenticate();
  },

  async sendMessage(conversationId, body): Promise<SendResult> {
    const trimmed = body.trim();
    if (!trimmed) return { ok: false, reason: 'Message is empty.' };
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to send a message.' };

    const ck = await getSendKey(client, myId, conversationId);
    if (!ck) {
      return {
        ok: false,
        reason:
          'Encryption is still linking this device - open this chat in the Manual messenger ' +
          'once, then try again here.',
      };
    }

    const enc = await encryptBody(ck, trimmed);
    const { data, error } = await client.rpc('comms_send', {
      p_conversation_id: conversationId,
      p_body: enc,
      p_content_type: 'text',
      p_is_encrypted: true,
      p_reply_to: null,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not send that message.' };

    const messageId = (data as { message_id?: string } | null)?.message_id ?? '';
    if (messageId) ringMessagePush(client, conversationId, messageId);
    const message: TalkMessage = {
      id: messageId,
      conversationId,
      senderBeeId: myId,
      senderHandle: '', // never rendered for `mine: true` (MessageBubble.tsx)
      body: trimmed,
      undecryptable: false,
      keyPending: false,
      createdAt: new Date().toISOString(),
      mine: true,
      editedAt: null,
      deletedAt: null,
      reactions: [],
      media: null,
    };
    return { ok: true, message };
  },

  async findBeeByHandle(handle) {
    const clean = handle.trim().replace(/^@/, '').toLowerCase();
    if (!clean) return null;
    const client = db();
    const { data, error } = await client
      .from('profiles')
      .select('id, handle, display_name')
      .eq('handle', clean)
      .maybeSingle();
    if (error) fail(error, 'Could not look up that handle.');
    const row = data as { id: string; handle: string; display_name: string | null } | null;
    return row ? { beeId: row.id, handle: row.handle, name: row.display_name, role: 'member' } : null;
  },

  async startDirect(otherBeeId): Promise<StartDirectResult> {
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to start a conversation.' };

    // TALK_STARTDM1 - same RPC comms.ts:startDirect calls: idempotent per
    // (viewer, other) pair, so re-running this for a pair that already has a
    // DM returns that SAME conversation, never a duplicate.
    const { data, error } = await client.rpc('comms_start_direct', { p_other: otherBeeId });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not start that conversation.' };
    const row = data as { conversation_id?: string; created?: boolean } | null;
    const conversationId = row?.conversation_id;
    if (!conversationId) {
      return { ok: false, reason: 'comms_start_direct returned no conversation id.' };
    }

    // Best-effort key setup, exactly like comms.ts:startDirect - a failure
    // here never fails the call; ensureConversationKeySynced (above) retries
    // the next time this conversation's thread opens.
    try {
      if (row?.created) {
        await establishConversationKey(myId, conversationId, [myId, otherBeeId]);
      } else {
        const ck = await getConversationKey(myId, conversationId).catch(() => null);
        if (ck) await resealConversationKey(myId, conversationId, [myId, otherBeeId]);
      }
    } catch {
      /* best-effort - see comment above */
    }

    return { ok: true, conversationId };
  },

  /*
   * THE FORK HAS NO FOLLOW GRAPH (WAGGLES_F3).
   *
   * This read `bee_follows` and then `bees`, neither of which exists in
   * `db/waggles-core-v0.1/`. The bundle says why in its own RLS notes: a fork
   * resolves people by HANDLE LOOKUP, because it has no follow graph to
   * resolve them through. `bee_follows` is a constellation social-graph table,
   * and the plan's dependency verdict is REPLACE bees/bee_follows with minimal
   * `profiles(id, handle, public_key)`.
   *
   * So this returns empty rather than querying two absent tables: an empty
   * follow list is the truthful answer for a backend that has no concept of
   * following. Start-a-chat goes through `findBeeByHandle` above, which works.
   */
  async listFollows(): Promise<TalkFollow[]> {
    return [];
  },

  async createGroup(title, memberBeeIds): Promise<StartDirectResult> {
    if (!GROUPS_ENABLED) return notInBuild('Group conversations');
    const clean = title.trim();
    if (!clean) return { ok: false, reason: 'Give the group a name.' };
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to create a group.' };
    const { data, error } = await client.rpc('comms_create_group', {
      p_title: clean,
      p_member_bees: memberBeeIds,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not create that group.' };
    const conversationId = (data as { conversation_id?: string } | null)?.conversation_id;
    if (!conversationId) return { ok: false, reason: 'comms_create_group returned no conversation id.' };
    try {
      await establishConversationKey(myId, conversationId, [myId, ...memberBeeIds]);
    } catch {
      /* best-effort, same as startDirect above */
    }
    return { ok: true, conversationId };
  },

  async addGroupMember(conversationId, beeId): Promise<ActionResult> {
    if (!GROUPS_ENABLED) return notInBuild('Group conversations');
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to manage this group.' };
    const { error } = await client.rpc('comms_group_add', {
      p_conversation_id: conversationId,
      p_bee_id: beeId,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not add that Bee.' };
    // Best-effort re-seal, mirrors comms.ts:addGroupMember.
    try {
      const ck = await getConversationKey(myId, conversationId).catch(() => null);
      if (ck) {
        const { data } = await client.from('comms_participants').select('bee_id').eq('conversation_id', conversationId);
        const members = ((data ?? []) as { bee_id: string }[]).map((r) => r.bee_id);
        if (members.length) await resealConversationKey(myId, conversationId, members);
      }
    } catch {
      /* best-effort - syncConversationKey retries on next open */
    }
    return { ok: true };
  },

  async removeGroupMember(conversationId, beeId): Promise<ActionResult> {
    if (!GROUPS_ENABLED) return notInBuild('Group conversations');
    const client = db();
    const { error } = await client.rpc('comms_group_remove', {
      p_conversation_id: conversationId,
      p_bee_id: beeId,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not remove that Bee.' };
    // KEYROT1: the removed Bee still holds the old content key, so cut them off from
    // everything sent from here on. Mark the rotation owed FIRST so a crash or going
    // offline mid-way leaves it pending (the next send finishes it), then rotate.
    const myId = await myBeeId(client);
    if (myId) {
      writeRotationPending([...readRotationPending(), conversationId]);
      await rotateToCurrentMembers(client, myId, conversationId);
    }
    return { ok: true };
  },

  async setGroupAddPolicy(conversationId, allowed): Promise<ActionResult> {
    if (!GROUPS_ENABLED) return notInBuild('Group conversations');
    const client = db();
    const { error } = await client.rpc('comms_group_set_add_policy', {
      p_conversation_id: conversationId,
      p_allowed: allowed,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not change that setting.' };
    return { ok: true };
  },

  async toggleReaction(messageId, _conversationId, emoji): Promise<ActionResult> {
    if (!REACTIONS_ENABLED) return notInBuild('Reactions');
    const client = db();
    // comms_react TOGGLES server-side (reference: lib/comms.ts:toggleReaction) -
    // this call always just asks for `emoji` on `messageId`; add vs. remove is
    // the server's own decision, never guessed client-side.
    const { error } = await client.rpc('comms_react', { p_message_id: messageId, p_emoji: emoji });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not react to that message.' };
    return { ok: true };
  },

  async listPins(conversationId): Promise<TalkPin[]> {
    // GATED (WAGGLES_F4). `comms_pins` is not in the fork bundle, and this read
    // runs on EVERY thread open — so before this guard it threw
    // "Could not find the table 'public.comms_pins'" every single time a
    // conversation was opened. Caught by the F4 live run, not by any static
    // check: F3 gated pins in the native client and missed this one.
    // A read fails SOFT — no pins is the truthful answer from a backend with
    // no pins table.
    if (!PINS_ENABLED) return [];
    const client = db();
    const { data, error } = await client
      .from('comms_pins')
      .select('message_id, pinned_by, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false });
    if (error) fail(error, 'Could not load pinned messages.');
    return ((data ?? []) as { message_id: string; pinned_by: string; created_at: string }[]).map((r) => ({
      messageId: r.message_id,
      pinnedBy: r.pinned_by,
      createdAt: r.created_at,
    }));
  },

  async togglePin(conversationId, messageId, pinned): Promise<ActionResult> {
    // A WRITE fails LOUD: never report a pin as saved when no RPC exists.
    if (!PINS_ENABLED) return notInBuild('Pinned messages');
    const client = db();
    // 50-pin cap (KNOW_SPEC/TALK_GROUPS1): comms_pin enforces it server-side;
    // a rejection here is returned as `reason`, never swallowed to console.
    const { error } = pinned
      ? await client.rpc('comms_unpin', { p_conversation_id: conversationId, p_message_id: messageId })
      : await client.rpc('comms_pin', { p_conversation_id: conversationId, p_message_id: messageId });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not update that pin.' };
    return { ok: true };
  },

  async editMessage(messageId, conversationId, newBody): Promise<ActionResult> {
    const trimmed = newBody.trim();
    if (!trimmed) return { ok: false, reason: 'Message is empty.' };
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to edit a message.' };
    const ck = await getSendKey(client, myId, conversationId);
    if (!ck) return { ok: false, reason: 'Encryption is still linking this device - try again in a moment.' };
    const enc = await encryptBody(ck, trimmed);
    const { error } = await client.rpc('comms_edit_message', { p_message_id: messageId, p_body: enc });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not edit that message.' };
    return { ok: true };
  },

  async unsendMessage(messageId): Promise<ActionResult> {
    const client = db();
    const { error } = await client.rpc('comms_delete_message', { p_message_id: messageId });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not unsend that message.' };
    return { ok: true };
  },

  /*
   * NO MENTION NOTIFICATIONS IN THE FORK (WAGGLES_F3).
   *
   * `comms_mention_notify` is excluded from the bundle for a compound reason
   * its own header gives: it needs groups AND the `notifications` inbox, and
   * the fork strips `notifications` outright. So there is nothing to notify
   * INTO — unread in the fork is `last_read_at` vs `last_message_at`, which
   * needs no side table and no RPC.
   *
   * This was already best-effort inside a try/catch, so it would not have
   * crashed a send — it would just have fired a doomed RPC on every message
   * containing an @handle. Returning early is the honest version of the same
   * no-op. Mentions still RENDER (MessageBubble bolds a participant's handle);
   * they simply do not push.
   */
  async notifyMentions(_conversationId, _messageId, _beeIds): Promise<void> {
    return;
  },

  async setMuted(conversationId, muted): Promise<ActionResult> {
    if (!MUTE_ENABLED) return notInBuild('Muting a conversation');
    const client = db();
    const { error } = await client.rpc('comms_set_mute', { p_conversation_id: conversationId, p_muted: muted });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not change notifications for this chat.' };
    return { ok: true };
  },

  async setDisappearing(conversationId, seconds): Promise<ActionResult> {
    if (!DISAPPEARING_ENABLED) return notInBuild('Disappearing messages');
    const client = db();
    const { error } = await client.rpc('comms_set_disappearing', {
      p_conversation_id: conversationId,
      p_seconds: seconds,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not change the disappearing timer.' };
    return { ok: true };
  },

  async listMyBlocks(): Promise<Set<string>> {
    const client = db();
    const { data, error } = await client.from('comms_blocks').select('blocked_bee_id');
    if (error) fail(error, 'Could not load your blocked Bees.');
    return new Set(((data ?? []) as { blocked_bee_id: string }[]).map((r) => r.blocked_bee_id));
  },

  async blockBee(beeId): Promise<ActionResult> {
    const client = db();
    const { error } = await client.rpc('comms_block', { p_bee: beeId });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not block that Bee.' };
    return { ok: true };
  },

  async unblockBee(beeId): Promise<ActionResult> {
    const client = db();
    const { error } = await client.rpc('comms_unblock', { p_bee: beeId });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not unblock that Bee.' };
    return { ok: true };
  },

  async reportBee(beeId, reason, conversationId): Promise<ActionResult> {
    if (!REPORTING_ENABLED) return notInBuild('Reporting');
    if (!reason.trim()) return { ok: false, reason: 'Say why you are reporting this Bee.' };
    const client = db();
    const { error } = await client.rpc('comms_report', {
      p_bee: beeId,
      p_reason: reason.trim(),
      p_conversation_id: conversationId ?? null,
    });
    if (error) return { ok: false, reason: error.message?.trim() || 'Could not file that report.' };
    return { ok: true };
  },

  async sendMedia(conversationId, file: TalkOutgoingFile): Promise<SendResult> {
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to send a file.' };
    return sendSealedMedia(client, myId, conversationId, file.bytes, {
      kind: file.kind,
      name: file.name,
      mime: file.mime,
    });
  },

  async sendVoice(conversationId, audio, mime, durationSeconds): Promise<SendResult> {
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to send a voice message.' };
    const bytes = new Uint8Array(await audio.arrayBuffer());
    return sendSealedMedia(client, myId, conversationId, bytes, {
      kind: 'audio' as TalkMediaKind,
      name: 'Voice message',
      mime,
      dur: Math.max(1, Math.round(durationSeconds)),
    });
  },

  async decryptMediaToObjectUrl(conversationId, media): Promise<string> {
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) throw new Error('Sign in to view this file.');
    const plain = await decryptMediaBytes(client, myId, conversationId, media);
    const blob = new Blob([plain.slice().buffer as ArrayBuffer], {
      type: media.mime || 'application/octet-stream',
    });
    return URL.createObjectURL(blob);
  },

  /*
   * SAVE = A PLAIN DEVICE DOWNLOAD (dispatch task 3: "studio-save degrades to
   * a plain device download (no Studio in the fork)").
   *
   * The constellation version decrypted the file, uploaded the plaintext to
   * the `creator-media` bucket and inserted a `media_assets` row — i.e. it
   * put a decrypted copy of an E2EE attachment BACK ON A SERVER, which only
   * made sense because that server was the same Studio the Bee already owned.
   * The fork has no Studio, no `creator-media` bucket and no `media_assets`
   * table, and re-uploading plaintext to a self-hosted box would quietly undo
   * the end-to-end property for that file.
   *
   * So saving hands the bytes to the browser and nothing leaves the device.
   * The decrypt path is unchanged and still fails honestly.
   */
  async saveMediaToStudio(conversationId, media): Promise<ActionResult> {
    if (typeof window === 'undefined') {
      return { ok: false, reason: 'Saving a file needs a browser.' };
    }
    const client = db();
    const myId = await myBeeId(client);
    if (!myId) return { ok: false, reason: 'Sign in to save this file.' };
    let plain: Uint8Array;
    try {
      plain = await decryptMediaBytes(client, myId, conversationId, media);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'Could not decrypt that file.' };
    }
    const blob = new Blob([plain.slice().buffer as ArrayBuffer], {
      type: media.mime || 'application/octet-stream',
    });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = media.name || `waggles-file.${extForStudioMime(media.mime)}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      // Revoke on the next tick: revoking synchronously can cancel the
      // download the click just started in some browsers.
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    return { ok: true };
  },
};
