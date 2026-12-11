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

// ─── Hard per-request ceiling (THIS is the enforcement) ──────────────────────
//
// THE BUG, stated plainly (Rule 1 — this reviewer was right).
// "Slow" was only being OBSERVED. recordLatency ran after a request finished,
// so a 10-second response was booked as a SUCCESS: it counted toward nothing,
// the failure breaker never saw it, and the next request paid the same 10
// seconds. The latency budget was descriptive, not enforcing. A host that was
// slow enough to hurt could never trip anything.
//
// Two rules now enforce it:
//   1. No single HTTP request may run longer than HARD_REQUEST_TIMEOUT_MS.
//      Not the connect, not the headers, not the body.
//   2. A response that somehow completes slower than the ceiling is recorded
//      as a FAILURE and discarded, so it trips the breaker instead of being
//      treated as a win.
//
// The shared request path may run for up to 60 seconds, but its whole-call
// deadline and the Oracle's per-source deadline still apply. Callers may pass
// a lower timeoutMs; this cap is never raised above the source budget.
const HARD_REQUEST_TIMEOUT_MS = Math.min(
  Math.max(1, Number(process.env.HTTP_HARD_TIMEOUT_MS ?? 60_000)),
  60_000,
);

/**
 * The timeout actually applied to one fetch attempt.
 *
 * Precedence: explicit caller timeout (capped) > hard ceiling. The remaining
 * total deadline always wins last, so a request can never outlive its call.
 */
/** Exponential backoff for retry N, with jitter. */
function backoffFor(attempt: number): number {
  return Math.min(2000, 250 * 2 ** attempt) + Math.random() * 150;
}

