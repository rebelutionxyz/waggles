import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { S } from './sodium';
import { getSupabase } from './supabase';
import {
  decryptAnyEpoch,
  newestKey,
  nextAttemptEpoch,
  nextEpoch,
  rotationTargets,
  type Keyring,
} from './keyEpochCore';

/**
 * COMMS end-to-end encryption — NATIVE port of TheMANUAL.tech/src/lib/e2ee.ts.
 *
 * This is the SAME zero-knowledge, multi-device scheme, mounted on the SAME
 * comms_* schema. It is intentionally a line-for-line mirror of the web crypto so
 * the two clients interoperate byte-for-byte:
 *
 *  - Each Bee holds an X25519 identity keypair PER DEVICE. The PUBLIC key is
 *    published to `bee_keys` keyed by (bee_id, device_id). The SECRET key never
 *    leaves the device — here it lives in the OS keystore (Keychain / Keystore)
 *    via expo-secure-store, the native analogue of the web build's IndexedDB.
 *  - Each conversation has a random 256-bit content key (CK), sealed
 *    (crypto_box_seal) to EVERY device of EVERY member, stored per (member,
 *    device) in `comms_conversation_keys`.
 *  - Message bodies are XChaCha20-Poly1305 under the CK, stored as
 *    `e2ee:v1:` + base64(nonce||ciphertext); `comms_send` is called with
 *    is_encrypted=true.
 *
 * The server only ever sees public keys, sealed blobs, and ciphertext. Do not
 * change the algorithms, byte framing, or base64 variants — they are the wire
 * contract with the web client.
 */

function db() {
  return getSupabase();
}
function uniq(ids: string[]) {
  return Array.from(new Set(ids));
}

// WAGGLES_UTF8_1 — react-native-libsodium's on-device build (lib.native) does
// NOT expose from_string / to_string, so sodium.from_string(...) was undefined
// and every body encrypt threw "undefined is not a function" (keys are raw
// bytes, so they were unaffected). These self-contained UTF-8 helpers replace
// sodium.from_string / sodium.to_string everywhere in this file.
function utf8Encode(s: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff) {
      const c2 = s.charCodeAt(++i);
      c = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}
function utf8Decode(b: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(b);
  let s = '';
  let i = 0;
  while (i < b.length) {
    const c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c < 0xe0) s += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    else if (c < 0xf0)
      s += String.fromCharCode(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    else {
      const cp =
        ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      const u = cp - 0x10000;
      s += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
    }
  }
  return s;
}

// ── device-local secret store (OS keystore + AsyncStorage) ───────────────────
// SECRET key → expo-secure-store (Keychain/Keystore, hardware-backed where
// available). Public key + device id → AsyncStorage (they are public). This is
// the sovereign posture: the identity secret is bound to the device's secure
// enclave and is never transmitted or backed up unless the Bee explicitly
// exports a recovery code.
const B64 = 0; // sodium.base64_variants.ORIGINAL (resolved lazily below)

async function b64Encode(bytes: Uint8Array): Promise<string> {
  const sodium = await S();
  return sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
}
async function b64Decode(s: string): Promise<Uint8Array> {
  const sodium = await S();
  return sodium.from_base64(s, sodium.base64_variants.ORIGINAL);
}
void B64;

async function skGet(beeId: string): Promise<Uint8Array | null> {
  const raw = await SecureStore.getItemAsync(`sk_${beeId}`);
  return raw ? b64Decode(raw) : null;
}
async function skPut(beeId: string, sk: Uint8Array): Promise<void> {
  await SecureStore.setItemAsync(`sk_${beeId}`, await b64Encode(sk));
}
async function pkGet(beeId: string): Promise<Uint8Array | null> {
  const raw = await AsyncStorage.getItem(`pk_${beeId}`);
  return raw ? b64Decode(raw) : null;
}
async function pkPut(beeId: string, pk: Uint8Array): Promise<void> {
  await AsyncStorage.setItem(`pk_${beeId}`, await b64Encode(pk));
}

// ── device id (stable per install) ───────────────────────────────────────────
const DEVICE_KEY = 'waggles.device_id';
// TALK_KEYKEEP1 item 2 (ported): memoise the in-flight promise. Concurrent
// callers used to each mint a device id and each write — phantom device rows.
let deviceIdPromise: Promise<string> | null = null;
export function getDeviceId(): Promise<string> {
  if (!deviceIdPromise) {
    deviceIdPromise = (async () => {
      const existing = await AsyncStorage.getItem(DEVICE_KEY);
      if (existing) return existing;
      const sodium = await S();
      const did = sodium.to_base64(sodium.randombytes_buf(16), sodium.base64_variants.URLSAFE_NO_PADDING);
      await AsyncStorage.setItem(DEVICE_KEY, did);
      return did;
    })();
    // A failed read/write must not poison the memo forever.
    deviceIdPromise.catch(() => {
      deviceIdPromise = null;
    });
  }
  return deviceIdPromise;
}

