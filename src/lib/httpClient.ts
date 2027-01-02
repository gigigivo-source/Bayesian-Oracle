import { diagnosticCacheMap, isDiagnosticReadOnly, recordDiagnosticBackgroundObservation } from "./diagnosticReadOnly";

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
const MAX_EXTERNAL_CALL_MS = 30_000;
/** Every V8 provider, including ESPN, uses the same 30-second response window. */
export const ESPN_REQUEST_TIMEOUT_MS = 30_000;
const ESPN_HOSTS = new Set(["sports.core.api.espn.com", "site.api.espn.com"]);

function isEspnHost(host: string): boolean {
  return ESPN_HOSTS.has(host.toLowerCase());
}

function configuredTimeoutMs(
  raw: string | undefined,
  fallback: number,
  ceiling = MAX_EXTERNAL_CALL_MS,
): number {
  const parsed = Number(raw ?? fallback);
  const requested = Number.isFinite(parsed) ? parsed : fallback;
  return Math.max(1, Math.min(requested, ceiling));
}

// All providers use the same 30-second ceiling. Environment and per-call
// overrides cannot exceed it, including for ESPN's public API hosts.
const ATTEMPT_TIMEOUT_MS = configuredTimeoutMs(process.env.HTTP_TIMEOUT_MS, MAX_EXTERNAL_CALL_MS);
const TOTAL_TIMEOUT_MS = configuredTimeoutMs(process.env.HTTP_TOTAL_TIMEOUT_MS, MAX_EXTERNAL_CALL_MS);

// ─── Hard per-request ceiling (THIS is the enforcement) ──────────────────────
//
// THE BUG, stated plainly (Rule 1 — this reviewer was right).
// "Slow" was only being OBSERVED. recordLatency ran after a request finished,
// so a 10-second response was booked as a SUCCESS: it counted toward nothing,
// the failure breaker never saw it, and the next request paid the same 10
// seconds. The latency budget was descriptive, not enforcing. A host that was
// slow enough to hurt could never trip anything.
//
// Two rules enforce the effective host-specific ceiling:
//   1. No single HTTP request may run longer than its host's hard timeout.
//      Not the connect, not the headers, not the body.
//   2. A response that somehow completes slower than the ceiling is recorded
//      as a FAILURE and discarded, so it trips the breaker instead of being
//      treated as a win. Every provider uses the same 30-second ceiling.
const HARD_REQUEST_TIMEOUT_MS = configuredTimeoutMs(process.env.HTTP_HARD_TIMEOUT_MS, MAX_EXTERNAL_CALL_MS);

function requestTimeoutLimitMs(host: string): number {
  return isEspnHost(host) ? ESPN_REQUEST_TIMEOUT_MS : HARD_REQUEST_TIMEOUT_MS;
}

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

function attemptTimeoutMs(opts: FetchOpts, deadline: number, host: string): number {
  const remaining = deadline - Date.now();
  const hostLimit = requestTimeoutLimitMs(host);
  const hostDefault = isEspnHost(host) ? ESPN_REQUEST_TIMEOUT_MS : ATTEMPT_TIMEOUT_MS;
  const requested = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs! : hostDefault;
  const bounded = Math.min(requested, hostLimit, remaining);
  return Math.max(1, bounded);
}

let inFlight = 0;
interface QueueWaiter {
  resolve: (acquired: boolean) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}
const queue: QueueWaiter[] = [];

// ─── Host circuit breaker ────────────────────────────────────────────────────
//
// Why this exists.
// A blocked or dead host (site.api.espn.com from a restricted network) used to
// make every request run its full retry ladder before the caller could move on.
// The bounded call deadline now caps that wait, while the breaker remembers a
// host that has failed twice so later requests can fail soft immediately.
// Measured cold on the fixture sweep: UEFA block 29.6s, discovery 8.3s,
// fallbacks 8.6s — ~47s, almost all of it waiting on a host that never answered.
//
// After FAILURE_THRESHOLD consecutive transport failures a host is short-
// circuited for OPEN_MS: calls return null immediately instead of dialling.
// One success closes it again. This is a *transport* breaker only — an HTTP
// 404/500 is a live host answering and never trips it, so a genuinely empty
// competition is still fetched properly.
const HOST_FAILURE_THRESHOLD = 2;
const HOST_OPEN_MS = Number(process.env.HTTP_HOST_OPEN_MS ?? 60_000);

