import { describe, expect, it } from 'vitest';
import {
  HANDLE_TAKEN_MESSAGE,
  type HandleClient,
  handleFormatError,
  isHandleTaken,
  normalizeHandle,
  saveHandle,
} from './handle';

describe('normalizeHandle', () => {
  it('trims, strips one leading @, lowercases', () => {
    expect(normalizeHandle('  @Butch_1 ')).toBe('butch_1');
    expect(normalizeHandle('@@a')).toBe('@a');
  });
});

describe('handleFormatError', () => {
  it('accepts the grammar ^[a-z0-9_-]{2,30}$', () => {
    for (const h of ['ab', 'a_b-c9', 'x'.repeat(30)]) expect(handleFormatError(h)).toBeNull();
  });
  it('rejects too short, too long and bad characters with plain words', () => {
    expect(handleFormatError('a')).toMatch(/at least 2/);
    expect(handleFormatError('x'.repeat(31))).toMatch(/at most 30/);
    for (const h of ['Ab', 'a b', 'a.b', 'a@b', 'é1']) expect(handleFormatError(h)).toMatch(/lowercase letters/);
  });
});

function stub(opts: { rows?: { id: string }[]; selectError?: boolean; updateError?: { code?: string; message: string } }) {
  const sb: HandleClient = {
    from: () => ({
      select: () => ({
        eq: () => ({
          limit: async () => ({
            data: opts.selectError ? null : (opts.rows ?? []),
            error: opts.selectError ? { message: 'x' } : null,
          }),
        }),
      }),
      update: () => ({ eq: async () => ({ error: opts.updateError ?? null }) }),
    }),
  };
  return sb;
}

describe('isHandleTaken', () => {
  it('is true when a row exists, false when none, false when the lookup fails', async () => {
    expect(await isHandleTaken(stub({ rows: [{ id: '1' }] }), 'a')).toBe(true);
    expect(await isHandleTaken(stub({ rows: [] }), 'a')).toBe(false);
    expect(await isHandleTaken(stub({ selectError: true }), 'a')).toBe(false);
  });
});

describe('saveHandle', () => {
  it('resolves on success', async () => {
    await expect(saveHandle(stub({}), 'u', 'abc')).resolves.toBeUndefined();
  });
  it('maps a unique violation to the taken message', async () => {
    await expect(saveHandle(stub({ updateError: { code: '23505', message: 'dup' } }), 'u', 'abc')).rejects.toThrow(
      HANDLE_TAKEN_MESSAGE,
    );
  });
  it('maps any other error to a plain message, never the raw database text', async () => {
    await expect(saveHandle(stub({ updateError: { message: 'permission denied for table' } }), 'u', 'abc')).rejects.toThrow(
      /Could not save your username/,
    );
  });
});