// ── identity ─────────────────────────────────────────────────────────────────
export interface Identity {
  beeId: string;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}
// TALK_KEYKEEP1 item 2 (identity side, ported): memoise the in-flight promise so
// two concurrent callers cannot each mint a keypair before the cache is set.
const identityPromise = new Map<string, Promise<Identity>>();

/** Load this Bee's identity on THIS device, generating + registering one on first use. */
export function ensureIdentity(beeId: string): Promise<Identity> {
  let p = identityPromise.get(beeId);
  if (!p) {
    p = loadOrMintIdentity(beeId);
    identityPromise.set(beeId, p);
    // A failed attempt must be retryable, not cached forever.
    p.catch(() => identityPromise.delete(beeId));
  }
  return p;
}

// TALK_KEYKEEP1 item 3 (ported, native): there is no window event on RN, so the
// lost-key notice uses a tiny listener set. Subscribe via onLostKey().
type LostKeyListener = (beeId: string) => void;
const lostKeyListeners = new Set<LostKeyListener>();
export function onLostKey(listener: LostKeyListener): () => void {
  lostKeyListeners.add(listener);
  return () => {
    lostKeyListeners.delete(listener);
  };
}

async function loadOrMintIdentity(beeId: string): Promise<Identity> {
  const sodium = await S();
  let sk = await skGet(beeId);
  let pk = await pkGet(beeId);
  if (!sk || !pk) {
    // Still mint (so new messages work) — but if this Bee already has device
    // keys on the server, record it and tell the Bee.
    const alreadyKeyed = await hasPublishedKeys(beeId);
    const kp = sodium.crypto_box_keypair();
    sk = kp.privateKey;
    pk = kp.publicKey;
    await skPut(beeId, sk);
    await pkPut(beeId, pk);
    if (alreadyKeyed) await recordLostKey(beeId);
  }
  const id: Identity = { beeId, publicKey: pk, privateKey: sk };
  await ensurePublished(id); // register THIS device's key (never clobbers other devices)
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

async function recordLostKey(beeId: string) {
  await AsyncStorage.setItem(`lost_key_at_${beeId}`, new Date().toISOString());
  lostKeyListeners.forEach((l) => l(beeId));
}

/** The timestamp this device lost its key, or null (also null once dismissed). */
export async function getLostKeyNotice(beeId: string): Promise<string | null> {
  const at = await AsyncStorage.getItem(`lost_key_at_${beeId}`);
  if (!at) return null;
  const dismissed = await AsyncStorage.getItem(`lost_key_dismissed_${beeId}`);
  if (dismissed) return null;
  return at;
}

export async function dismissLostKeyNotice(beeId: string): Promise<void> {
  await AsyncStorage.setItem(`lost_key_dismissed_${beeId}`, new Date().toISOString());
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
async function fetchMemberDeviceKeys(beeIds: string[]): Promise<DeviceKey[]> {
  const sodium = await S();
  const { data, error } = await db()
    .from('bee_keys')
    .select('bee_id, device_id, public_key')
    .in('bee_id', uniq(beeIds));
  if (error) throw error;
  return (data ?? []).map((r: { bee_id: string; device_id: string | null; public_key: string }) => ({
    beeId: r.bee_id,
    deviceId: r.device_id ?? 'legacy',
    publicKey: sodium.from_base64(r.public_key, sodium.base64_variants.ORIGINAL),
  }));
}

// ── per-conversation content key ─────────────────────────────────────────────
const ckCache = new Map<string, Uint8Array>();
const ckEpochCache = new Map<string, number>();

export async function getConversationKey(beeId: string, conversationId: string): Promise<Uint8Array | null> {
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
  for (const row of (data ?? []) as { wrapped_key: string; epoch: number | null }[]) {
    try {
      const sealed = sodium.from_base64(row.wrapped_key, sodium.base64_variants.ORIGINAL);
      const ck = sodium.crypto_box_seal_open(sealed, id.publicKey, id.privateKey);
      if (ck) {
        ckCache.set(conversationId, ck);
        ckEpochCache.set(conversationId, row.epoch ?? 1);
        return ck;
      }
    } catch {
      /* this sealed copy is for a different device key — try the next one */
    }
  }
  return null;
}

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
    wrapped_key: sodium.to_base64(sodium.crypto_box_seal(ck, k.publicKey), sodium.base64_variants.ORIGINAL),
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

export async function establishConversationKey(beeId: string, conversationId: string, memberBeeIds: string[]) {
  const sodium = await S();
  await ensureIdentity(beeId);
  const existing = await getConversationKey(beeId, conversationId);
  if (existing) {
    await sealToMembers(beeId, conversationId, memberBeeIds, existing, ckEpochCache.get(conversationId) ?? 1);
    return existing;
  }
  if (await haveKeyRow(beeId, conversationId)) {
    throw new Error('conversation key exists but cannot be opened on this device');
  }
  const ck = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  await sealToMembers(beeId, conversationId, memberBeeIds, ck, 1);
  return ck;
}

export async function resealConversationKey(beeId: string, conversationId: string, memberBeeIds: string[]) {
  const ck = await getConversationKey(beeId, conversationId);
  if (!ck) throw new Error('no conversation key held; cannot reseal');
  await sealToMembers(beeId, conversationId, memberBeeIds, ck, ckEpochCache.get(conversationId) ?? 1);
  return ck;
}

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
  const nextEpoch = (((data?.[0]?.epoch as number | undefined) ?? 0) as number) + 1;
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

// ── message body encrypt / decrypt ───────────────────────────────────────────
const ENC_PREFIX = 'e2ee:v1:'; // AEAD xchacha20poly1305_ietf (web-interop format)
// WAGGLES_SBFALLBACK1 — some react-native-libsodium builds do not expose the
// AEAD body cipher at runtime (crypto_aead_xchacha20poly1305_ietf_encrypt is
// undefined on device), while crypto_box_seal / crypto_secretbox ARE present.
// So the body layer prefers AEAD (keeps byte-identical interop with the web
// client) and falls back to secretbox (XSalsa20-Poly1305) when AEAD is missing.
// Same 32-byte key, same 24-byte nonce, so nothing else changes.
const ENC_PREFIX_SB = 'e2ee:sb1:';

export function isEncryptedBody(body: string): boolean {
  return typeof body === 'string' && (body.startsWith(ENC_PREFIX) || body.startsWith(ENC_PREFIX_SB));
}

// biome-ignore lint: runtime capability probe for an optional native binding
function hasAead(sodium: any): boolean {
  return typeof sodium?.crypto_aead_xchacha20poly1305_ietf_encrypt === 'function'
    && typeof sodium?.crypto_aead_xchacha20poly1305_ietf_decrypt === 'function';
}

export async function encryptBody(ck: Uint8Array, plaintext: string): Promise<string> {
  const sodium = await S();
  const msg = utf8Encode(plaintext);
  if (hasAead(sodium)) {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    // additional_data MUST be a string on the native build ('' === no AAD,
    // identical to null in libsodium, so web-client interop is preserved).
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(msg, '', null, nonce, ck);
    const packed = new Uint8Array(nonce.length + ct.length);
    packed.set(nonce, 0);
    packed.set(ct, nonce.length);
    return ENC_PREFIX + sodium.to_base64(packed, sodium.base64_variants.ORIGINAL);
  }
  // fallback: secretbox (XSalsa20-Poly1305) — 32B key, 24B nonce, like the AEAD above.
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const ct = sodium.crypto_secretbox_easy(msg, nonce, ck);
  const packed = new Uint8Array(nonce.length + ct.length);
  packed.set(nonce, 0);
  packed.set(ct, nonce.length);
  return ENC_PREFIX_SB + sodium.to_base64(packed, sodium.base64_variants.ORIGINAL);
}

export async function decryptBody(ck: Uint8Array, body: string): Promise<string> {
  const sodium = await S();
  if (body.startsWith(ENC_PREFIX_SB)) {
    const packed = sodium.from_base64(body.slice(ENC_PREFIX_SB.length), sodium.base64_variants.ORIGINAL);
    const n = sodium.crypto_secretbox_NONCEBYTES;
    const nonce = packed.slice(0, n);
    const ct = packed.slice(n);
    return utf8Decode(sodium.crypto_secretbox_open_easy(ct, nonce, ck));
  }
  const packed = sodium.from_base64(body.slice(ENC_PREFIX.length), sodium.base64_variants.ORIGINAL);
  const npub = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  const nonce = packed.slice(0, npub);
  const ct = packed.slice(npub);
  const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, '', nonce, ck);
  return utf8Decode(pt);
}

// ── file-level encryption (WAGGLES_MEDIA1) ───────────────────────────────────
// Voice notes and media are sealed under the conversation key BEFORE upload, so
// storage holds only ciphertext. Unlike encryptBody, the FILE case takes/returns
// raw bytes (nonce‖ciphertext) — no ENC_PREFIX, no base64: the packed bytes are
// what gets written to storage. Byte-exact port of TheMANUAL/TALK e2ee.encryptBytes
// (same xchacha20poly1305 AEAD as encryptBody above), adapted to react-native-libsodium.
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

// ── at-rest cache encryption (WAGGLES_CACHE_ENC1) ─────────────────────────────
// The offline cache (conversation list, message tails, outbox) holds DECRYPTED
// plaintext for offline-first UX. To keep that plaintext off disk in the clear,
// it is sealed under a device-local Cache Encryption Key (CEK) — 256-bit,
// generated once and kept in the OS keystore via expo-secure-store, exactly like
// the identity secret. The CEK never leaves the device and is not derived from,
// nor does it touch, the conversation keys — it is purely local at-rest defence.
const CACHE_KEY_STORE = 'waggles_cache_key_v1';
const CACHE_ENC_PREFIX = 'wgc1:'; // marks a sealed value; anything else = legacy/foreign

async function getCacheKey(): Promise<Uint8Array> {
  const sodium = await S();
  const raw = await SecureStore.getItemAsync(CACHE_KEY_STORE);
  if (raw) return b64Decode(raw);
  const key = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  await SecureStore.setItemAsync(CACHE_KEY_STORE, await b64Encode(key));
  return key;
}

/** Seal a cache value under the device CEK. Returns prefixed base64(nonce‖ct). */
export async function sealCache(plaintext: string): Promise<string> {
  const sodium = await S();
  const cek = await getCacheKey();
  const packed = await encryptBytes(cek, utf8Encode(plaintext));
  return CACHE_ENC_PREFIX + sodium.to_base64(packed, sodium.base64_variants.ORIGINAL);
}

/**
 * Open a sealed cache value. Returns null for a value that is not ours to read —
 * a legacy PLAINTEXT entry written before this feature, or one sealed under a
 * CEK that no longer exists (keystore cleared). Callers treat null as a cache
 * miss and re-fetch, so old plaintext entries are simply dropped, never trusted.
 */
export async function openCache(stored: string): Promise<string | null> {
  if (!stored.startsWith(CACHE_ENC_PREFIX)) return null;
  try {
    const sodium = await S();
    const cek = await getCacheKey();
    const packed = sodium.from_base64(stored.slice(CACHE_ENC_PREFIX.length), sodium.base64_variants.ORIGINAL);
    return utf8Decode(await decryptBytes(cek, packed));
  } catch {
    return null;
  }
}

/** Drop the device CEK (called on full sign-out so cached ciphertext is unreadable). */
export async function wipeCacheKey(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(CACHE_KEY_STORE);
  } catch {
    /* best-effort */
  }
}