// ─── Latency budget (slow != dead) ───────────────────────────────────────────
//
// The breaker above only fires on FAILED requests. On a network where the host
// answers — just slowly — nothing ever trips, and a feed that fans out over 200
// competitions inherits that latency 200 times. That is the difference between
// the developer machine (host blocked -> trips in 2 calls) and a phone on a
// congested link (host alive at 4s/call -> never trips, everything times out).
//
// So we also record how long a host actually took. Generic hosts are skipped
// after repeated responses over LATENCY_BUDGET_MS; ESPN's 30s request allowance
// has a matching latency budget so a valid slow response doesn't immediately
// reopen its circuit. Both budgets re-probe and recover rather than banning.
const LATENCY_BUDGET_MS = Number(process.env.HTTP_LATENCY_BUDGET_MS ?? 2_500);
const LATENCY_SAMPLES = Number(process.env.HTTP_LATENCY_SAMPLES ?? 3);

function latencyBudgetForHost(host: string): number {
  return isEspnHost(host) ? ESPN_REQUEST_TIMEOUT_MS : LATENCY_BUDGET_MS;
}

interface HostLatency {
  /** Recent successful call durations (ms), newest last. */
  samples: number[];
  /** Set when the host was demoted for being slow rather than dead. */
  slowUntil: number;
}

const hostLatency = diagnosticCacheMap<string, HostLatency>();

/** Record a successful call's duration and demote the host if it is too slow. */
function recordLatency(host: string, ms: number): void {
  if (isDiagnosticReadOnly()) return;
  const latencyBudgetMs = latencyBudgetForHost(host);
  const entry = hostLatency.get(host) ?? { samples: [], slowUntil: 0 };
  entry.samples.push(ms);
  if (entry.samples.length > LATENCY_SAMPLES) entry.samples.shift();

  if (entry.samples.length >= LATENCY_SAMPLES) {
    const median = [...entry.samples].sort((a, b) => a - b)[Math.floor(entry.samples.length / 2)];
    if (median > latencyBudgetMs) {
      entry.slowUntil = Date.now() + HOST_OPEN_MS;
      entry.samples = [];
      console.warn(
        `[http] ${host} is alive but slow (median ${Math.round(median)}ms > ${latencyBudgetMs}ms budget) — skipping it for ${Math.round(HOST_OPEN_MS / 1000)}s`,
      );
    }
  }

  // A caller that explicitly probes a host during its cooldown has fresh
  // evidence. One response back inside budget is enough to close the slow
  // circuit; a successful but still-slow response continues to honor it.
  if (ms <= latencyBudgetMs && entry.slowUntil > Date.now()) {
    entry.slowUntil = 0;
    entry.samples = [];
    console.info(`[http] ${host} answered within the latency budget — slow circuit closed`);
  }
  hostLatency.set(host, entry);
}

function slowHostIsOpen(host: string): boolean {
  if (isDiagnosticReadOnly()) return false;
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

const hostStates = diagnosticCacheMap<string, HostState>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

function hostIsOpen(host: string): boolean {
  if (isDiagnosticReadOnly()) return false;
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
  if (isDiagnosticReadOnly()) return;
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
  if (isDiagnosticReadOnly()) return;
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

function acquire(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  // Do not mutate the process-global queue for a diagnostic request. Provider
  // fan-out remains bounded by the engine/source deadlines.
  if (isDiagnosticReadOnly()) return Promise.resolve(true);
  if (inFlight < MAX_CONCURRENT) {
    inFlight++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter: QueueWaiter = { resolve, signal };
    queue.push(waiter);
    if (signal) {
      waiter.onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index < 0) return;
        queue.splice(index, 1);
        if (waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
        resolve(false);
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      if (signal.aborted) waiter.onAbort();
    }
  });
}

function release(): void {
  if (isDiagnosticReadOnly()) return;
  inFlight--;
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
    }
    if (next.signal?.aborted) {
      next.resolve(false);
      continue;
    }
    inFlight++;
    next.resolve(true);
    break;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) finish(false);
  });
}

// Short in-memory cache (per server instance) — dedupes identical GETs in a burst.
interface CacheEntry {
  at:   number;
  data: unknown;
  /** Whether the provider returned a successful JSON response (including JSON null). */
  kind: "response" | "transport-error" | "http-error";
}
const memCache = diagnosticCacheMap<string, CacheEntry>();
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
const inFlightByUrl = diagnosticCacheMap<string, Promise<unknown>>();
// Signal-bound callers only share work when they share the exact cancellation
// scope; aborting one request must not cancel an unrelated caller's flight.
const inFlightBySignal = new WeakMap<AbortSignal, Map<string, Promise<unknown>>>();

