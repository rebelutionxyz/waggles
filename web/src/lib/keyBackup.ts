/*
 * WAGGLES_SPLITKEY3 — server-blind identity backup (web). Talks to the two RPCs in the
 * waggles migration draft (bee_store_key_backup / bee_read_key_backup). The server stores an
 * sk1: blob sealed under the device's split-password encKey; it cannot open it.
 *
 * Never mints an identity: every entry point checks for a local one first, so a sync can never
 * create a second keypair and orphan the first.
 */

import { getBrowserClient } from './supabase/client';
import {
  ensureIdentity,
  exportRecoveryCode,
  getDeviceId,
  hasLocalIdentity,
  importRecoveryCode,
} from './e2ee';
import { getSessionEncKey, openWithEncKey, sealWithEncKey, SPLITKEY_ARGON2ID, SPLITKEY_VERSION } from './splitKey';
import { buildIdentityPayload, parseIdentityPayload } from './keyBackupCore';

/**
 * 'stored'   backup written under this session's encKey
 * 'restored' local identity recreated from the backup (fresh device, zero clicks)
 * 'present'  a local identity already exists; nothing restored
 * 'none'     no local identity and no backup on the server
 * 'locked'   no session encKey, or the stored backup does not open with it (for example it was
 *            sealed before a password change, so it needs a device that still holds the identity)
 */
export type BackupOutcome = 'stored' | 'restored' | 'present' | 'none' | 'locked';

const KDF_TAG = { scheme: 'splitkey-v1', version: SPLITKEY_VERSION, payload: 'identity-v3', ...SPLITKEY_ARGON2ID };

/** Seal this device's identity under the session encKey and store it. Requires a local identity. */
export async function storeIdentityBackup(beeId: string): Promise<BackupOutcome> {
  if (!(await hasLocalIdentity(beeId))) return 'none';
  const encKey = getSessionEncKey();
  if (!encKey) return 'locked';
  try {
    const code = await exportRecoveryCode(beeId); // identity exists, so this does not mint
    const blob = await sealWithEncKey(encKey, buildIdentityPayload(code));
    const { error } = await getBrowserClient().rpc('bee_store_key_backup', {
      p_device_id: await getDeviceId(),
      p_backup_bundle: blob,
      p_backup_kdf: KDF_TAG,
    });
    if (error) throw new Error(error.message);
    return 'stored';
  } finally {
    encKey.fill(0);
  }
}

/** Recreate this device's identity from the server backup, if there is no local one. */
export async function restoreIdentityBackup(beeId: string): Promise<BackupOutcome> {
  if (await hasLocalIdentity(beeId)) return 'present';
  const encKey = getSessionEncKey();
  if (!encKey) return 'locked';
  try {
    const { data, error } = await getBrowserClient().rpc('bee_read_key_backup');
    if (error) throw new Error(error.message);
    const row = data as { backup_bundle?: string | null } | null;
    if (!row?.backup_bundle) return 'none';
    let code: string;
    try {
      code = parseIdentityPayload(await openWithEncKey(encKey, row.backup_bundle));
    } catch {
      // Wrong key (password changed since the backup was sealed) or a foreign blob.
      return 'locked';
    }
    await importRecoveryCode(beeId, code);
    return 'restored';
  } finally {
    encKey.fill(0);
  }
}

/**
 * Called after a password change (reset). With a local identity: re-seal under the new encKey so
 * the backup stays openable. Without one: attempt a restore; never mints an identity here.
 */
export async function syncIdentityBackup(beeId: string): Promise<BackupOutcome> {
  return (await hasLocalIdentity(beeId)) ? storeIdentityBackup(beeId) : restoreIdentityBackup(beeId);
}

/**
 * Called after sign-in or account creation, in this order so a fresh device never mints a second
 * identity over an existing backup:
 *   1. restore from the server backup if this device has no identity;
 *   2. if there is neither a local identity nor a backup (a first device), mint one now;
 *   3. store the backup under this session's encKey.
 * A 'locked' restore stops here: minting over a backup we cannot open would orphan it.
 */
export async function syncAfterSignIn(beeId: string): Promise<BackupOutcome> {
  const restored = await restoreIdentityBackup(beeId);
  if (restored === 'locked') return 'locked';
  if (restored === 'none') await ensureIdentity(beeId);
  return storeIdentityBackup(beeId);
}
