/*
 * WAGGLES_AUTH_EMAILPW1 — native copy of the Waggles split-password derivation
 * (web/src/lib/splitKey.ts, WAGGLES_SPLITKEY1). It MUST produce the same authKey as web for the
 * same email + password, or the same credentials work on one platform and fail on the other.
 *
 *   Argon2id(password, salt = BLAKE2b-128("waggles-v1:" + lower(trim(email))))
 *        -> 64 bytes -> HKDF-SHA512 split -> authKey (32B, sent to Supabase as the "password")
 *                                            encKey  (32B, never leaves the device)
 *
 * Differences from web, and only these:
 *  - HKDF is @noble/hashes (pure JS), because Hermes has no WebCrypto and react-native-libsodium
 *    only offers HKDF-SHA256. RFC 5869 is RFC 5869: same bytes.
 *  - libsodium is INJECTED (a minimal interface), so the unit test can run this exact code on web's
 *    libsodium and pin it to web's output. The app passes react-native-libsodium.
 *
 * KDF PARAMETERS ARE FROZEN (owner D2a): 64 MiB, 3 passes, 1 lane. No knob, no downgrade.
 * Only the sign-in / sign-up credential is ported. Identity-backup sync (encKey use) is a follow-up.
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha512 } from '@noble/hashes/sha2.js';

export const SPLITKEY_VERSION = 'waggles-v1';

/** Minimum password length (OWNER_RULING_PWRULES_20261127). */
export const PASSWORD_MIN_LENGTH = 6;

/** FROZEN Argon2id cost (owner D2a). m is KiB. */
export const SPLITKEY_ARGON2ID = Object.freeze({ m: 65536, t: 3, p: 1 });

const HKDF_INFO_AUTH = 'waggles-auth-v1';
const HKDF_INFO_ENC = 'waggles-enc-v1';

/** The slice of libsodium this file needs. Both libsodium-wrappers-sumo and react-native-libsodium satisfy it. */
export interface SplitKeySodium {
  crypto_pwhash_SALTBYTES: number;
  crypto_pwhash_ALG_ARGON2ID13: number;
  crypto_generichash(hashLength: number, message: Uint8Array, key: Uint8Array | null): Uint8Array;
  crypto_pwhash(
    keyLength: number,
    password: Uint8Array,
    salt: Uint8Array,
    opsLimit: number,
    memLimit: number,
    algorithm: number,
  ): Uint8Array;
}

export interface SplitKeys {
  /** base64url(authKey), 43 chars. This is what Supabase receives as "password". */
  authKey: string;
  /** 32 raw bytes. Device-only. */
  encKey: Uint8Array;
}

/** Lowercase + trim: "  A@B.co " and "a@b.co" derive the same keys. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** base64url without padding. Hand-rolled so it needs neither btoa nor Buffer. */
export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/**
 * Derive both halves. SLOW BY DESIGN (Argon2id 64 MiB x 3). Throws if the device cannot allocate
 * the memory; it NEVER retries with smaller params.
 */
export function deriveSplitKeys(sodium: SplitKeySodium, email: string, password: string): SplitKeys {
  const salt = sodium.crypto_generichash(
    sodium.crypto_pwhash_SALTBYTES,
    utf8(`${SPLITKEY_VERSION}:${normalizeEmail(email)}`),
    null,
  );
  let master: Uint8Array;
  try {
    master = sodium.crypto_pwhash(
      64,
      utf8(password),
      salt,
      SPLITKEY_ARGON2ID.t,
      SPLITKEY_ARGON2ID.m * 1024, // libsodium memlimit is BYTES
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
  } catch (e) {
    throw new Error(
      'This device could not secure your password right now (not enough memory). Try again, or sign in from a desktop browser.',
      { cause: e },
    );
  }
  try {
    // RFC 5869 HKDF-SHA512, empty salt (same as web's WebCrypto call).
    const auth = hkdf(sha512, master, new Uint8Array(0), utf8(HKDF_INFO_AUTH), 32);
    const enc = hkdf(sha512, master, new Uint8Array(0), utf8(HKDF_INFO_ENC), 32);
    return { authKey: toBase64Url(auth), encKey: enc };
  } finally {
    master.fill(0);
  }
}

// ── HIBP k-anonymity breach check (fails OPEN) ───────────────────────────────

export type PwnedResult = 'pwned' | 'ok' | 'unknown';

/**
 * Have I Been Pwned range API. Only the first 5 hex chars of the SHA-1 leave the device.
 * FAILS OPEN: an outage or timeout returns 'unknown' and never blocks sign-up.
 * SHA-1 is @noble/hashes (Hermes has no WebCrypto). Same logic as web's checkPwned.
 */
export async function checkPwned(
  password: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  timeoutMs = 6000,
): Promise<PwnedResult> {
  try {
    const hash = Array.from(sha1(utf8(password)), (b: number) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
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
