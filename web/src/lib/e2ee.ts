import type _sodium from 'libsodium-wrappers-sumo';
import { getBrowserClient } from './supabase/client';
import { inflightMemo } from './inflightMemo';
import {
  decryptAnyEpoch,
  newestKey,
  nextAttemptEpoch,
  nextEpoch,
  rotationTargets,
  type Keyring,
} from './keyEpochCore';

/**
 * TALK_E2E1 — ported VERBATIM from `TheMANUAL.tech/src/lib/e2ee.ts` (own-copy
 * law, same shape SHELL v1.3 already established for @honeycomb/shell: no
 * cross-repo import, so this app's deploy is never coupled to the Manual's).
 * The only change from the source is `db()` below, adapted to this repo's
 * `getBrowserClient()` seam instead of a nullable module-level `supabase`
 * export. Every crypto primitive, every table/RPC name, every doc comment is
 * unchanged — this is exactly the code where "port verbatim" matters most.
 *
 * COMMS end-to-end encryption (v1) — zero-knowledge, MULTI-DEVICE.
 *
 *  - Each Bee holds an X25519 identity keypair PER DEVICE. The PUBLIC key is
 *    published to `bee_keys` keyed by (bee_id, device_id); the SECRET key never
 *    leaves the device (IndexedDB). Registering a new device NEVER overwrites
 *    another device's key.
 *  - Each conversation has a random 256-bit content key (CK), sealed
 *    (crypto_box_seal) to EVERY device of EVERY member and stored per
 *    (member, device) in `comms_conversation_keys`. Any one of a member's
 *    devices can open its own sealed copy.
 *  - Message bodies are XChaCha20-Poly1305 under the CK, stored as
 *    `e2ee:v1:` + base64(nonce||ciphertext); `comms_send` is called with
 *    is_encrypted=true.
 *
 * The server only ever sees public keys, sealed blobs, and ciphertext.
 *
 * DEVICE IDENTITY IS ORIGIN-SCOPED (TALK_E2E1 finding, not in the source
 * file's own comment): IndexedDB is per-origin, so `rebelution.talk` and
 * `themanual.tech` see DIFFERENT devices for the same Bee even in the same
 * physical browser. A conversation created before this device ever existed
 * stays unreadable here until an existing device reseals to it (see
 * `syncConversationKey` in `comms.ts`, ported as `ensureConversationKeySynced`
 * in this repo's `data/supabase.ts`) — working as designed, not a bug.
 *
 * Key-distribution contract:
 *  - The conversation CREATOR calls `establishConversationKey` once at create
 *    time (mints the CK, seals to all members' devices). It refuses to mint when
 *    key rows already exist but can't be opened here — that's a locked-out
 *    device, and minting would clobber the CK; use `rekeyConversation` instead.
 *  - A member who ALREADY holds the CK calls `resealConversationKey` to key
 *    devices that published later (new device / new member). Never mints.
 *  - `getConversationKey` only reads; it tries every sealed copy it holds and
 *    returns null (never throws) when none open on this device.
 *  - `rekeyConversation` is the recovery path when NO device can open the CK:
 *    it mints a fresh CK at a new epoch. Messages under the old key are lost.
 */

let sodiumReady: Promise<typeof _sodium> | null = null;
async function S() {
  // Lazy-load libsodium (~250 kB gzip of wasm+glue) on first crypto use, so it
  // stays OUT of the first-paint bundle. Every caller already awaits S().
  if (!sodiumReady) {
    sodiumReady = import('libsodium-wrappers-sumo').then(async (mod) => {
      await mod.default.ready;
      return mod.default;
    });
  }
  return sodiumReady;
}
function db() {
  return getBrowserClient();
}
function uniq(ids: string[]) {
  return Array.from(new Set(ids));
}

