// ─── TTL response cache for route handlers ────────────────────────────────────
//
// Why this exists
// ---------------
// /api/accumulator ran the full engine over 15 league scoreboards and up to 12
// match summaries on EVERY page load: ~86s cold on a phone. /api/fixtures was
// the same story. Nothing about an accumulator changes between two taps of the
// same tab, so recomputing it was pure waste.
//
// This is a deliberately small in-process map — not Redis, not `unstable_cache`.
// It runs on one Termux process, so one process-local map is exactly the right
// scope, and it has no dependency to install. It is NOT shared across workers;
// that is fine here because the app runs as a single `next start` process.
//
// Rules learned the hard way (see src/app/api/arbitrage/route.ts):
//   • Never cache a failure or a partial result. Caching a timeout is how one
//     cold start became an hour of "no data" for everyone.
//   • Cache the *payload*, not the Response — Response objects are single-use.
//   • Key on the full query string, so `?ranking=A` never serves `ranking=B`.

export interface TtlCacheEntry<T> {
  at: number;
  value: T;
}

export interface TtlCacheOptions {
  /** How long an entry stays fresh, in milliseconds. */
  ttlMs: number;
  /**
   * Optional cap on entries. Oldest is evicted first. Route caches key on a
   * query string, so the key space is small — a cap is just insurance.
   */
  maxEntries?: number;
}

export interface TtlCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): void;
  /** Only sets when the value was actually complete. */
  setIf(key: string, value: T, isComplete: boolean): void;
  /** Cache metadata for the response body / debugging. */
  info(key: string): { hit: boolean; ageSeconds: number | null; ttlMinutes: number };
  readonly size: number;
}

export function createTtlCache<T>(opts: TtlCacheOptions): TtlCache<T> {
  const { ttlMs, maxEntries = 50 } = opts;
  const store = new Map<string, TtlCacheEntry<T>>();

  const isFresh = (entry: TtlCacheEntry<T> | undefined): entry is TtlCacheEntry<T> =>
    entry !== undefined && Date.now() - entry.at < ttlMs;

  const cache: TtlCache<T> = {
    get(key) {
      const entry = store.get(key);
      if (!isFresh(entry)) {
        if (entry) store.delete(key);
        return undefined;
      }
      return entry.value;
    },

    set(key, value) {
      // Re-inserting moves the key to the end, so Map order stays "oldest first".
      store.delete(key);
      store.set(key, { at: Date.now(), value });
      while (store.size > maxEntries) {
        const oldest = store.keys().next();
        if (oldest.done) break;
        store.delete(oldest.value);
      }
    },

    delete(key) {
      store.delete(key);
    },

    setIf(key, value, isComplete) {
      if (isComplete) cache.set(key, value);
    },

    info(key) {
      const entry = store.get(key);
      return {
        hit: isFresh(entry),
        ageSeconds: entry ? Math.round((Date.now() - entry.at) / 1000) : null,
        ttlMinutes: Math.round(ttlMs / 60_000),
      };
    },

    get size() {
      return store.size;
    },
  };

  return cache;
}

/**
 * Stable cache key from a request URL: the path plus its sorted query params.
 * Sorting means `?a=1&b=2` and `?b=2&a=1` share an entry. `refresh` is dropped
 * so a forced refresh reads the same slot it is about to overwrite.
 */
export function cacheKeyFromUrl(url: URL | string): string {
  const u = typeof url === "string" ? new URL(url) : url;
  const params = [...u.searchParams.entries()]
    .filter(([k]) => k !== "refresh")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return params ? `${u.pathname}?${params}` : u.pathname;
}
