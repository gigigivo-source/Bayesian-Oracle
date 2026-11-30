// ĞIGI GIVØ — Shared resilient HTTP client.
// Protects external providers (ESPN, mesh) from 429s via:
//   • a global concurrency limiter (max N in-flight requests)
//   • retry with exponential backoff on 429 / 5xx
//   • honoring Retry-After when the provider sends it
//   • a hard per-attempt timeout so a hung upstream can never pin a slot
//   • single-flight coalescing of identical concurrent GETs
//   • a small in-memory response cache (positive *and* negative) to collapse
//     duplicate bursts and stop failure-retry storms from repeating

const MAX_CONCURRENT = Number(process.env.HTTP_MAX_CONCURRENT ?? 12);

// Hard ceiling on a single network attempt. Without this a hung upstream holds
// a concurrency slot forever and starves every other request in the process.
const ATTEMPT_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 6000);

// Ceiling on the whole call (all attempts + backoff). Guarantees a caller that
// fans out N requests can bound its own latency.
const TOTAL_TIMEOUT_MS = Number(process.env.HTTP_TOTAL_TIMEOUT_MS ?? 12000);

let inFlight = 0;
const queue: Array<() => void> = [];

// ─── Host circuit breaker ────────────────────────────────────────────────────
//
// Why this exists.
// A blocked or dead host (site.api.espn.com from a restricted network) makes
// every request to it run the full retry ladder: 3 attempts x 6s + backoff,
// capped at TOTAL_TIMEOUT_MS = 12s. Nothing remembered that the host was dead,
// so a feed that fans out over a catalogue paid that 12s over and over.
// Measured cold on the fixture sweep: UEFA block 29.6s, discovery 8.3s,
// fallbacks 8.6s — ~47s, almost all of it waiting on a host that never answered.
//
// After FAILURE_THRESHOLD consecutive transport failures a host is short-
// circuited for OPEN_MS: calls return null immediately instead of dialling.
// One success closes it again. This is a *transport* breaker only — an HTTP
// 404/500 is a live host answering and never trips it, so a genuinely empty
// competition is still fetched properly.
const HOST_FAILURE_THRESHOLD = Number(process.env.HTTP_HOST_FAILURE_THRESHOLD ?? 2);
const HOST_OPEN_MS = Number(process.env.HTTP_HOST_OPEN_MS ?? 60_000);

// ─── Latency budget (slow != dead) ───────────────────────────────────────────
//
// The breaker above only fires on FAILED requests. On a network where the host
// answers — just slowly — nothing ever trips, and a feed that fans out over 200
// competitions inherits that latency 200 times. That is the difference between
// the developer machine (host blocked -> trips in 2 calls) and a phone on a
// congested link (host alive at 4s/call -> never trips, everything times out).
//
// So we also record how long a host actually took. Once it is consistently over
// LATENCY_BUDGET_MS it is treated exactly like a dead host: skipped for
// HOST_OPEN_MS. It is a budget, not a ban — it re-probes and recovers.
const LATENCY_BUDGET_MS = Number(process.env.HTTP_LATENCY_BUDGET_MS ?? 2_500);
const LATENCY_SAMPLES = Number(process.env.HTTP_LATENCY_SAMPLES ?? 3);

interface HostLatency {
  /** Recent successful call durations (ms), newest last. */
  samples: number[];
  /** Set when the host was demoted for being slow rather than dead. */
  slowUntil: number;
}

const hostLatency = new Map<string, HostLatency>();

/** Record a successful call's duration and demote the host if it is too slow. */
function recordLatency(host: string, ms: number): void {
  const entry = hostLatency.get(host) ?? { samples: [], slowUntil: 0 };
  entry.samples.push(ms);
  if (entry.samples.length > LATENCY_SAMPLES) entry.samples.shift();

  if (entry.samples.length >= LATENCY_SAMPLES) {
    const median = [...entry.samples].sort((a, b) => a - b)[Math.floor(entry.samples.length / 2)];
    if (median > LATENCY_BUDGET_MS) {
      entry.slowUntil = Date.now() + HOST_OPEN_MS;
      entry.samples = [];
      console.warn(
        `[http] ${host} is alive but slow (median ${Math.round(median)}ms > ${LATENCY_BUDGET_MS}ms budget) — skipping it for ${Math.round(HOST_OPEN_MS / 1000)}s`,
      );
    }
  }
  hostLatency.set(host, entry);
}