// ── device-local secret store (IndexedDB) ────────────────────────────────
const IDB_NAME = 'hc_comms_e2ee';
const IDB_STORE = 'identity';
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbGet(key: string): Promise<Uint8Array | null> {
  const d = await idb();
  return new Promise((resolve, reject) => {
    const req = d.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve((req.result as Uint8Array) ?? null);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(key: string, val: Uint8Array): Promise<void> {
  const d = await idb();
  return new Promise((resolve, reject) => {
    const req = d.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).put(val, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// ── device id (stable per browser) ───────────────────────────────────────────
// Each browser/device gets its own id and its own keypair; a conversation's
// content key is sealed once PER DEVICE, so one account works across many
// devices without a later device overwriting an earlier device's key.
// TALK_KEYKEEP1 item 2 (ported): memoise the in-flight promise, not just the
// resolved value. Concurrent callers used to all see "no device_id", each mint
// one, and each write — phantom device rows.
const deviceIdMemo = inflightMemo<'device', string>(async () => {
  const sodium = await S();
  const existing = await idbGet('device_id');
  if (existing) return sodium.to_string(existing);
  const did = sodium.to_base64(
    sodium.randombytes_buf(16),
    sodium.base64_variants.URLSAFE_NO_PADDING,
  );
  await idbPut('device_id', sodium.from_string(did));
  return did;
});
/** Memoised per browser; a failed read/write is evicted and retried (see inflightMemo). */
export function getDeviceId(): Promise<string> {
  return deviceIdMemo.get('device');
}

// ── identity ──────────────────────────────────────────────────────────────
export interface Identity {
  beeId: string;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}
// TALK_KEYKEEP1 item 2 (identity side, ported): memoise the in-flight promise so
// two concurrent callers cannot each mint a keypair before the cache is set.
const identityMemo = inflightMemo<string, Identity>((beeId) => loadOrMintIdentity(beeId));

/** Load this Bee's identity on THIS device, generating + registering one on first use. */
export function ensureIdentity(beeId: string): Promise<Identity> {
  return identityMemo.get(beeId);
}

/** Event fired when this browser has lost its local key but the Bee already has device keys. */
export const LOST_KEY_EVENT = 'waggles:lost-key';

async function loadOrMintIdentity(beeId: string): Promise<Identity> {
  const sodium = await S();
  let sk = await idbGet(`sk:${beeId}`);
  let pk = await idbGet(`pk:${beeId}`);
  if (!sk || !pk) {
    // TALK_KEYKEEP1 item 3 (ported): still mint (so new messages work) — but if
    // this Bee already has device keys on the server, record it and tell the user.
    const alreadyKeyed = await hasPublishedKeys(beeId);
    const kp = sodium.crypto_box_keypair();
    sk = kp.privateKey;
    pk = kp.publicKey;
    await idbPut(`sk:${beeId}`, sk);
    await idbPut(`pk:${beeId}`, pk);
    if (alreadyKeyed) await recordLostKey(beeId);
  }
  const id: Identity = { beeId, publicKey: pk, privateKey: sk };
  await ensurePublished(id); // register THIS device's key (never clobbers other devices)
  void requestPersistentStorage();
  return id;
}

async function hasPublishedKeys(beeId: string): Promise<boolean> {
  try {
    const { data, error } = await db()
      .from('bee_keys')
      .select('device_id')
      .eq('bee_id', beeId)
      .limit(1);
    if (error) return false;
    return (data ?? []).length > 0;
  } catch {
    return false;
  }
}

const enc = new TextEncoder();
async function recordLostKey(beeId: string) {
  await idbPut(`lost_key_at:${beeId}`, enc.encode(new Date().toISOString()));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(LOST_KEY_EVENT, { detail: { beeId } }));
  }
}

/** The timestamp this browser lost its key, or null (also null once dismissed). */
export async function getLostKeyNotice(beeId: string): Promise<string | null> {
  const at = await idbGet(`lost_key_at:${beeId}`);
  if (!at) return null;
  const dismissed = await idbGet(`lost_key_dismissed:${beeId}`);
  if (dismissed) return null;
  return new TextDecoder().decode(at);
}

export async function dismissLostKeyNotice(beeId: string): Promise<void> {
  await idbPut(`lost_key_dismissed:${beeId}`, enc.encode(new Date().toISOString()));
}

/**
 * TALK_KEYKEEP1 item 1 (ported): ask the browser not to evict this origin's
 * storage. Result recorded in IDB under `storage_persist`. Safari may decline;
 * a Home Screen install improves the odds.
 */
let persistRequested = false;
export async function requestPersistentStorage(): Promise<string> {
  if (persistRequested) return readPersistResult();
  persistRequested = true;
  let result = 'unsupported';
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      const already = (await navigator.storage.persisted?.()) ?? false;
      const granted = already || (await navigator.storage.persist());
      result = granted ? 'granted' : 'denied';
    }
  } catch {
    result = 'denied';
  }
  await idbPut('storage_persist', enc.encode(`${result} ${new Date().toISOString()}`));
  return result;
}

async function readPersistResult(): Promise<string> {
  const v = await idbGet('storage_persist');
  return v ? new TextDecoder().decode(v) : 'unknown';
}

async function ensurePublished(id: Identity) {
  const sodium = await S();
  const b64 = sodium.to_base64(id.publicKey, sodium.base64_variants.ORIGINAL);
  const deviceId = await getDeviceId();
  const { data } = await db()
    .from('bee_keys')
    .select('public_key')
    .eq('bee_id', id.beeId)
    .eq('device_id', deviceId)
    .maybeSingle();
  if (!data || data.public_key !== b64) {
    await db().rpc('bee_register_key', {
      p_device_id: deviceId,
      p_public_key: b64,
      p_key_algo: 'x25519',
    });
  }
}

interface DeviceKey {
  beeId: string;
  deviceId: string;
  publicKey: Uint8Array;
}
/** Every published device key for the given Bees (one Bee → potentially many devices). */
async function fetchMemberDeviceKeys(beeIds: string[]): Promise<DeviceKey[]> {
  const sodium = await S();
  // Skip superseded device rows (set by the dedupe migration). Tolerate the column not
  // existing yet (pre-migration): retry without the filter on that error only.
  const ids = uniq(beeIds);
  let { data, error } = await db()
    .from('bee_keys')
    .select('bee_id, device_id, public_key')
    .in('bee_id', ids)
    .is('superseded_at', null);
  if (error && /superseded_at/i.test(error.message ?? '')) {
    ({ data, error } = await db()
      .from('bee_keys')
      .select('bee_id, device_id, public_key')
      .in('bee_id', ids));
  }
  if (error) throw error;
  return (data ?? []).map((r) => ({
    beeId: r.bee_id as string,
    deviceId: (r.device_id as string) ?? 'legacy',
    publicKey: sodium.from_base64(r.public_key as string, sodium.base64_variants.ORIGINAL),
  }));
}

// ── per-conversation content key ────────────────────────────────────────────
const ckCache = new Map<string, Uint8Array>();
const ckEpochCache = new Map<string, number>();

/**
 * Read + unwrap my content key for a conversation on THIS device. Tries every
 * sealed copy I hold (newest epoch first, across all my devices' rows) and
 * returns the first that opens. Returns null — never throws — when no copy on
 * this device can be opened (locked out, or not yet keyed here).
 */
export async function getConversationKey(
  beeId: string,
  conversationId: string,
): Promise<Uint8Array | null> {
  const cached = ckCache.get(conversationId);
  if (cached) return cached;
  const sodium = await S();
  const id = await ensureIdentity(beeId);
  const { data, error } = await db()
    .from('comms_conversation_keys')
    .select('wrapped_key, epoch')
    .eq('bee_id', beeId)
    .eq('conversation_id', conversationId)
    .order('epoch', { ascending: false });
  if (error) throw error;
  for (const row of data ?? []) {
    try {
      const sealed = sodium.from_base64(row.wrapped_key as string, sodium.base64_variants.ORIGINAL);
      const ck = sodium.crypto_box_seal_open(sealed, id.publicKey, id.privateKey);
      if (ck) {
        ckCache.set(conversationId, ck);
        ckEpochCache.set(conversationId, (row.epoch as number) ?? 1);
        return ck;
      }
    } catch {
      /* this sealed copy is for a different device key — try the next one */
    }
  }
  return null;
}

/** Do I hold ANY sealed key row for this conversation? (RLS scopes this to my rows.) */
async function haveKeyRow(beeId: string, conversationId: string): Promise<boolean> {
  const { count, error } = await db()
    .from('comms_conversation_keys')
    .select('epoch', { count: 'exact', head: true })
    .eq('bee_id', beeId)
    .eq('conversation_id', conversationId);
  if (error) return false;
  return (count ?? 0) > 0;
}

async function sealToMembers(
  beeId: string,
  conversationId: string,
  memberBeeIds: string[],
  ck: Uint8Array,
  epoch = 1,
) {
  const sodium = await S();
  const deviceKeys = await fetchMemberDeviceKeys([beeId, ...memberBeeIds]);
  const wrapped = deviceKeys.map((k) => ({
    bee_id: k.beeId,
    device_id: k.deviceId,
    wrapped_key: sodium.to_base64(
      sodium.crypto_box_seal(ck, k.publicKey),
      sodium.base64_variants.ORIGINAL,
    ),
  }));
  if (wrapped.length) {
    await db().rpc('comms_put_conversation_keys', {
      p_conversation_id: conversationId,
      p_epoch: epoch,
      p_wrapped: wrapped,
    });
  }
  ckCache.set(conversationId, ck);
  ckEpochCache.set(conversationId, epoch);
}

/**
 * CREATE-TIME: mint a CK for a brand-new conversation and seal to members'
 * devices. If a readable key already exists, just (re)seal to current devices.
 * Refuses to mint when key rows exist but can't be opened here — that's a
 * locked-out device, and minting would clobber the CK; use rekeyConversation.
 */
export async function establishConversationKey(
  beeId: string,
  conversationId: string,
  memberBeeIds: string[],
) {
  const sodium = await S();
  await ensureIdentity(beeId);
  const existing = await getConversationKey(beeId, conversationId);
  if (existing) {
    await sealToMembers(
      beeId,
      conversationId,
      memberBeeIds,
      existing,
      ckEpochCache.get(conversationId) ?? 1,
    );
    return existing;
  }
  if (await haveKeyRow(beeId, conversationId)) {
    throw new Error('conversation key exists but cannot be opened on this device');
  }
  const ck = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  await sealToMembers(beeId, conversationId, memberBeeIds, ck, 1);
  return ck;
}

/** Re-seal the EXISTING CK to members' devices (new device / late member). Never mints. */
export async function resealConversationKey(
  beeId: string,
  conversationId: string,
  memberBeeIds: string[],
) {
  const ck = await getConversationKey(beeId, conversationId);
  if (!ck) throw new Error('no conversation key held; cannot reseal');
  await sealToMembers(
    beeId,
    conversationId,
    memberBeeIds,
    ck,
    ckEpochCache.get(conversationId) ?? 1,
  );
  return ck;
}

/**
 * RECOVERY: mint a NEW content key and seal it to all current member devices at
 * a fresh epoch. Use only when NO device can open the existing key. Messages
 * sent under the previous key become permanently unreadable.
 */
export async function rekeyConversation(
  beeId: string,
  conversationId: string,
  memberBeeIds: string[],
): Promise<Uint8Array> {
  const sodium = await S();
  await ensureIdentity(beeId);
  const { data } = await db()
    .from('comms_conversation_keys')
    .select('epoch')
    .eq('conversation_id', conversationId)
    .order('epoch', { ascending: false })
    .limit(1);
  const nextEpoch = ((data?.[0]?.epoch as number) ?? 0) + 1;
  const ck = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  ckCache.delete(conversationId);
  await sealToMembers(beeId, conversationId, memberBeeIds, ck, nextEpoch);
  return ck;
}

// ── TALK_KEYROT1: epoch rotation on member removal / leave ──────────────────
// Owner ruling OWNER_RULING_TALK_V1_20261126 2a. Pure epoch logic lives in
// keyEpochCore.ts; this is the DB + libsodium side. Old epochs are KEPT.
const ckRingCache = new Map<string, Keyring>();

/** Drop every cached key for a conversation so the next read re-fetches (post-rotation). */
export function invalidateConversationKeys(conversationId: string): void {
  ckCache.delete(conversationId);
  ckEpochCache.delete(conversationId);
  ckRingCache.delete(conversationId);
}

/** Highest epoch of MY sealed rows (RLS scopes to mine); 0 when none. One cheap query. */
export async function getHeldHighestEpoch(beeId: string, conversationId: string): Promise<number> {
  const { data } = await db()
    .from('comms_conversation_keys')
    .select('epoch')
    .eq('bee_id', beeId)
    .eq('conversation_id', conversationId)
    .order('epoch', { ascending: false })
    .limit(1);
  return (data?.[0]?.epoch as number) ?? 0;
}

/**
 * Every epoch's content key this device can open (epoch -> CK). Cached; pass
 * `fresh` to re-read after a rotation. Never throws on an unopenable row.
 */
export async function getConversationKeyring(
  beeId: string,
  conversationId: string,
  opts: { fresh?: boolean } = {},
): Promise<Keyring> {
  if (!opts.fresh) {
    const cached = ckRingCache.get(conversationId);
    if (cached && cached.size) return cached;
  }
  const sodium = await S();
  const id = await ensureIdentity(beeId);
  const { data, error } = await db()
    .from('comms_conversation_keys')
    .select('wrapped_key, epoch')
    .eq('bee_id', beeId)
    .eq('conversation_id', conversationId)
    .order('epoch', { ascending: false });
  if (error) throw error;
  const ring: Keyring = new Map();
  for (const row of data ?? []) {
    const epoch = (row.epoch as number) ?? 1;
    if (ring.has(epoch)) continue;
    try {
      const sealed = sodium.from_base64(row.wrapped_key as string, sodium.base64_variants.ORIGINAL);
      const ck = sodium.crypto_box_seal_open(sealed, id.publicKey, id.privateKey);
      if (ck) ring.set(epoch, ck);
    } catch {
      /* sealed to a different device key - try the next row */
    }
  }
  ckRingCache.set(conversationId, ring);
  const top = newestKey(ring);
  if (top) {
    ckCache.set(conversationId, top.ck);
    ckEpochCache.set(conversationId, top.epoch);
  }
  return ring;
}

/** Decrypt a message body under whichever held epoch opens it (newest first). */
export async function decryptBodyAnyEpoch(ring: Keyring, body: string): Promise<string> {
  return (await decryptAnyEpoch(ring, (ck) => decryptBody(ck, body))).value;
}

/**
 * ROTATE: mint a fresh CK at epoch+1 and seal it ONLY to the REMAINING members'
 * devices (the removed/left member is not in `remainingMemberBeeIds`, so they get no
 * copy and cannot read anything sent from here on). Old epochs stay for history.
 *
 * Refuses when this device holds no key (an unkeyed device minting would orphan
 * history). Uses the server-atomic `comms_rotate_conversation_key` when deployed
 * (refuses a taken epoch -> we re-read and go one higher); otherwise falls back to
 * `comms_put_conversation_keys`, which cannot detect a lost race (see KEYROT1 report).
 */
export async function rotateConversationKey(
  beeId: string,
  conversationId: string,
  remainingMemberBeeIds: string[],
): Promise<{ epoch: number; ck: Uint8Array }> {
  const sodium = await S();
  await ensureIdentity(beeId);
  let ring = await getConversationKeyring(beeId, conversationId, { fresh: true });
  if (!ring.size) throw new Error('no conversation key held; cannot rotate');
  const members = uniq([beeId, ...remainingMemberBeeIds]);
  const targets = rotationTargets(members, await fetchMemberDeviceKeys(members));
  if (!targets.length) throw new Error('no member device keys to seal to');

  let attempt = 0;
  let epoch: number | null = nextEpoch(ring.keys());
  while (epoch !== null) {
    attempt++;
    const ck = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
    const wrapped = targets.map((k) => ({
      bee_id: k.beeId,
      device_id: k.deviceId,
      wrapped_key: sodium.to_base64(
        sodium.crypto_box_seal(ck, k.publicKey),
        sodium.base64_variants.ORIGINAL,
      ),
    }));
    const atomic = await db().rpc('comms_rotate_conversation_key', {
      p_conversation_id: conversationId,
      p_new_epoch: epoch,
      p_wrapped: wrapped,
    });
    if (atomic.error) {
      const msg = `${atomic.error.code ?? ''} ${atomic.error.message ?? ''}`;
      if (/epoch_taken/i.test(msg)) {
        ring = await getConversationKeyring(beeId, conversationId, { fresh: true });
        epoch = nextAttemptEpoch(Math.max(0, ...Array.from(ring.keys())), attempt);
        continue;
      }
      if (/42883|PGRST202|could not find the function/i.test(msg)) {
        // atomic RPC not deployed yet: re-check the highest epoch, then plain put.
        const held = await getHeldHighestEpoch(beeId, conversationId);
        const e = Math.max(epoch, held + 1);
        const put = await db().rpc('comms_put_conversation_keys', {
          p_conversation_id: conversationId,
          p_epoch: e,
          p_wrapped: wrapped,
        });
        if (put.error) throw put.error;
        epoch = e;
      } else {
        throw atomic.error;
      }
    }
    invalidateConversationKeys(conversationId);
    await getConversationKeyring(beeId, conversationId, { fresh: true });
    ckCache.set(conversationId, ck);
    ckEpochCache.set(conversationId, epoch);
    ckRingCache.get(conversationId)?.set(epoch, ck);
    return { epoch, ck };
  }
  throw new Error('key rotation lost the epoch race; will retry on next send');
}

// ── call media key (LiveKit SFrame E2EE) ────────────────────────────────────
/**
 * Derive a deterministic LiveKit E2EE key (a shared-passphrase string) from the
 * conversation content key. Both members compute the same value locally from the
 * CK they already hold, so the media key is never transmitted and the LiveKit SFU
 * stays blind to the audio/video. Returns null when this device has no conversation
 * key yet — the call then falls back to transport-only (DTLS-SRTP), exactly as before.
 *
 * Unused by TALK v1 (no .tel calls yet) — kept because this is a verbatim port,
 * not a trimmed one; it becomes load-bearing the day a TALK_TEL pass lands.
 */
export async function deriveCallKey(
  beeId: string,
  conversationId: string,
  roomId: string,
): Promise<string | null> {
  const sodium = await S();
  const ck = await getConversationKey(beeId, conversationId);
  if (!ck) return null;
  const material = sodium.crypto_generichash(32, sodium.from_string(`livekit-e2ee:${roomId}`), ck);
  return sodium.to_base64(material, sodium.base64_variants.ORIGINAL);
}

// ── message body encrypt / decrypt ──────────────────────────────────────────
const ENC_PREFIX = 'e2ee:v1:';

export function isEncryptedBody(body: string): boolean {
  return typeof body === 'string' && body.startsWith(ENC_PREFIX);
}

export async function encryptBody(ck: Uint8Array, plaintext: string): Promise<string> {
  const sodium = await S();
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    sodium.from_string(plaintext),
    null,
    null,
    nonce,
    ck,
  );
  const packed = new Uint8Array(nonce.length + ct.length);
  packed.set(nonce, 0);
  packed.set(ct, nonce.length);
  return ENC_PREFIX + sodium.to_base64(packed, sodium.base64_variants.ORIGINAL);
}

export async function decryptBody(ck: Uint8Array, body: string): Promise<string> {
  const sodium = await S();
  const packed = sodium.from_base64(body.slice(ENC_PREFIX.length), sodium.base64_variants.ORIGINAL);
  const npub = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  const nonce = packed.slice(0, npub);
  const ct = packed.slice(npub);
  const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, null, nonce, ck);
  return sodium.to_string(pt);
}

