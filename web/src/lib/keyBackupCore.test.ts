/**
 * WAGGLES_SPLITKEY3 — vitest for the identity-backup payload (keyBackupCore.ts) and its seal.
 * Real libsodium for the seal; no RPC. Run: `npm test` in waggles/web.
 */
import { describe, it, expect } from 'vitest';
import { buildIdentityPayload, parseIdentityPayload, isRecoveryCodeShape } from './keyBackupCore';
import { openWithEncKey, sealWithEncKey } from './splitKey';

// A 32-byte X25519 secret in unpadded base64url is 43 characters.
const CODE = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA'; // 43 chars
const OTHER = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8'; // 43 chars

describe('isRecoveryCodeShape', () => {
  it('accepts exactly 43 base64url characters', () => {
    expect(CODE.length).toBe(43);
    expect(isRecoveryCodeShape(CODE)).toBe(true);
  });

  it('refuses padding, wrong length, and non-URL-safe characters', () => {
    expect(isRecoveryCodeShape(CODE + '=')).toBe(false);
    expect(isRecoveryCodeShape(CODE.slice(1))).toBe(false);
    expect(isRecoveryCodeShape(CODE.replace('A', '+'))).toBe(false);
    expect(isRecoveryCodeShape('')).toBe(false);
  });
});

describe('identity payload', () => {
  it('round-trips a recovery code', () => {
    expect(parseIdentityPayload(buildIdentityPayload(CODE))).toBe(CODE);
  });

  it('trims surrounding whitespace on build', () => {
    expect(parseIdentityPayload(buildIdentityPayload(`  ${CODE}\n`))).toBe(CODE);
  });

  it('refuses to build from something that is not a recovery code', () => {
    expect(() => buildIdentityPayload('not a code')).toThrow(/not a recovery code/);
  });

  it('refuses a payload of another version (for example a v2 conversation bundle)', () => {
    const v2 = new TextEncoder().encode(JSON.stringify({ v: 2, keys: [] }));
    expect(() => parseIdentityPayload(v2)).toThrow(/unknown identity payload version/);
  });

  it('refuses a v3 payload that carries no valid identity', () => {
    const bad = new TextEncoder().encode(JSON.stringify({ v: 3, id: 'short' }));
    expect(() => parseIdentityPayload(bad)).toThrow(/no valid identity/);
  });
});

describe('identity payload sealed under the session encKey', () => {
  const encKey = new Uint8Array(32).map((_, i) => i + 7);

  it('opens with the same encKey and recovers the code', async () => {
    const blob = await sealWithEncKey(encKey, buildIdentityPayload(CODE));
    expect(blob.startsWith('sk1:')).toBe(true);
    expect(parseIdentityPayload(await openWithEncKey(encKey, blob))).toBe(CODE);
  });

  it('does NOT open under a different encKey (a password change without re-seal)', async () => {
    const blob = await sealWithEncKey(encKey, buildIdentityPayload(CODE));
    const newKey = new Uint8Array(32).map((_, i) => 200 - i);
    await expect(openWithEncKey(newKey, blob)).rejects.toThrow();
  });

  it('re-sealing the same identity under a new encKey gives a blob only the new key opens', async () => {
    const newKey = new Uint8Array(32).map((_, i) => 200 - i);
    const resealed = await sealWithEncKey(newKey, buildIdentityPayload(OTHER));
    expect(parseIdentityPayload(await openWithEncKey(newKey, resealed))).toBe(OTHER);
    await expect(openWithEncKey(encKey, resealed)).rejects.toThrow();
  });
});