function slowHostIsOpen(host: string): boolean {
  const entry = hostLatency.get(host);
  if (!entry) return false;
  if (entry.slowUntil === 0) return false;
  if (Date.now() >= entry.slowUntil) {
    entry.slowUntil = 0; // cool-down elapsed — allow a re-probe
    entry.samples = [];
    return false;
  }
  return true;
}

/**
 * Is this host currently being skipped because it is too slow?
 * Exported so routes can report *why* a source contributed nothing, instead of
 * silently returning fewer fixtures.
 */
export function isHostSkippedForLatency(hostOrUrl: string): boolean {
  const host = hostOrUrl.includes("://") ? hostOf(hostOrUrl) : hostOrUrl;
  return slowHostIsOpen(host);
}

interface HostState {
  failures: number;
  openUntil: number;
  /** For observability — surfaced in diagnostics. */
  openedAt: number | null;
}

const hostStates = new Map<string, HostState>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

function hostIsOpen(host: string): boolean {
  const state = hostStates.get(host);
  if (!state) return false;
  if (state.openUntil === 0) return false;
  if (Date.now() >= state.openUntil) {
    // Cool-down elapsed — allow one probe through (half-open).
    state.openUntil = 0;
    state.failures = 0;
    return false;
  }
  return true;
}

function recordTransportFailure(host: string): void {
  const state = hostStates.get(host) ?? { failures: 0, openUntil: 0, openedAt: null };
  state.failures++;
  if (state.failures >= HOST_FAILURE_THRESHOLD) {
    state.openUntil = Date.now() + HOST_OPEN_MS;
    state.openedAt = Date.now();
    console.warn(
      `[http] ${host} failed ${state.failures}x in a row — short-circuiting it for ${Math.round(HOST_OPEN_MS / 1000)}s`,
    );
  }
  hostStates.set(host, state);
}

function recordSuccess(host: string): void {
  const state = hostStates.get(host);
  if (!state) return;
  if (state.failures > 0 || state.openUntil > 0) {
    console.info(`[http] ${host} answered again — circuit closed`);
  }
  hostStates.delete(host);
}

/** Current breaker state, for /api/diagnostics and tests. */
export function hostBreakerSnapshot(): Array<{
  host: string;
  reason: "unreachable" | "too-slow";
  failures: number;
  openForSeconds: number;
}> {
  const dead = [...hostStates.entries()]
    .filter(([, s]) => s.openUntil > Date.now())
    .map(([host, s]) => ({
      host,
      reason: "unreachable" as const,
      failures: s.failures,
      openForSeconds: Math.max(0, Math.round((s.openUntil - Date.now()) / 1000)),
    }));
  const slow = [...hostLatency.entries()]
    .filter(([, s]) => s.slowUntil > Date.now())
    .map(([host, s]) => ({
      host,
      reason: "too-slow" as const,
      failures: 0,
      openForSeconds: Math.max(0, Math.round((s.slowUntil - Date.now()) / 1000)),
    }));
  return [...dead, ...slow];
}

/** Test seam: clear breaker state between cases. */
export function resetHostBreakers(): void {
  hostStates.clear();
  hostLatency.clear();
}

