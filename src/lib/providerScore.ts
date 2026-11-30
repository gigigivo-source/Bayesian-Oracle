// ─── Provider scoring: make source choice depend on the device, not the author ─
//
// The problem this solves.
// Which fixture provider is "fast" is not a property of the code — it is a
// property of the network the app happens to be running on.
//
//   · Developer sandbox: ESPN is blocked outright. It fails in 2 calls and the
//     host breaker skips it. Everything looks fast.
//   · User's phone: ESPN is ALIVE but slow. It never fails, so nothing trips,
//     and 200 competition requests at 4s each is an 90s sweep.
//
// Any hardcoded threshold is therefore wrong for somebody. So instead of
// guessing, we MEASURE: every provider records how long its last calls took,
// and callers ask for sources in the order that is actually fast on this device.
// A source with no history sorts first (unknown is given the benefit of the
// doubt) and is judged on its own evidence from then on.
//
// Deliberately not persisted. A process restart re-learns in a handful of calls,
// and a cached "ESPN is slow" from yesterday's train journey would be a worse
// lie than a few seconds of re-measuring.

export interface ProviderStat {
  /** Successful call durations (ms), newest last, capped. */
  samples: number[];
  successes: number;
  failures: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
}

const MAX_SAMPLES = 8;
/** A provider this fast is preferred over one with no history at all. */
const FAST_MS = 800;

const stats = new Map<string, ProviderStat>();

function entryFor(provider: string): ProviderStat {
  let entry = stats.get(provider);
  if (!entry) {
    entry = { samples: [], successes: 0, failures: 0, lastFailureAt: null, lastSuccessAt: null };
    stats.set(provider, entry);
  }
  return entry;
}

/** Record a successful call to a provider. */
export function recordProviderSuccess(provider: string, ms: number): void {
  const entry = entryFor(provider);
  entry.successes++;
  entry.lastSuccessAt = Date.now();
  if (Number.isFinite(ms) && ms >= 0) {
    entry.samples.push(ms);
    if (entry.samples.length > MAX_SAMPLES) entry.samples.shift();
  }
}

/** Record a failed call (timeout, transport error, unusable payload). */
export function recordProviderFailure(provider: string): void {
  const entry = entryFor(provider);
  entry.failures++;
  entry.lastFailureAt = Date.now();
}

/**
 * Median latency in ms, or null when there is no evidence yet.
 * Median rather than mean so one 30s outlier does not condemn a good provider.
 */
export function providerLatency(provider: string): number | null {
  const entry = stats.get(provider);
  if (!entry || entry.samples.length === 0) return null;
  const sorted = [...entry.samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Order providers fastest-first for this device.
 *
 * Ranking rules, in order:
 *   1. Providers that recently failed hard go last.
 *   2. Known-fast providers (< FAST_MS) come before unknown ones.
 *   3. Unknown providers come before known-slow ones — they might be the fix.
 *   4. Within a band, lower median latency wins.
 *   5. Ties fall back to the caller's original preference order, so the
 *      ranking is stable and never randomises the result set.
 */
export function rankProviders(preferred: string[]): string[] {
  const now = Date.now();
  const RECENT_FAILURE_MS = 60_000;

  const score = (provider: string): number => {
    const entry = stats.get(provider);
    if (!entry) return 1_000; // unknown: middle of the road
    const failedRecently =
      entry.lastFailureAt !== null && now - entry.lastFailureAt < RECENT_FAILURE_MS;
    if (failedRecently) return 1_000_000 + (now - (entry.lastFailureAt ?? 0));

    const median = providerLatency(provider);
    if (median === null) return 1_000;
    if (median < FAST_MS) return median; // known fast
    return 10_000 + median; // known slow
  };

  return preferred
    .map((provider, index) => ({ provider, index, score: score(provider) }))
    .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index))
    .map((x) => x.provider);
}

/** Snapshot for diagnostics / the verification harness. */
export function providerStatsSnapshot(): Array<{
  provider: string;
  medianMs: number | null;
  successes: number;
  failures: number;
}> {
  return [...stats.entries()].map(([provider, entry]) => ({
    provider,
    medianMs: providerLatency(provider),
    successes: entry.successes,
    failures: entry.failures,
  }));
}

/** Test seam. */
export function resetProviderStats(): void {
  stats.clear();
}
