/*
 * WAGGLES_SPLITKEY1 — split-password core for Waggles web (copy-port of the
 * constellation's shared/shell/src/splitKeyCore.ts, owner D4a).
 *
 *   Argon2id(password, salt = BLAKE2b-128("waggles-v1:" + lower(trim(email))))
 *        -> 64 bytes -> HKDF-SHA512 split ->  authKey (32B)  sent to Supabase as the "password"
 *                                              encKey  (32B)  NEVER leaves the device
 *
 * Domain separation (judgment call, recorded in the report): Waggles is its own auth realm, so
 * the salt prefix AND the HKDF info labels AND the backup AAD are all "waggles-". A Waggles
 * derivation can never equal a Honeycomb one, even for the same email and password.
 *
 * KDF PARAMETERS ARE FROZEN (owner D2a): 64 MiB, 3 passes, 1 lane. No knob, no silent
 * downgrade. A different cost is a different key and locks every bee out of their backup.
 * A future profile is a NEW version tag ("waggles-v2"), never an edit of v1.
 *
 * HKDF is WebCrypto's (RFC 5869), the same function the shell uses, because the
 * libsodium-wrappers-sumo 0.8.4 surface does not expose hkdf.
 */

import type _sodium from 'libsodium-wrappers-sumo';

export const SPLITKEY_VERSION = 'waggles-v1';

/** Minimum password length (OWNER_RULING_PWRULES_20261127). Forms and the HTML minLength both read this. */
export const PASSWORD_MIN_LENGTH = 6;

/** FROZEN Argon2id cost (owner D2a). */
export const SPLITKEY_ARGON2ID = Object.freeze({ m: 65536 /* KiB */, t: 3, p: 1 });

const HKDF_INFO_AUTH = 'waggles-auth-v1';
const HKDF_INFO_ENC = 'waggles-enc-v1';
const SEAL_AAD = 'waggles-backup-v1';
export const SEAL_PREFIX = 'sk1:';

let sodiumReady: Promise<typeof _sodium> | null = null;

/** Lazy-load libsodium (wasm) on first use. A failed load is retryable, never cached. */
export async function loadSodium(): Promise<typeof _sodium> {
  if (!sodiumReady) {
    sodiumReady = import('libsodium-wrappers-sumo').then(async (mod) => {
      await mod.default.ready;
      return mod.default;
    });
    sodiumReady.catch(() => {
      sodiumReady = null;
    });
  }
  return sodiumReady;
}

/** Lowercase + trim: "  A@B.co " and "a@b.co" derive the same keys. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** HKDF-SHA512 (RFC 5869) with an empty salt. */
async function hkdf(ikm: Uint8Array, info: string, length: number): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('splitkey: WebCrypto is unavailable in this context');
  const base = await subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-512', salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

export interface SplitKeys {
  /** base64url(authKey), 43 chars. This is what Supabase receives as "password". */
  authKey: string;
  /** 32 raw bytes. Device-only. */
  encKey: Uint8Array;
}

/**
 * Derive both halves. SLOW BY DESIGN (Argon2id 64 MiB x 3). Callers show a progress state and
 * never run two derives at once (iOS Safari memory). Throws if WASM cannot allocate 64 MiB; it
 * NEVER retries with smaller params.
 */
export async function deriveSplitKeys(email: string, password: string): Promise<SplitKeys> {
  const sodium = await loadSodium();
  const salt = sodium.crypto_generichash(
    sodium.crypto_pwhash_SALTBYTES,
    `${SPLITKEY_VERSION}:${normalizeEmail(email)}`,
    null,
  );
  let master: Uint8Array;
  try {
    master = sodium.crypto_pwhash(
      64,
      password,
      salt,
      SPLITKEY_ARGON2ID.t,
      SPLITKEY_ARGON2ID.m * 1024, // libsodium memlimit is BYTES; m is KiB
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
  } catch (e) {
    throw new Error(
      'This device could not secure your password right now (not enough memory). Try again, or sign in from a desktop browser.',
      { cause: e },
    );
  }
  try {
    const [auth, enc] = await Promise.all([
      hkdf(master, HKDF_INFO_AUTH, 32),
      hkdf(master, HKDF_INFO_ENC, 32),
    ]);
    return { authKey: toBase64Url(auth), encKey: enc };
  } finally {
    master.fill(0);
  }
}

/** Seal bytes under encKey: sk1:base64url(nonce24 || XChaCha20-Poly1305(ct||tag)). */
export async function sealWithEncKey(encKey: Uint8Array, plaintext: Uint8Array): Promise<string> {
  const sodium = await loadSodium();
  if (encKey.length !== 32) throw new Error('splitkey: encKey must be 32 bytes');
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, SEAL_AAD, null, nonce, encKey);
  const packed = new Uint8Array(nonce.length + ct.length);
  packed.set(nonce, 0);
  packed.set(ct, nonce.length);
  return SEAL_PREFIX + toBase64Url(packed);
}

