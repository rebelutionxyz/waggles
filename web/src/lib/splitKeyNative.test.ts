/**
 * WAGGLES_AUTH_EMAILPW1 — the done-test for native sign-in. Runs the NATIVE derivation
 * (waggles/src/lib/splitKeyCore.ts, HKDF via @noble/hashes) on web's libsodium and pins its output
 * to the web derivation (splitKey.ts, WebCrypto HKDF) and to the frozen waggles-v1 vector.
 * If this fails, native and web would derive different credentials: do not ship.
 * Run: `npm test` in waggles/web.
 */
import { describe, it, expect } from 'vitest';
import { deriveSplitKeys as deriveWeb, loadSodium } from './splitKey';
import {
  deriveSplitKeys as deriveNative,
  toBase64Url,
  type SplitKeySodium,
} from '../../../src/lib/splitKeyCore';
import * as nativeHandle from '../../../src/lib/handle';
import * as webHandle from './handle';

// Same pinned vector as splitKey.test.ts.
const VECTOR = {
  email: 'a@b.co',
  password: 'correct horse',
  authKey: 'V5O0tdmclQPIj9W2PibEkXdnYA4PRCjRa3eovmgvzaY',
  encKeyHex: 'f54d26ff8ef44a686634bf32f13c57d12a4f2784698693522df4237a8b234f1f',
};
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('native derivation == web derivation', () => {
  it('matches the pinned waggles-v1 vector', async () => {
    const sodium = (await loadSodium()) as unknown as SplitKeySodium;
    const k = deriveNative(sodium, VECTOR.email, VECTOR.password);
    expect(k.authKey).toBe(VECTOR.authKey);
    expect(hex(k.encKey)).toBe(VECTOR.encKeyHex);
  });

  it('equals web for a non-ASCII password and a messy email', async () => {
    const sodium = (await loadSodium()) as unknown as SplitKeySodium;
    const email = '  Zoë.Test@Example.COM ';
    const password = 'pässwörd ✓ 日本語';
    const n = deriveNative(sodium, email, password);
    const w = await deriveWeb(email, password);
    expect(n.authKey).toBe(w.authKey);
    expect(hex(n.encKey)).toBe(hex(w.encKey));
  });
});

describe('native helpers', () => {
  it('toBase64Url matches Buffer base64url for every tail length', () => {
    for (const len of [0, 1, 2, 3, 4, 31, 32, 33]) {
      const b = new Uint8Array(len).map((_, i) => (i * 37 + 11) & 255);
      expect(toBase64Url(b)).toBe(Buffer.from(b).toString('base64url'));
    }
  });

  it('native handle rules are identical to web', () => {
    for (const h of ['', 'a', 'ab', 'Ab', 'a b', 'ok_name-1', 'x'.repeat(31), '@Bee']) {
      expect(nativeHandle.handleFormatError(nativeHandle.normalizeHandle(h))).toBe(
        webHandle.handleFormatError(webHandle.normalizeHandle(h)),
      );
    }
    expect(nativeHandle.HANDLE_TAKEN_MESSAGE).toBe(webHandle.HANDLE_TAKEN_MESSAGE);
  });
});

describe('native checkPwned', () => {
  // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
  it('asks for the right 5-char prefix and reports pwned / ok / unknown', async () => {
    const { checkPwned } = await import('../../../src/lib/splitKeyCore');
    let url = '';
    const hit = (async (u: string) => {
      url = u;
      return { ok: true, text: async () => '1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\nAAA:0' };
    }) as unknown as typeof fetch;
    expect(await checkPwned('password', hit)).toBe('pwned');
    expect(url).toBe('https://api.pwnedpasswords.com/range/5BAA6');
    const decoy = (async () => ({
      ok: true,
      text: async () => '1E4C9B93F3F0682250B6CF8331B7EE68FD8:0',
    })) as unknown as typeof fetch;
    expect(await checkPwned('password', decoy)).toBe('ok');
    const boom = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await checkPwned('password', boom)).toBe('unknown');
  });
});
