/**
 * WAGGLES_KEYKEEP2 - in-flight memo semantics behind getDeviceId / ensureIdentity.
 * Run: cd waggles/web && npm test
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { inflightMemo } from './inflightMemo';

/** A factory whose calls resolve only when the test releases them. */
function deferredFactory<K, V>() {
  const calls: K[] = [];
  const pending: Array<{ resolve: (v: V) => void; reject: (e: unknown) => void }> = [];
  const factory = (key: K) =>
    new Promise<V>((resolve, reject) => {
      calls.push(key);
      pending.push({ resolve, reject });
    });
  return { factory, calls, pending };
}

test('concurrent callers share ONE factory call (no double mint)', async () => {
  const { factory, calls, pending } = deferredFactory<'device', string>();
  const { get } = inflightMemo(factory);
  const a = get('device');
  const b = get('device');
  const c = get('device');
  assert.equal(calls.length, 1, 'factory runs once while in flight');
  pending[0].resolve('dev-1');
  assert.deepEqual(await Promise.all([a, b, c]), ['dev-1', 'dev-1', 'dev-1']);
});

test('after resolution the same value is returned without calling the factory again', async () => {
  const { factory, calls, pending } = deferredFactory<'device', string>();
  const { get } = inflightMemo(factory);
  const first = get('device');
  pending[0].resolve('dev-1');
  await first;
  assert.equal(await get('device'), 'dev-1');
  assert.equal(calls.length, 1);
});

test('a failed attempt is evicted and the next call retries (not cached forever)', async () => {
  const { factory, calls, pending } = deferredFactory<'device', string>();
  const { get } = inflightMemo(factory);
  const failed = get('device');
  pending[0].reject(new Error('idb unavailable'));
  await assert.rejects(failed, /idb unavailable/);
  // Let the eviction handler run before the retry.
  await Promise.resolve();
  const retried = get('device');
  assert.equal(calls.length, 2, 'factory re-runs after a failure');
  pending[1].resolve('dev-2');
  assert.equal(await retried, 'dev-2');
});

test('keys are independent: two bees never share an identity promise', async () => {
  const { factory, calls, pending } = deferredFactory<string, string>();
  const { get } = inflightMemo(factory);
  const a = get('bee-a');
  const b = get('bee-b');
  assert.deepEqual(calls, ['bee-a', 'bee-b']);
  pending[0].resolve('A');
  pending[1].resolve('B');
  assert.equal(await a, 'A');
  assert.equal(await b, 'B');
});

test('a stale rejection does not evict a newer successful attempt', async () => {
  const { factory, calls, pending } = deferredFactory<'device', string>();
  const { get } = inflightMemo(factory);
  const first = get('device');
  pending[0].reject(new Error('boom'));
  await assert.rejects(first, /boom/);
  await Promise.resolve();
  const second = get('device');
  pending[1].resolve('ok');
  await second;
  // The first attempt's catch handler has already run; the successful entry must survive.
  assert.equal(await get('device'), 'ok');
  assert.equal(calls.length, 2, 'no third factory call: the successful entry is still cached');
});