// ── binary encrypt / decrypt (E2EE media files, e.g. voice messages) ────────
/**
 * Seal raw bytes under the conversation content key: nonce‖ciphertext, no
 * prefix/base64 (this is a FILE, not a message body). The ciphertext is what
 * gets uploaded to storage — the server and anyone with the URL see only noise.
 *
 * Unused by TALK v1 (text messages only) — kept, same verbatim-port reasoning
 * as deriveCallKey above.
 */
export async function encryptBytes(ck: Uint8Array, bytes: Uint8Array): Promise<Uint8Array> {
  const sodium = await S();
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes, null, null, nonce, ck);
  const packed = new Uint8Array(nonce.length + ct.length);
  packed.set(nonce, 0);
  packed.set(ct, nonce.length);
  return packed;
}

/** Open nonce‖ciphertext produced by encryptBytes. Throws when the key is wrong. */
export async function decryptBytes(ck: Uint8Array, packed: Uint8Array): Promise<Uint8Array> {
  const sodium = await S();
  const npub = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  const nonce = packed.slice(0, npub);
  const ct = packed.slice(npub);
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, null, nonce, ck);
}

// ── recovery code (move identity to a new device) ───────────────────────────
/** Export the secret key as an offline recovery code. Show once; user stores it. */
export async function exportRecoveryCode(beeId: string): Promise<string> {
  const sodium = await S();
  const id = await ensureIdentity(beeId);
  return sodium.to_base64(id.privateKey, sodium.base64_variants.URLSAFE_NO_PADDING);
}