export interface ResilientJsonOptions {
  headers?:       Record<string, string>;
  revalidate?:    number;
  retries?:       number;
  cacheTtlMs?:    number;
  /** Bypass the in-memory and framework fetch caches for an explicit refresh. */
  forceRefresh?:  boolean;
  /** Bypass memory-cache reads and in-flight coalescing for a strict fresh request. */
  bypassSingleFlight?: boolean;
  /** Observe immediately before each actual network attempt. */
  onRequest?: () => void;
  /** Per-attempt network timeout override (ms), capped at 30 seconds for every provider. */
  timeoutMs?:     number;
  /** Whole-call timeout override (ms), capped at 30 seconds for every provider. */
  totalTimeoutMs?: number;
  /** Cancel this caller's request without cancelling unrelated shared requests. */
  signal?: AbortSignal;
  /** Make an explicit recovery attempt even while either host breaker is open. */
  bypassHostBreaker?: boolean;
  /** Observe the raw response for provider metadata without bypassing the breaker. */
  onResponse?: (response: Response) => void;
}

type FetchOpts = ResilientJsonOptions;

/**
 * Result of a resilient JSON request. A successful JSON `null` is a response,
 * not a transport failure; callers that need exhaustion provenance can keep
 * those cases distinct instead of treating every soft-fail null as no-data.
 */
export type ResilientJsonOutcome<T> =
  | { kind: "response"; data: T | null }
  | { kind: "transport-error"; data: null }
  | { kind: "http-error"; data: null }
  | { kind: "cancelled"; data: null };