/** Open a sealed blob. THROWS on a wrong key, a tampered blob, or a foreign format. */
export async function openWithEncKey(encKey: Uint8Array, blob: string): Promise<Uint8Array> {
  const sodium = await loadSodium();
  if (encKey.length !== 32) throw new Error('splitkey: encKey must be 32 bytes');
  if (!blob.startsWith(SEAL_PREFIX)) throw new Error('splitkey: not an encKey-sealed backup');
  const packed = fromBase64Url(blob.slice(SEAL_PREFIX.length));
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (packed.length <= n) throw new Error('splitkey: backup blob is truncated');
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    packed.slice(n),
    SEAL_AAD,
    packed.slice(0, n),
    encKey,
  );
}

export function isEncKeySealed(blob: string | null | undefined): boolean {
  return typeof blob === 'string' && blob.startsWith(SEAL_PREFIX);
}

// ── conversation-key bundle (carries EVERY epoch) ────────────────────────────

export interface BackupKeyEntry {
  /** conversation id */
  c: string;
  /** key epoch (a conversation can hold several) */
  e: number;
  /** base64url raw 32-byte conversation key */
  k: string;
}

export interface BackupBundle {
  v: 2;
  keys: BackupKeyEntry[];
}

export function serializeBackupBundle(keys: BackupKeyEntry[]): Uint8Array {
  const bundle: BackupBundle = { v: 2, keys };
  return new TextEncoder().encode(JSON.stringify(bundle));
}

export function parseBackupBundle(bytes: Uint8Array): BackupKeyEntry[] {
  const obj = JSON.parse(new TextDecoder().decode(bytes)) as Partial<BackupBundle>;
  if (obj.v !== 2 || !Array.isArray(obj.keys)) throw new Error('splitkey: unknown backup bundle version');
  return obj.keys.filter(
    (r): r is BackupKeyEntry =>
      !!r && typeof r.c === 'string' && Number.isInteger(r.e) && typeof r.k === 'string',
  );
}

// ── HIBP k-anonymity breach check (fails OPEN) ───────────────────────────────

export type PwnedResult = 'pwned' | 'ok' | 'unknown';

async function sha1HexUpper(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('no webcrypto');
  const digest = await subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/**
 * Have I Been Pwned range API. Only the first 5 hex chars of the SHA-1 leave the device.
 * FAILS OPEN: an outage or timeout returns 'unknown' and never blocks sign-up.
 */
export async function checkPwned(
  password: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  timeoutMs = 6000,
): Promise<PwnedResult> {
  try {
    const hash = await sha1HexUpper(password);
    const prefix = hash.slice(0, 5);
    const suffix = hash.slice(5);
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { 'Add-Padding': 'true' },
        signal: ctl?.signal,
      });
      if (!res.ok) return 'unknown';
      const text = await res.text();
      for (const line of text.split(/\r?\n/)) {
        const [sfx, count] = line.trim().split(':');
        // Padded rows carry count 0: decoys, not breach hits.
        if (sfx && sfx.toUpperCase() === suffix && Number(count) > 0) return 'pwned';
      }
      return 'ok';
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return 'unknown';
  }
}

// ── session encKey (WAGGLES_SPLITKEY3) ───────────────────────────────────────
// encKey lives in MEMORY ONLY for this page session. It is set when the password is derived
// (sign-in, create, reset), used to seal/open the identity backup, and cleared on sign-out.
// It is never written to storage, so a reload needs the password again (or the device's own
// identity), which is the intended trade: the server-blind property holds at rest.
let sessionEncKey: Uint8Array | null = null;

export function setSessionEncKey(key: Uint8Array): void {
  sessionEncKey?.fill(0);
  sessionEncKey = new Uint8Array(key);
}

export function getSessionEncKey(): Uint8Array | null {
  return sessionEncKey ? new Uint8Array(sessionEncKey) : null;
}

export function clearSessionEncKey(): void {
  sessionEncKey?.fill(0);
  sessionEncKey = null;
}