/** Restore an identity on a new device from a recovery code. */
export async function importRecoveryCode(beeId: string, code: string): Promise<void> {
  const sodium = await S();
  const sk = sodium.from_base64(code.trim(), sodium.base64_variants.URLSAFE_NO_PADDING);
  const pk = sodium.crypto_scalarmult_base(sk); // X25519 public from secret
  await idbPut(`sk:${beeId}`, sk);
  await idbPut(`pk:${beeId}`, pk);
  identityMemo.forget(beeId);
  ckCache.clear();
  await ensurePublished({ beeId, publicKey: pk, privateKey: sk });
}

/**
 * WAGGLES_SPLITKEY3: is an identity secret already stored on THIS browser? Reads only; never
 * mints one (unlike ensureIdentity), so the backup restore can ask without side effects.
 */
export async function hasLocalIdentity(beeId: string): Promise<boolean> {
  const sk = await idbGet(`sk:${beeId}`);
  return !!sk;
}

// ── identity verification (safety number) ───────────────────────────────────
/**
 * A stable, comparable "safety number" derived from EVERY device key of the
 * given Bees. Both sides compute the identical value from public data, so
 * comparing it out-of-band (read it aloud / side by side) detects a
 * man-in-the-middle or a server-side key swap: if the numbers match, the keys
 * your messages are sealed to really belong to the other Bee(s). It changes
 * whenever someone adds or removes a device — that's the signal to re-verify.
 *
 * Rendered as 6 space-separated 5-digit groups (Signal-style, shortened).
 */
