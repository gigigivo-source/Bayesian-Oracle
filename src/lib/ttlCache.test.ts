import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cacheKeyFromUrl, createTtlCache } from "./ttlCache";

describe("createTtlCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a value while it is fresh", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    cache.set("k", "v");
    expect(cache.get("k")).toBe("v");
  });

  it("expires the value exactly at the TTL boundary", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    cache.set("k", "v");
    vi.advanceTimersByTime(999);
    expect(cache.get("k")).toBe("v");
    vi.advanceTimersByTime(2);
    expect(cache.get("k")).toBeUndefined();
  });

  it("drops an expired entry instead of leaking it", () => {
    const cache = createTtlCache<string>({ ttlMs: 100 });
    cache.set("k", "v");
    vi.advanceTimersByTime(200);
    cache.get("k"); // triggers the delete
    expect(cache.size).toBe(0);
  });

  it("setIf refuses to cache an incomplete payload", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    cache.setIf("k", "partial", false);
    expect(cache.get("k")).toBeUndefined();
  });

  it("setIf stores a complete payload", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    cache.setIf("k", "complete", true);
    expect(cache.get("k")).toBe("complete");
  });

  it("evicts the oldest entry when maxEntries is exceeded", () => {
    const cache = createTtlCache<number>({ ttlMs: 10_000, maxEntries: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
    expect(cache.get("c")).toBe(3);
  });

  it("refreshes recency on overwrite so an active key is not evicted", () => {
    const cache = createTtlCache<number>({ ttlMs: 10_000, maxEntries: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 10); // 'a' is now the newest
    cache.set("c", 3); // evicts 'b'
    expect(cache.get("a")).toBe(10);
    expect(cache.get("b")).toBeUndefined();
  });

  it("reports hit/age metadata", () => {
    const cache = createTtlCache<string>({ ttlMs: 60_000 });
    cache.set("k", "v");
    vi.advanceTimersByTime(30_000);
    const info = cache.info("k");
    expect(info.hit).toBe(true);
    expect(info.ageSeconds).toBe(30);
    expect(info.ttlMinutes).toBe(1);
  });

  it("reports a miss for an unknown key", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    expect(cache.info("missing")).toEqual({ hit: false, ageSeconds: null, ttlMinutes: 0 });
  });

  it("delete removes the entry", () => {
    const cache = createTtlCache<string>({ ttlMs: 1000 });
    cache.set("k", "v");
    cache.delete("k");
    expect(cache.get("k")).toBeUndefined();
  });
});

describe("cacheKeyFromUrl", () => {
  it("sorts query params so order does not split the cache", () => {
    const a = cacheKeyFromUrl("http://x/api/accumulator?ranking=A&save=true");
    const b = cacheKeyFromUrl("http://x/api/accumulator?save=true&ranking=A");
    expect(a).toBe(b);
  });

  it("keeps different param values in different slots", () => {
    const a = cacheKeyFromUrl("http://x/api/accumulator?ranking=A");
    const b = cacheKeyFromUrl("http://x/api/accumulator?ranking=B");
    expect(a).not.toBe(b);
  });

  it("ignores the refresh flag so a refresh overwrites the same slot", () => {
    const plain = cacheKeyFromUrl("http://x/api/fixtures?days=7");
    const refreshed = cacheKeyFromUrl("http://x/api/fixtures?days=7&refresh=true");
    expect(refreshed).toBe(plain);
  });

  it("handles a path with no query string", () => {
    expect(cacheKeyFromUrl("http://x/api/health")).toBe("/api/health");
  });

  it("accepts a URL object", () => {
    expect(cacheKeyFromUrl(new URL("http://x/api/a?b=1&a=2"))).toBe("/api/a?a=2&b=1");
  });
});
