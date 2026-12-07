/*
 * WAGGLES_AUTH_EMAILPW1 — username (profiles.handle) rules for sign-up.
 *
 * The database already enforces the grammar (profiles_handle_format CHECK) and uniqueness
 * (profiles_handle_key on lower(handle)), and a trigger gives every new account a handle derived
 * from its email. Sign-up asks the member to choose their own and writes it over that default.
 * This file is the client half: the same grammar, plain-word errors, and the write.
 * It is kept dependency-free so the native app can carry an identical copy.
 */

export const HANDLE_PATTERN = /^[a-z0-9_-]{2,30}$/;

/** Trim, drop one leading "@", lowercase. What the member typed -> what is stored. */
export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase();
}

/** A plain-word reason the handle cannot be used, or null when the format is fine. */
export function handleFormatError(handle: string): string | null {
  if (handle.length < 2) return 'A username needs at least 2 characters.';
  if (handle.length > 30) return 'A username can be at most 30 characters.';
  if (!HANDLE_PATTERN.test(handle)) {
    return 'Use only lowercase letters, numbers, dashes and underscores in a username.';
  }
  return null;
}

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = '23505';

export const HANDLE_TAKEN_MESSAGE = 'That username is taken. Pick another.';

interface Rows {
  data: { id: string }[] | null;
  error: { message: string } | null;
}

/** The slice of the supabase client this file touches, so tests can pass a stub. */
export interface HandleClient {
  from(table: 'profiles'): {
    select(cols: string): { eq(col: string, val: string): { limit(n: number): PromiseLike<Rows> } };
    update(values: { handle: string }): {
      eq(col: string, val: string): PromiseLike<{ error: { code?: string; message: string } | null }>;
    };
  };
}

/** True when another profile already holds this handle. A lookup failure returns false (the write still enforces it). */
export async function isHandleTaken(sb: HandleClient, handle: string): Promise<boolean> {
  const { data, error } = await sb.from('profiles').select('id').eq('handle', handle).limit(1);
  if (error) return false;
  return (data?.length ?? 0) > 0;
}

/** Write the chosen handle onto the member's own profile. Throws an Error with a plain message. */
export async function saveHandle(sb: HandleClient, userId: string, handle: string): Promise<void> {
  const { error } = await sb.from('profiles').update({ handle }).eq('id', userId);
  if (!error) return;
  if (error.code === UNIQUE_VIOLATION) throw new Error(HANDLE_TAKEN_MESSAGE);
  throw new Error('Could not save your username. You can change it later in your profile.');
}
