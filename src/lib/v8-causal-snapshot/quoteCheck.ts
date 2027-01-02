import { diagnosticCacheMap } from "@/lib/diagnosticReadOnly";
import {
  fetchLeagueRealOdds,
  type FetchLeagueRealOddsOptions,
  type RealBookOdds,
  type RealOddsProviderFailure,
} from "@/lib/va/realOddsFetcher";
import {
  evaluateQuoteCheck,
  isFixtureLocked,
  validateSnapshotPayload,
  V8_QUOTE_CACHE_TTL_MS,
} from "./policy";
import { getV8SnapshotStore } from "./store";
import type { V8QuoteCheck, V8SnapshotRow } from "./types";

interface LiveLeagueQuote {
  rows: RealBookOdds[];
  observedAt: string;
  providerFailure?: RealOddsProviderFailure;
}

interface QuoteCacheEntry extends LiveLeagueQuote {
  expiresAt: number;
}

const quoteCache = diagnosticCacheMap<string, QuoteCacheEntry>();
const quoteFlights = diagnosticCacheMap<string, Promise<LiveLeagueQuote>>();
const QUOTE_LOADER_ATTEMPTS = 2;
const QUOTE_RETRY_BACKOFF_MS = 100;

// A 429 can mean exhausted quota, so it is degraded explicitly rather than
// retried blindly. Only plausible transient failures receive one extra attempt.
function transientProviderFailure(failure: RealOddsProviderFailure): boolean {
  return failure.kind === "network" || failure.kind === "parse" ||
    (failure.kind === "http" && failure.status >= 500);
}

function providerFailureReason(failure: RealOddsProviderFailure): string {
  if (failure.kind === "http" && failure.status > 0) return `live_quote_http_${failure.status}`;
  if (failure.kind === "parse") return "live_quote_response_invalid";
  return "live_quote_provider_unavailable";
}

function retryBackoff(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, QUOTE_RETRY_BACKOFF_MS));
}

export interface QuoteLeagueLoaderOptions {
  /** Injectable for deterministic adapter tests. */
  loader?: typeof fetchLeagueRealOdds;
  clock?: () => Date;
}

/**
 * One short-lived, per-league quote response. Empty/failed responses are not
 * cached: an outage must not be converted into a 30-second assertion that a
 * bookmaker quote is missing. Concurrent callers share the same flight.
 */
export async function loadLiveQuoteLeague(
  leagueSlug: string,
  earliestKickoff: Date | null,
  options: QuoteLeagueLoaderOptions = {},
): Promise<LiveLeagueQuote> {
  const clock = options.clock ?? (() => new Date());
  const cached = quoteCache.get(leagueSlug);
  if (cached && cached.expiresAt > clock().getTime()) {
    return { rows: cached.rows, observedAt: cached.observedAt };
  }
  if (cached) quoteCache.delete(leagueSlug);
  const existing = quoteFlights.get(leagueSlug);
  if (existing) return existing;

  const flight = (async (): Promise<LiveLeagueQuote> => {
    const loader = options.loader ?? fetchLeagueRealOdds;
    const loadAttempt = async (
      attempt: number,
      previousFailure?: RealOddsProviderFailure,
    ): Promise<LiveLeagueQuote> => {
      let failure: RealOddsProviderFailure | undefined;
      const loaderOptions: FetchLeagueRealOddsOptions = { usePersistentCache: false };
      // The adapter reports why its fail-soft [] was returned. Custom loaders
      // may use the same optional diagnostic callback without changing rows.
      loaderOptions.onFailure = (value) => { failure = value; };
      try {
        const rows = await loader(leagueSlug, earliestKickoff, true, loaderOptions);
        const result: LiveLeagueQuote = {
          rows,
          observedAt: clock().toISOString(),
          ...(failure ? { providerFailure: failure } : {}),
        };
        if (!failure || !transientProviderFailure(failure) || attempt + 1 >= QUOTE_LOADER_ATTEMPTS) {
          return result;
        }
        await retryBackoff();
        return loadAttempt(attempt + 1, failure);
      } catch (error) {
        if (attempt + 1 >= QUOTE_LOADER_ATTEMPTS) {
          // If the first attempt had a structured provider failure, retain that
          // diagnostic when the retry itself throws at the adapter boundary.
          if (previousFailure) {
            return {
              rows: [],
              observedAt: clock().toISOString(),
              providerFailure: previousFailure,
            };
          }
          throw error;
        }
        await retryBackoff();
        return loadAttempt(attempt + 1, previousFailure);
      }
    };

    const result = await loadAttempt(0);
    // fetchLeagueRealOdds intentionally returns [] for both failure and a valid
    // empty response. Do not cache either an ambiguous empty result or a failure.
    if (result.rows.length > 0 && !result.providerFailure) {
      quoteCache.set(leagueSlug, {
        ...result,
        expiresAt: clock().getTime() + V8_QUOTE_CACHE_TTL_MS,
      });
    }
    return result;
  })();
  quoteFlights.set(leagueSlug, flight);
  try {
    return await flight;
  } finally {
    if (quoteFlights.get(leagueSlug) === flight) quoteFlights.delete(leagueSlug);
  }
}