export async function computeSafetyNumber(beeIds: string[]): Promise<string> {
  const sodium = await S();
  const { data, error } = await db()
    .from('bee_keys')
    .select('bee_id, public_key')
    .in('bee_id', uniq(beeIds));
  if (error) throw error;
  // Canonical, order-independent: sort every (bee, key) pair, then hash.
  const rows = (data ?? []).map((r) => `${r.bee_id}:${r.public_key}`).sort();
  const digest = sodium.crypto_generichash(30, sodium.from_string(rows.join('|')), null);
  const groups: string[] = [];
  for (let i = 0; i < 30; i += 5) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = (n * 256 + digest[i + j]) % 100000;
    groups.push(String(n).padStart(5, '0'));
  }
  return groups.join(' ');
}

// ── per-call ephemeral key (CCK) — CALL_KEY_MF v0.1 KEY-1 ───────────────────
/**
 * CALL_KEY_MF v0.1: the ephemeral per-call key (CCK). Unlike deriveCallKey, a
 * CCK is NOT derived from any conversation — it is freshly random per call,
 * sealed (crypto_box_seal) to each admitted participant's X25519 public key, and
 * rotated on join/leave. This lets a call be E2EE for guests who share no
 * conversation with the host (Studio link guests, add-to-live-call, Waggles
 * off-constellation contacts). Every e2ee.ts copy carries this block
 * BYTE-IDENTICAL (verbatim-mirror obligation); only KEY-2 wires it to a room.
 */

