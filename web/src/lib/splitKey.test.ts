/**
 * WAGGLES_SPLITKEY1 — vitest unit tests for the Waggles split-key core (web/src/lib/splitKey.ts).
 * Real libsodium (Argon2id 64 MiB). Only `fetch` is mocked, for the HIBP range check.
 * Run: `npm test` in waggles/web.
 */
import { describe, it, expect } from 'vitest';
import {
  deriveSplitKeys,
  normalizeEmail,
  sealWithEncKey,
  openWithEncKey,
  isEncKeySealed,
  serializeBackupBundle,
  parseBackupBundle,
  checkPwned,
  toBase64Url,
  fromBase64Url,
  SPLITKEY_ARGON2ID,
} from './splitKey';

// Pinned Waggles v1 vector. Computed with libsodium-wrappers-sumo 1.0.22 + WebCrypto HKDF, and
// the same method reproduces the shell's pinned honeycomb-v1 vector exactly, so the method is
// verified. If this changes, every Waggles account's key changed: a breaking "waggles-v2" event,
// never an edit of v1.
const VECTOR = {
  email: 'a@b.co',
  password: 'correct horse',
  authKey: 'V5O0tdmclQPIj9W2PibEkXdnYA4PRCjRa3eovmgvzaY',
  encKeyHex: 'f54d26ff8ef44a686634bf32f13c57d12a4f2784698693522df4237a8b234f1f',
};

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('derive / split', () => {
  it('matches the pinned waggles-v1 vector', async () => {
    const k = await deriveSplitKeys(VECTOR.email, VECTOR.password);
    expect(k.authKey).toBe(VECTOR.authKey);
    expect(hex(k.encKey)).toBe(VECTOR.encKeyHex);
  });

  it('is deterministic and email case/whitespace-insensitive', async () => {
    const a = await deriveSplitKeys('a@b.co', 'correct horse');
    const b = await deriveSplitKeys('  A@B.CO ', 'correct horse');
    expect(b.authKey).toBe(a.authKey);
    expect(hex(b.encKey)).toBe(hex(a.encKey));
    expect(normalizeEmail('  A@B.CO ')).toBe('a@b.co');
  });

  it('authKey is 43-char base64url, encKey is 32 bytes, and they are independent', async () => {
    const k = await deriveSplitKeys('a@b.co', 'correct horse');
    expect(k.authKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(k.encKey.length).toBe(32);
    expect(hex(fromBase64Url(k.authKey))).not.toBe(hex(k.encKey));
  });

  it('a different password or a different email changes both halves', async () => {
    const a = await deriveSplitKeys('a@b.co', 'correct horse');
    const p = await deriveSplitKeys('a@b.co', 'correct horsf');
    const e = await deriveSplitKeys('c@b.co', 'correct horse');
    for (const o of [p, e]) {
      expect(o.authKey).not.toBe(a.authKey);
      expect(hex(o.encKey)).not.toBe(hex(a.encKey));
    }
  });

  it('cost is frozen at m=64MiB t=3 p=1', () => {
    expect(SPLITKEY_ARGON2ID).toEqual({ m: 65536, t: 3, p: 1 });
    expect(Object.isFrozen(SPLITKEY_ARGON2ID)).toBe(true);
  });
});

describe('seal / open', () => {
  const key = new Uint8Array(32).map((_, i) => i + 1);
  const other = new Uint8Array(32).map((_, i) => 255 - i);

  it('round-trips and tags the format', async () => {
    const blob = await sealWithEncKey(key, new TextEncoder().encode('hello'));
    expect(isEncKeySealed(blob)).toBe(true);
    expect(new TextDecoder().decode(await openWithEncKey(key, blob))).toBe('hello');
  });

  it('uses a fresh nonce each time', async () => {
    const a = await sealWithEncKey(key, new Uint8Array([1]));
    const b = await sealWithEncKey(key, new Uint8Array([1]));
    expect(a).not.toBe(b);
  });

  it('a wrong key throws (no partial restore)', async () => {
    const blob = await sealWithEncKey(key, new Uint8Array([1, 2, 3]));
    await expect(openWithEncKey(other, blob)).rejects.toThrow();
  });

  it('a tampered blob throws', async () => {
    const blob = await sealWithEncKey(key, new Uint8Array([1, 2, 3]));
    const raw = fromBase64Url(blob.slice(4));
    raw[raw.length - 1] ^= 1;
    await expect(openWithEncKey(key, 'sk1:' + toBase64Url(raw))).rejects.toThrow();
  });

  it('rejects a foreign blob and a truncated one', async () => {
    await expect(openWithEncKey(key, 'AAAA')).rejects.toThrow(/not an encKey-sealed/);
    await expect(openWithEncKey(key, 'sk1:AAAA')).rejects.toThrow(/truncated/);
    expect(isEncKeySealed('AAAA')).toBe(false);
    expect(isEncKeySealed(null)).toBe(false);
  });

  it('a bundle carrying two epochs of one conversation round-trips', async () => {
    const keys = [
      { c: 'conv-1', e: 1, k: toBase64Url(new Uint8Array(32).fill(1)) },
      { c: 'conv-1', e: 2, k: toBase64Url(new Uint8Array(32).fill(2)) },
      { c: 'conv-2', e: 1, k: toBase64Url(new Uint8Array(32).fill(3)) },
    ];
    const blob = await sealWithEncKey(key, serializeBackupBundle(keys));
    const back = parseBackupBundle(await openWithEncKey(key, blob));
    expect(back).toEqual(keys);
  });

  it('parseBackupBundle refuses an unknown version', () => {
    expect(() => parseBackupBundle(new TextEncoder().encode('{"v":9,"keys":[]}'))).toThrow();
  });
});

describe('checkPwned (HIBP, fails open)', () => {
  // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8 -> prefix 5BAA6, suffix 1E4C9...
  const body = (suffixLine: string) => ({
    ok: true,
    text: async () => suffixLine,
  });

  it('reports pwned when the suffix appears with a count above zero', async () => {
    const fetchImpl = (async () =>
      body('1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\n0000000000000000000000000000000000A:0')) as unknown as typeof fetch;
    expect(await checkPwned('password', fetchImpl)).toBe('pwned');
  });

  it('ignores padded decoy rows (count 0)', async () => {
    const fetchImpl = (async () =>
      body('1E4C9B93F3F0682250B6CF8331B7EE68FD8:0')) as unknown as typeof fetch;
    expect(await checkPwned('password', fetchImpl)).toBe('ok');
  });

  it('fails open on a network error or a non-ok response', async () => {
    const boom = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const notOk = (async () => ({ ok: false, text: async () => '' })) as unknown as typeof fetch;
    expect(await checkPwned('password', boom)).toBe('unknown');
    expect(await checkPwned('password', notOk)).toBe('unknown');
  });
});