export type V8QuoteCheckResult =
  | { status: "ok"; snapshotId: string; checks: V8QuoteCheck[] }
  | { status: "not_found"; snapshotId: string };

function unavailable(fixtureId: string, reason: string, observedAt?: string): V8QuoteCheck {
  return { fixtureId, status: "quote_unavailable", reason, ...(observedAt ? { observedAt } : {}) };
}

/**
 * Load the immutable row server-side. The browser supplies only a snapshot ID
 * and fixture IDs; it cannot supply a prediction, bookmaker, or probability.
 */
export async function checkV8SnapshotQuotes(
  snapshotId: string,
  fixtureIds: readonly string[],
  options: QuoteLeagueLoaderOptions = {},
): Promise<V8QuoteCheckResult> {
  const clock = options.clock ?? (() => new Date());
  const store = getV8SnapshotStore();
  const record = await store.loadById(snapshotId);
  if (!record) return { status: "not_found", snapshotId };
  // A quote check is another read path for immutable data. Revalidate the
  // stored payload so an old market-only audit cannot unlock a current quote.
  if (validateSnapshotPayload(record.payload) !== null) {
    return { status: "not_found", snapshotId };
  }
  const byId = new Map(record.payload.rows.map((row) => [row.fixtureId, row]));
  const requested = fixtureIds.map((id) => byId.get(id));
  const now = clock();
  const nowMs = now.getTime();
  const groups = new Map<string, V8SnapshotRow[]>();
  for (const row of requested) {
    // Locked fixtures must not consume provider quota or receive a fresh
    // quote that could be mistaken for permission to change a frozen pick.
    if (!row || isFixtureLocked(row.kickoffAt, nowMs)) continue;
    const group = groups.get(row.leagueSlug) ?? [];
    group.push(row);
    groups.set(row.leagueSlug, group);
  }

  const live = new Map<string, LiveLeagueQuote | null>();
  await Promise.all([...groups.entries()].map(async ([leagueSlug, rows]) => {
    const kickoffs = rows.map((row) => Date.parse(row.kickoffAt)).filter(Number.isFinite);
    const earliest = kickoffs.length > 0 ? new Date(Math.min(...kickoffs)) : null;
    try {
      live.set(leagueSlug, await loadLiveQuoteLeague(leagueSlug, earliest, options));
    } catch {
      live.set(leagueSlug, null);
    }
  }));

  const checks = requested.map((row, index): V8QuoteCheck => {
    const fixtureId = fixtureIds[index]!;
    if (!row) return unavailable(fixtureId, "fixture_not_in_snapshot");
    if (isFixtureLocked(row.kickoffAt, nowMs)) {
      return unavailable(
        fixtureId,
        Date.parse(row.kickoffAt) <= nowMs ? "post_kickoff_quote" : "post_cutoff_quote",
      );
    }
    const quote = live.get(row.leagueSlug);
    if (!quote) return unavailable(fixtureId, "live_quote_provider_unavailable");
    // A cache hit can occur after kickoff even though its provider response was
    // captured earlier. Validate against both the receipt and the current check
    // time so a cached pre-kickoff quote cannot unlock a post-kickoff pick.
    const evaluated = evaluateQuoteCheck(row, quote.rows, quote.observedAt, now.toISOString());
    if (quote.providerFailure && evaluated.reason !== "post_kickoff_quote") {
      return unavailable(
        fixtureId,
        providerFailureReason(quote.providerFailure),
        quote.observedAt,
      );
    }
    return evaluated;
  });
  return { status: "ok", snapshotId, checks };
}

/** Test/development isolation hook; never called by a request handler. */
export function resetV8QuoteCacheForTests(): void {
  quoteCache.clear();
  quoteFlights.clear();
}