/** A fresh random 256-bit call content key. Never derived, never reused across calls. */
export async function generateCallKey(): Promise<Uint8Array> {
  const sodium = await S();
  return sodium.randombytes_buf(32);
}

/**
 * Seal a CCK to each recipient X25519 public key (crypto_box_seal, anonymous —
 * the same primitive sealToMembers uses for the conversation key). Returns one
 * base64 blob per recipient, in input order. The server relays these blobs; it
 * never sees the CCK.
 */
export async function sealCallKeyTo(
  recipientPublicKeys: Uint8Array[],
  cck: Uint8Array,
): Promise<string[]> {
  const sodium = await S();
  return recipientPublicKeys.map((pk) =>
    sodium.to_base64(sodium.crypto_box_seal(cck, pk), sodium.base64_variants.ORIGINAL),
  );
}

/**
 * Open a sealed CCK with the recipient's own keypair. Returns null when this
 * keypair is not the one the blob was sealed to (a forwarded blob cannot be
 * opened). Mirrors getConversationKey's crypto_box_seal_open.
 */
export async function openCallKey(
  sealedBase64: string,
  myPublicKey: Uint8Array,
  mySecretKey: Uint8Array,
): Promise<Uint8Array | null> {
  const sodium = await S();
  try {
    const sealed = sodium.from_base64(sealedBase64, sodium.base64_variants.ORIGINAL);
    return sodium.crypto_box_seal_open(sealed, myPublicKey, mySecretKey);
  } catch {
    return null;
  }
}

