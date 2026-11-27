/*
 * WAGGLES_SPLITKEY3 — the identity-backup payload (pure; no I/O, no RPC).
 *
 * What is backed up: the device identity secret (X25519, 32 bytes) in its recovery-code form
 * (base64url, 43 chars). Conversation keys are NOT stored locally in Waggles: they are
 * re-derived by unwrapping comms_conversation_keys rows sealed to this identity's public key,
 * and every epoch a bee holds is sealed to that key. So restoring the identity restores access
 * to all of them, with no separate per-epoch bundle to keep in step.
 *
 * The payload is sealed under the session encKey (splitKey.ts sealWithEncKey) before it leaves
 * the device, so the server stores only an sk1: blob it cannot open.
 */

export const IDENTITY_PAYLOAD_VERSION = 3;

/** Build the bytes to seal from a recovery code. */
export function buildIdentityPayload(recoveryCode: string): Uint8Array {
  const code = recoveryCode.trim();
  if (!isRecoveryCodeShape(code)) throw new Error('keyBackup: not a recovery code');
  return new TextEncoder().encode(JSON.stringify({ v: IDENTITY_PAYLOAD_VERSION, id: code }));
}

/** Read the recovery code back out of an opened payload. Refuses any other version or shape. */
export function parseIdentityPayload(bytes: Uint8Array): string {
  const obj = JSON.parse(new TextDecoder().decode(bytes)) as { v?: unknown; id?: unknown };
  if (obj.v !== IDENTITY_PAYLOAD_VERSION || typeof obj.id !== 'string') {
    throw new Error('keyBackup: unknown identity payload version');
  }
  if (!isRecoveryCodeShape(obj.id)) throw new Error('keyBackup: payload carries no valid identity');
  return obj.id;
}

/** A 32-byte X25519 secret in unpadded base64url is exactly 43 characters from the URL-safe set. */
export function isRecoveryCodeShape(code: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(code);
}