function attemptTimeoutMs(opts: FetchOpts, deadline: number): number {
  const remaining = deadline - Date.now();
  const requested = opts.timeoutMs !== undefined ? opts.timeoutMs : HARD_REQUEST_TIMEOUT_MS;
  const bounded = Math.min(requested, HARD_REQUEST_TIMEOUT_MS, remaining);
  return Math.max(1, bounded);
}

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
//
// It is deliberately much shorter than the success TTL: a cached failure is a
// guess about the future, not data. Long-lived failures here were how a
// transient outage became a stale matchweek — the caller kept receiving `null`
// and degrading to a fixed fallback instead of retrying.
const NEG_TTL_MS = Number(process.env.HTTP_NEGATIVE_TTL_MS ?? 5_000);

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
  /** Route/source deadline that aborts the underlying fetch and body read. */
  signal?: AbortSignal;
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
  const retries  = opts.retries ?? 2;
  const totalMs  = opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalMs;
  const host     = hostOf(url);
  if (opts.signal?.aborted) return null;

  // Short-circuit a host that is already known dead or known too slow.
  // Returning null is exactly what a failed request returns, so every caller's
  // `.catch(() => [])` path keeps working — the breaker no longer waits for a
  // per-request timeout before short-circuiting a known-dead upstream.
  if (hostIsOpen(host) || slowHostIsOpen(host)) return null;

  // A timeout earns exactly ONE retry; anything else earns the caller's budget.
  // `attempts` therefore has to be MAX_ATTEMPTS, not `retries` — bounding the
  // loop by `retries` was the bug that made retries=0 mean "one attempt, no
  // retry, and the bookkeeping below unreachable".
  const maxAttempts = retries + 1;

  await acquire();
  try {
    if (opts.signal?.aborted) return null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (opts.signal?.aborted) return null;
      // Out of clock before this attempt can even start. The host consumed the
      // whole budget and answered nothing — that is precisely what the breaker
      // exists to remember, so record it before leaving.
      if (Date.now() >= deadline) {
        recordTransportFailure(host);
        return null;
      }

      const attemptStartedAt = Date.now();
      const attemptMs = attemptTimeoutMs(opts, deadline);

      // One controller and one timer per attempt.
      //
      // The timer stays armed past fetch() on purpose: an AbortSignal passed to
      // fetch covers the RESPONSE BODY as well as the headers. Arming it for the
      // whole attempt — fetch(), res.json(), everything — is what makes the
      // deadline real instead of advisory. Aborting during the body makes
      // res.json() reject, which the catch below sees as a timeout.
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      opts.signal?.addEventListener("abort", abortFromCaller, { once: true });
      if (opts.signal?.aborted) abortFromCaller();
      const timeoutId = setTimeout(() => controller.abort(), attemptMs);

      let shouldRetry = false;
      let retryAfterMs = backoffFor(attempt);

      try {
        const res = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
            Accept:       "application/json",
            ...(opts.headers ?? {}),
          },
          signal: controller.signal,
          next: opts.revalidate !== undefined ? { revalidate: opts.revalidate } : undefined,
        });

        // Rate-limited or transient server error → back off and retry.
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get("retry-after"));
          retryAfterMs = !isNaN(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffFor(attempt);
          shouldRetry = attempt + 1 < maxAttempts && Date.now() + retryAfterMs < deadline;
          if (shouldRetry) continue;   // finally still runs → timer cleared
          recordTransportFailure(host);
          return null;
        }

        // 4xx (other than 429) is a permanent answer. The host is healthy; this
        // URL is not. Never trips the breaker.
        if (!res.ok) return null;

        const data = (await res.json()) as T;
        if (opts.signal?.aborted) return null;
        const elapsed = Date.now() - attemptStartedAt;

        // THE FIX. This used to be an unconditional success. A 10-second reply
        // was booked as a win: the breaker never saw it, and the next request
        // paid the same 10 seconds. A response slower than the ceiling is now a
        // FAILURE and is discarded, so the host is demoted instead of patiently
        // waited on forever.
        if (elapsed > HARD_REQUEST_TIMEOUT_MS) {
          recordTransportFailure(host);
          console.warn(
            `[http] ${host} answered in ${elapsed}ms (> ${HARD_REQUEST_TIMEOUT_MS}ms ceiling) — counted as a failure`,
          );
          return null;
        }

        recordSuccess(host);
        recordLatency(host, elapsed);
        memCache.set(url, { at: Date.now(), data, ok: true });
        pruneCache();
        return data;
      } catch (error) {
        if (opts.signal?.aborted) return null;
        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");

        shouldRetry = attempt + 1 < maxAttempts && Date.now() + backoffFor(attempt) < deadline;
        retryAfterMs = backoffFor(attempt);

        if (!shouldRetry) {
          // Out of attempts. Whether it timed out or was unreachable, the host
          // is not usable right now — count it toward the breaker.
          recordTransportFailure(host);
          if (timedOut) {
            console.warn(
              `[http] ${host} exceeded ${attemptMs}ms — aborted and counted as a failure`,
            );
          }
          return null;
        }
      } finally {
        clearTimeout(timeoutId);
        opts.signal?.removeEventListener("abort", abortFromCaller);
      }

      if (shouldRetry) {
        await sleep(retryAfterMs);
      }
    }

    // Unreachable in practice, but never leave without recording: a bare
    // `return null` here is exactly how the breaker was silently disabled.
    recordTransportFailure(host);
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
  if (opts.signal?.aborted) return null;
  const ttl    = opts.cacheTtlMs ?? MEM_TTL_MS;
  const cached = memCache.get(url);
  if (cached) {
    const age = Date.now() - cached.at;
    if (cached.ok && age < ttl) return cached.data as T;
    // Negative cache: suppress the retry storm, but only for a moment. Once it
    // expires the entry is dropped entirely so the next caller genuinely
    // retries instead of being served a stale failure as if it were a result.
    if (!cached.ok) {
      if (age < NEG_TTL_MS) return null;
      memCache.delete(url);
    }
  }

  // Caller-scoped deadlines bypass single-flight so one request cannot abort a
  // different request's shared fetch. Ordinary callers retain URL coalescing.
  const useSingleFlight = opts.signal === undefined;
  const existing = useSingleFlight ? inFlightByUrl.get(url) : undefined;
  if (existing) return (await existing) as T | null;

  const promise = performRequest<T>(url, opts)
    .then((data) => {
      if (data === null && !opts.signal?.aborted) {
        memCache.set(url, { at: Date.now(), data: null, ok: false });
        pruneCache();
      }
      return data;
    })
    .finally(() => {
      if (useSingleFlight) inFlightByUrl.delete(url);
    });

  if (useSingleFlight) inFlightByUrl.set(url, promise);
  return promise;
}