function acquire(): Promise<void> {
  if (inFlight < MAX_CONCURRENT) {
    inFlight++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}

function release(): void {
  inFlight--;
  const next = queue.shift();
  if (next) {
    inFlight++;
    next();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Short in-memory cache (per server instance) — dedupes identical GETs in a burst.
interface CacheEntry {
  at:   number;
  data: unknown;
  /** Failures are cached too, for a shorter window, to avoid retry storms. */
  ok:   boolean;
}
const memCache = new Map<string, CacheEntry>();
const MEM_TTL_MS = 60 * 1000; // 60 s for successful responses

// Negative cache: a provider that just failed 4 times will almost certainly
// fail again a second later. Remembering that for a short while turns a
// 40-second retry storm into an instant `null`.
const NEG_TTL_MS = Number(process.env.HTTP_NEGATIVE_TTL_MS ?? 20_000);

// Single-flight: identical concurrent GETs share one network round trip.
const inFlightByUrl = new Map<string, Promise<unknown>>();

interface FetchOpts {
  headers?:       Record<string, string>;
  revalidate?:    number;
  retries?:       number;
  cacheTtlMs?:    number;
  /** Per-attempt network timeout override (ms). */
  timeoutMs?:     number;
  /** Whole-call timeout override (ms). */
  totalTimeoutMs?: number;
}

function pruneCache(): void {
  if (memCache.size <= 500) return;
  const now = Date.now();
  for (const [k, v] of memCache) {
    if (now - v.at > (v.ok ? MEM_TTL_MS : NEG_TTL_MS)) memCache.delete(k);
  }
  // Still oversized (lots of fresh entries) — drop oldest insertions.
  if (memCache.size > 500) {
    const excess = memCache.size - 500;
    let i = 0;
    for (const k of memCache.keys()) {
      if (i++ >= excess) break;
      memCache.delete(k);
    }
  }
}

async function performRequest<T>(url: string, opts: FetchOpts): Promise<T | null> {
  const retries      = opts.retries ?? 2;
  const attemptMs    = opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const totalMs      = opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const deadline     = Date.now() + totalMs;
  const host         = hostOf(url);

  // Short-circuit a host that is already known dead. Returning null is exactly
  // what a failed request returns, so every caller's `.catch(() => [])` path
  // keeps working — it just no longer costs 12 seconds to find out.
  if (hostIsOpen(host) || slowHostIsOpen(host)) return null;

  await acquire();
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (Date.now() >= deadline) return null;

      const attemptStartedAt = Date.now();
      try {
        const res = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
            Accept:       "application/json",
            ...(opts.headers ?? {}),
          },
          // Bounded attempt — also bounded by the remaining total budget.
          signal: AbortSignal.timeout(Math.max(1, Math.min(attemptMs, deadline - Date.now()))),
          next: opts.revalidate !== undefined ? { revalidate: opts.revalidate } : undefined,
        });

        // Rate-limited or transient server error → back off and retry.
        if (res.status === 429 || res.status >= 500) {
          if (attempt < retries) {
            const retryAfter = Number(res.headers.get("retry-after"));
            const backoff =
              !isNaN(retryAfter) && retryAfter > 0
                ? retryAfter * 1000
                : Math.min(2000, 250 * 2 ** attempt) + Math.random() * 150;
            if (Date.now() + backoff >= deadline) return null;
            await sleep(backoff);
            continue;
          }
          return null;
        }

        // 4xx (other than 429) is a permanent answer — retrying wastes budget.
        if (!res.ok) return null;

        const data = (await res.json()) as T;
        recordSuccess(host);
        recordLatency(host, Date.now() - attemptStartedAt);
        memCache.set(url, { at: Date.now(), data, ok: true });
        pruneCache();
        return data;
      } catch {
        if (attempt < retries) {
          const backoff = Math.min(2000, 250 * 2 ** attempt) + Math.random() * 150;
          if (Date.now() + backoff >= deadline) return null;
          await sleep(backoff);
          continue;
        }
        // Out of retries on a transport error — the host itself is unreachable,
        // not answering with an error status. Count it toward the breaker.
        recordTransportFailure(host);
        return null;
      }
    }
    return null;
  } finally {
    release();
  }
}

/**
 * Resilient JSON GET. Returns parsed JSON or null (never throws).
 * Concurrency-limited, timeout-bounded, retries on 429/5xx with exponential
 * backoff, coalesces identical concurrent calls, and memoizes both successes
 * and failures for a short window.
 */
export async function resilientJson<T>(
  url:  string,
  opts: FetchOpts = {},
): Promise<T | null> {
  const ttl    = opts.cacheTtlMs ?? MEM_TTL_MS;
  const cached = memCache.get(url);
  if (cached) {
    const age = Date.now() - cached.at;
    if (cached.ok && age < ttl) return cached.data as T;
    // Negative cache hit — the upstream just failed; don't re-run the storm.
    if (!cached.ok && age < NEG_TTL_MS) return null;
  }

  // Single-flight: if the same URL is already being fetched, await that one.
  const existing = inFlightByUrl.get(url);
  if (existing) return (await existing) as T | null;

  const promise = performRequest<T>(url, opts)
    .then((data) => {
      if (data === null) {
        memCache.set(url, { at: Date.now(), data: null, ok: false });
        pruneCache();
      }
      return data;
    })
    .finally(() => {
      inFlightByUrl.delete(url);
    });

  inFlightByUrl.set(url, promise);
  return promise;
}