function pruneCache(): void {
  if (isDiagnosticReadOnly() || memCache.size <= 500) return;
  const now = Date.now();
  for (const [k, v] of memCache) {
    const ttl = v.kind === "response" ? MEM_TTL_MS : NEG_TTL_MS;
    if (now - v.at > ttl) memCache.delete(k);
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

async function performRequest<T>(url: string, opts: FetchOpts): Promise<ResilientJsonOutcome<T>> {
  const retries = Math.max(0, Math.floor(opts.retries ?? 2));
  const host = hostOf(url);
  const espnHost = isEspnHost(host);
  const totalTimeoutCeilingMs = espnHost ? ESPN_REQUEST_TIMEOUT_MS : MAX_EXTERNAL_CALL_MS;
  const totalTimeoutFallbackMs = espnHost ? ESPN_REQUEST_TIMEOUT_MS : TOTAL_TIMEOUT_MS;
  const totalMs = configuredTimeoutMs(
    opts.totalTimeoutMs?.toString(),
    totalTimeoutFallbackMs,
    totalTimeoutCeilingMs,
  );
  const requestTimeoutLimit = requestTimeoutLimitMs(host);
  const deadline = Date.now() + totalMs;

  if (opts.signal?.aborted) return { kind: "cancelled", data: null };
  // A breaker-open host is not exhausted. It was skipped because prior
  // transport failures made it temporarily ineligible.
  if (!isDiagnosticReadOnly() && !opts.bypassHostBreaker && (hostIsOpen(host) || slowHostIsOpen(host))) {
    return { kind: "transport-error", data: null };
  }

  // Start the whole-call timer before waiting for a concurrency slot, so queue
  // time and retry backoff cannot silently exceed the external-call budget.
  const callController = new AbortController();
  const abortFromCaller = () => callController.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", abortFromCaller, { once: true });
  if (opts.signal?.aborted) abortFromCaller();
  const callTimeoutId = setTimeout(() => callController.abort(), totalMs);
  const requestSignal = callController.signal;
  let activeOperation: Promise<unknown> | undefined;
  let attemptPendingOperations = new WeakSet<Promise<unknown>>();
  const recordAttemptPending = (reason: "caller-abort" | "timeout", timeoutMs: number): void => {
    if (!isDiagnosticReadOnly() || !activeOperation || attemptPendingOperations.has(activeOperation)) return;
    attemptPendingOperations.add(activeOperation);
    recordDiagnosticBackgroundObservation({
      label: "http-client",
      reason,
      timeoutMs,
      host,
    }, activeOperation);
  };
  const clearCallDeadline = () => {
    clearTimeout(callTimeoutId);
    opts.signal?.removeEventListener("abort", abortFromCaller);
  };

  const maxAttempts = retries + 1;
  const acquired = await acquire(requestSignal);
  if (!acquired) {
    if (opts.signal?.aborted) {
      clearCallDeadline();
      return { kind: "cancelled", data: null };
    }
    recordTransportFailure(host);
    clearCallDeadline();
    return { kind: "transport-error", data: null };
  }

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      activeOperation = undefined;
      attemptPendingOperations = new WeakSet();
      if (opts.signal?.aborted) return { kind: "cancelled", data: null };
      if (requestSignal.aborted || Date.now() >= deadline) {
        recordTransportFailure(host);
        return { kind: "transport-error", data: null };
      }

      const attemptStartedAt = Date.now();
      const attemptMs = attemptTimeoutMs(opts, deadline, host);
      const controller = new AbortController();
      let rejectAttemptDeadline: (reason?: unknown) => void = () => undefined;
      const attemptDeadline = new Promise<never>((_resolve, reject) => {
        rejectAttemptDeadline = reject;
      });
      // The race below handles the rejection; this branch also covers an
      // already-aborted signal before the fetch race is attached.
      void attemptDeadline.catch(() => undefined);
      const withinAttemptDeadline = <T>(operation: Promise<T>): Promise<T> =>
        isDiagnosticReadOnly() ? Promise.race([operation, attemptDeadline]) : operation;
      const abortFromCall = () => {
        const callerAborted = opts.signal?.aborted === true;
        controller.abort(requestSignal.reason);
        rejectAttemptDeadline(Object.assign(
          new Error(callerAborted ? "Request cancelled" : `Request exceeded ${totalMs}ms`),
          { name: callerAborted ? "AbortError" : "TimeoutError" },
        ));
        recordAttemptPending(callerAborted ? "caller-abort" : "timeout", callerAborted ? attemptMs : totalMs);
      };
      requestSignal.addEventListener("abort", abortFromCall, { once: true });
      if (requestSignal.aborted) abortFromCall();
      const timeoutId = setTimeout(() => {
        controller.abort();
        rejectAttemptDeadline(Object.assign(new Error(`Request exceeded ${attemptMs}ms`), { name: "TimeoutError" }));
        recordAttemptPending("timeout", attemptMs);
      }, attemptMs);

      let shouldRetry = false;
      let retryAfterMs = backoffFor(attempt);

      try {
        try {
          opts.onRequest?.();
        } catch {
          // Diagnostic observers must not change the transport outcome.
        }
        const fetchOperation = Promise.resolve().then(() => fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
            Accept:       "application/json",
            ...(opts.headers ?? {}),
          },
          signal: controller.signal,
          cache: opts.forceRefresh || isDiagnosticReadOnly() ? "no-store" : undefined,
          next: !opts.forceRefresh && !isDiagnosticReadOnly() && opts.revalidate !== undefined
            ? { revalidate: opts.revalidate }
            : undefined,
        }));
        activeOperation = fetchOperation;
        // An observational callback or a synchronous fetch implementation may
        // have cancelled the caller before this promise was assigned.
        if (requestSignal.aborted) abortFromCall();
        const res = await withinAttemptDeadline(fetchOperation);
        try {
          opts.onResponse?.(res);
        } catch {
          // Metadata observers are diagnostic only and must not change transport
          // outcome or provider breaker accounting.
        }

        if (opts.signal?.aborted) return { kind: "cancelled", data: null };
        if (requestSignal.aborted) {
          recordTransportFailure(host);
          return { kind: "transport-error", data: null };
        }

        // Rate-limited or transient server error → back off and retry.
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get("retry-after"));
          retryAfterMs = !isNaN(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffFor(attempt);
          shouldRetry = attempt + 1 < maxAttempts && Date.now() + retryAfterMs < deadline;
          if (shouldRetry) continue;
          recordTransportFailure(host);
          return { kind: "transport-error", data: null };
        }

        // 4xx (other than 429) is a permanent answer. The host is healthy; this
        // URL is not. It is a completed provider response, not a network outage.
        if (!res.ok) return { kind: "http-error", data: null };

        const jsonOperation = Promise.resolve().then(() => res.json());
        activeOperation = jsonOperation;
        if (requestSignal.aborted) abortFromCall();
        const data = (await withinAttemptDeadline(jsonOperation)) as T | null;
        if (opts.signal?.aborted) return { kind: "cancelled", data: null };
        if (requestSignal.aborted) {
          recordTransportFailure(host);
          return { kind: "transport-error", data: null };
        }
        const elapsed = Date.now() - attemptStartedAt;

        if (elapsed > requestTimeoutLimit) {
          recordTransportFailure(host);
          console.warn(
            `[http] ${host} answered in ${elapsed}ms (> ${requestTimeoutLimit}ms ceiling) — counted as a failure`,
          );
          return { kind: "transport-error", data: null };
        }

        recordSuccess(host);
        recordLatency(host, elapsed);
        return { kind: "response", data };
      } catch (error) {
        // A caller cancellation is not evidence that the provider is unhealthy.
        if (opts.signal?.aborted) return { kind: "cancelled", data: null };

        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");

        shouldRetry = !requestSignal.aborted && attempt + 1 < maxAttempts &&
          Date.now() + backoffFor(attempt) < deadline;
        retryAfterMs = backoffFor(attempt);

        if (!shouldRetry) {
          recordTransportFailure(host);
          if (timedOut || requestSignal.aborted) {
            console.warn(
              `[http] ${host} exceeded ${requestSignal.aborted ? totalMs : attemptMs}ms — aborted and counted as a failure`,
            );
          }
          return { kind: "transport-error", data: null };
        }
      } finally {
        clearTimeout(timeoutId);
        requestSignal.removeEventListener("abort", abortFromCall);
        activeOperation = undefined;
      }

      if (shouldRetry && !(await sleep(retryAfterMs, requestSignal))) {
        if (opts.signal?.aborted) return { kind: "cancelled", data: null };
        recordTransportFailure(host);
        return { kind: "transport-error", data: null };
      }
    }

    recordTransportFailure(host);
    return { kind: "transport-error", data: null };
  } finally {
    release();
    clearCallDeadline();
  }
}