// ── recovery code (move identity to a new device) ────────────────────────────
export async function exportRecoveryCode(beeId: string): Promise<string> {
  const sodium = await S();
  const id = await ensureIdentity(beeId);
  return sodium.to_base64(id.privateKey, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export async function importRecoveryCode(beeId: string, code: string): Promise<void> {
  const sodium = await S();
  const sk = sodium.from_base64(code.trim(), sodium.base64_variants.URLSAFE_NO_PADDING);
  const pk = sodium.crypto_scalarmult_base(sk); // X25519 public from secret
  await skPut(beeId, sk);
  await pkPut(beeId, pk);
  identityPromise.delete(beeId);
  ckCache.clear();
  await ensurePublished({ beeId, publicKey: pk, privateKey: sk });
}

// ── identity verification (safety number) ────────────────────────────────────
export async function computeSafetyNumber(beeIds: string[]): Promise<string> {
  const sodium = await S();
  const { data, error } = await db()
    .from('bee_keys')
    .select('bee_id, public_key')
    .in('bee_id', uniq(beeIds));
  if (error) throw error;
  const rows = ((data ?? []) as { bee_id: string; public_key: string }[])
    .map((r) => `${r.bee_id}:${r.public_key}`)
    .sort();
  const digest = sodium.crypto_generichash(30, utf8Encode(rows.join('|')), null);
  const groups: string[] = [];
  for (let i = 0; i < 30; i += 5) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = (n * 256 + digest[i + j]) % 100000;
    groups.push(String(n).padStart(5, '0'));
  }
  return groups.join(' ');
}

/** Wipe this device's identity + cached keys (sign-out on a shared device). */
export async function wipeDeviceIdentity(beeId: string): Promise<void> {
  identityPromise.delete(beeId);
  ckCache.clear();
  ckEpochCache.clear();
  await SecureStore.deleteItemAsync(`sk_${beeId}`).catch(() => {});
  await AsyncStorage.removeItem(`pk_${beeId}`).catch(() => {});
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
