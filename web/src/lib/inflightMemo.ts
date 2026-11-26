/**
 * Memoise the IN-FLIGHT promise per key, not just the resolved value. Concurrent callers
 * share one factory call, so two of them cannot each mint a key or a device id before the
 * cache is set. A rejected attempt is evicted, so it is retried on the next call instead of
 * being cached forever.
 *
 * Dependency-free so it can be unit-tested without IndexedDB or the browser Supabase client.
 * Used by e2ee.ts for getDeviceId (TALK_KEYKEEP1 item 2, ported) and ensureIdentity.
 */
export function inflightMemo<K, V>(factory: (key: K) => Promise<V>) {
  const cache = new Map<K, Promise<V>>();
  return {
    get(key: K): Promise<V> {
      let p = cache.get(key);
      if (!p) {
        p = factory(key);
        cache.set(key, p);
        p.catch(() => {
          // Evict only this attempt, and only if it is still the cached one.
          if (cache.get(key) === p) cache.delete(key);
        });
      }
      return p;
    },
    /** Drop the cached attempt so the next get() runs the factory again. */
    forget(key: K): void {
      cache.delete(key);
    },
  };
}