/**
 * Resilient JSON GET with an explicit transport outcome. A successful JSON
 * `null` stays distinguishable from a request that failed before source
 * exhaustion could be verified. Concurrency-limited, timeout-bounded, retries
 * on 429/5xx, and single-flight coalesced.
 */
export async function resilientJsonWithOutcome<T>(
  url: string,
  opts: ResilientJsonOptions = {},
): Promise<ResilientJsonOutcome<T>> {
  if (opts.signal?.aborted) return { kind: "cancelled", data: null };

  const readOnly = isDiagnosticReadOnly();
  const ttl = opts.cacheTtlMs ?? MEM_TTL_MS;
  const cached = readOnly || opts.forceRefresh || opts.bypassSingleFlight ? undefined : memCache.get(url);
  if (cached) {
    const age = Date.now() - cached.at;
    if (cached.kind === "response" && age < ttl) {
      return { kind: "response", data: cached.data as T | null };
    }
    if (cached.kind !== "response") {
      // A negative cache is only a short-lived outcome, never evidence that a
      // provider was exhausted. Preserve whether the miss was transport-level
      // or a completed HTTP error for callers that track source lifecycle.
      if (age < NEG_TTL_MS) return { kind: cached.kind, data: null };
      memCache.delete(url);
    }
  }

  const request = async (): Promise<ResilientJsonOutcome<T>> => {
    const result = await performRequest<T>(url, opts);
    if (!readOnly) {
      if (result.kind === "response") {
        memCache.set(url, { at: Date.now(), data: result.data, kind: "response" });
        pruneCache();
      } else if (result.kind !== "cancelled") {
        memCache.set(url, { at: Date.now(), data: null, kind: result.kind });
        pruneCache();
      }
    }
    return result;
  };

  // Diagnostic work must not share an earlier request whose cache writes were
  // outside this read-only scope. Strict callers already use this branch.
  if (readOnly || opts.bypassSingleFlight) return request();

  if (opts.signal) {
    let scopedFlights = inFlightBySignal.get(opts.signal);
    const scopedExisting = scopedFlights?.get(url);
    if (scopedExisting) return (await scopedExisting) as ResilientJsonOutcome<T>;
    if (!scopedFlights) {
      scopedFlights = new Map<string, Promise<unknown>>();
      inFlightBySignal.set(opts.signal, scopedFlights);
    }
    const flights = scopedFlights;
    let promise: Promise<ResilientJsonOutcome<T>>;
    promise = request().finally(() => {
      if (flights.get(url) === promise) flights.delete(url);
    });
    flights.set(url, promise);
    return promise;
  }

  // Single-flight: identical GETs share the same provider outcome.
  const existing = inFlightByUrl.get(url);
  if (existing) return (await existing) as ResilientJsonOutcome<T>;

  const promise = request().finally(() => {
    inFlightByUrl.delete(url);
  });
  inFlightByUrl.set(url, promise);
  return promise;
}

/**
 * Backwards-compatible resilient JSON GET. Non-response outcomes continue to
 * soft-fail to null for callers that do not need provider lifecycle details.
 */
export async function resilientJson<T>(
  url: string,
  opts: ResilientJsonOptions = {},
): Promise<T | null> {
  const result = await resilientJsonWithOutcome<T>(url, opts);
  return result.kind === "response" ? result.data : null;
}
