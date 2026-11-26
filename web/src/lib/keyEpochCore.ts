/**
 * TALK_KEYROT1 — conversation-key EPOCH logic (pure: no DB, no IndexedDB, no sodium).
 *
 * Owner ruling OWNER_RULING_TALK_V1_20261126 2a: when a member is removed (or leaves),
 * a remaining member's client mints a fresh content key at epoch+1, seals it ONLY to
 * the remaining members' devices, and sends under it from then on. Old epochs stay so
 * history still opens. This file is the testable heart; the DB/crypto orchestration
 * that uses it lives in e2ee.ts (rotateConversationKey) and data/supabase.ts.
 *
 * Message bodies carry NO epoch (`e2ee:v1:` + nonce||ct) and comms_send does not stamp
 * comms_messages.key_epoch, so a reader opens a message by trying the epochs it holds,
 * newest first. XChaCha20-Poly1305 authenticates, so a wrong key fails cleanly (never
 * decrypts to garbage) and trial decryption is safe.
 */

/** epoch -> content key, for one conversation, as opened on THIS device. */
export type Keyring = Map<number, Uint8Array>;

/** Next epoch to mint: one past the highest epoch the rotator can see (1 when none). */
export function nextEpoch(epochs: Iterable<number>): number {
  let max = 0;
  for (const e of epochs) if (Number.isFinite(e) && e > max) max = e;
  return max + 1;
}

/** The epoch + key a sender must encrypt under: the NEWEST one this device holds. */
export function newestKey(ring: Keyring): { epoch: number; ck: Uint8Array } | null {
  let best = 0;
  for (const e of ring.keys()) if (e > best) best = e;
  if (!best) return null;
  return { epoch: best, ck: ring.get(best) as Uint8Array };
}

/** Epochs in trial order: newest first. */
export function epochsNewestFirst(ring: Keyring): number[] {
  return Array.from(ring.keys()).sort((a, b) => b - a);
}

/**
 * Open a message under whichever held epoch it was sealed with. `open` is the AEAD
 * decrypt (throws on a wrong key). Throws the last error when no held epoch opens it,
 * so the caller can distinguish "undecryptable" from "no key yet" (empty ring).
 */
export async function decryptAnyEpoch<T>(
  ring: Keyring,
  open: (ck: Uint8Array) => T | Promise<T>,
): Promise<{ value: T; epoch: number }> {
  let last: unknown = new Error('no conversation key held');
  for (const epoch of epochsNewestFirst(ring)) {
    try {
      return { value: await open(ring.get(epoch) as Uint8Array), epoch };
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

export interface DeviceKeyLike {
  beeId: string;
  deviceId: string;
}

/**
 * Seal targets for a rotation: ONLY devices of the remaining members. A removed
 * member's devices are dropped here even if their bee_keys rows still exist — this is
 * the key cut. Order is stable; duplicates (bee, device) collapse.
 */
export function rotationTargets<K extends DeviceKeyLike>(
  remainingMemberBeeIds: string[],
  deviceKeys: K[],
): K[] {
  const keep = new Set(remainingMemberBeeIds);
  const seen = new Set<string>();
  const out: K[] = [];
  for (const k of deviceKeys) {
    if (!keep.has(k.beeId)) continue;
    const id = `${k.beeId}\u0000${k.deviceId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(k);
  }
  return out;
}

/**
 * Race handling after a rotation attempt was refused because the epoch is taken (two
 * removals at once, or a leave-rotation racing a removal-rotation). The loser NEVER
 * overwrites the winner's epoch and cannot tell whether the winner covered everyone it
 * must, so it re-reads and rotates again one past the highest epoch now visible - an
 * extra epoch is harmless (history keeps opening), a missed exclusion is not.
 * Returns the epoch to try next, or null once `maxAttempts` is spent.
 */
export function nextAttemptEpoch(seenHighest: number, attempt: number, maxAttempts = 3): number | null {
  if (attempt >= maxAttempts) return null;
  return seenHighest + 1;
}

/**
 * Should this sender rotate before sending? The server marks `key_rotation_needed`
 * on removal/leave; a client also remembers a rotation it could not finish. A sender
 * that holds NO key must never rotate (minting would orphan history).
 */
export function shouldRotate(args: {
  serverFlag: boolean;
  localPending: boolean;
  holdsKey: boolean;
}): boolean {
  return args.holdsKey && (args.serverFlag || args.localPending);
}