/**
 * THE SINGLE ENCODING (CALL_KEY_MF v0.1 §2f — the silent-decrypt invariant).
 * Every participant MUST feed LiveKit's ExternalE2EEKeyProvider.setKey the output
 * of THIS function for the SAME cck bytes, or the derived media keys diverge
 * (a string key => PBKDF2) and decryption fails silently with no error. Do not
 * encode a CCK for setKey anywhere else. base64(ORIGINAL) matches deriveCallKey's
 * format, so the two key sources are interchangeable at the setKey boundary.
 */
export async function callKeyToLiveKit(cck: Uint8Array): Promise<string> {
  const sodium = await S();
  return sodium.to_base64(cck, sodium.base64_variants.ORIGINAL);
}

/**
 * A throwaway X25519 keypair for a raw-link guest with no registered device key
 * (CALL_KEY_MF v0.1 §2b form 2). The guest presents publicKey; the host seals the
 * CCK to it; the guest opens with secretKey. Neither key outlives the call.
 */
export async function generateEphemeralKeypair(): Promise<{
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}> {
  const sodium = await S();
  const kp = sodium.crypto_box_keypair();
  return { publicKey: kp.publicKey, secretKey: kp.privateKey };
}

/**
 * Options KEY-2 hands LiveKit's key provider. keyringSize is set DELIBERATELY
 * (not left implicit) so a rotation's prior epoch keeps decoding in-flight frames
 * during the sub-second cutover; the pinned livekit-client 2.22.x
 * KEY_PROVIDER_DEFAULTS is keyringSize 16 / failureTolerance 10, and we hold both.
 */
export const CALL_KEY_PROVIDER_OPTIONS = {
  keyringSize: 16,
  failureTolerance: 10,
} as const;
