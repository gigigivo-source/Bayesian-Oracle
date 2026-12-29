import {
  fetchLeagueRealOdds,
  type RealBookOdds,
} from "@/lib/va/realOddsFetcher";
import { evaluateQuoteCheck, validateSnapshotPayload, V8_QUOTE_CACHE_TTL_MS } from "./policy";
import { getV8SnapshotStore } from "./store";
import type { V8QuoteCheck, V8SnapshotRow } from "./types";

interface LiveLeagueQuote {
  rows: RealBookOdds[];
  observedAt: string;
}

interface QuoteCacheEntry extends LiveLeagueQuote {
  expiresAt: number;
}

const quoteCache = new Map<string, QuoteCacheEntry>();
const quoteFlights = new Map<string, Promise<LiveLeagueQuote>>();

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
    const rows = await loader(leagueSlug, earliestKickoff, true, { usePersistentCache: false });
    const observedAt = clock().toISOString();
    const result = { rows, observedAt };
    // fetchLeagueRealOdds intentionally returns [] for both failure and a valid
    // empty response. Do not cache that ambiguous empty result.
    if (rows.length > 0) {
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

function unavailable(fixtureId: string, reason: string): V8QuoteCheck {
  return { fixtureId, status: "quote_unavailable", reason };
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
  const groups = new Map<string, V8SnapshotRow[]>();
  for (const row of requested) {
    if (!row) continue;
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
    const quote = live.get(row.leagueSlug);
    if (!quote) return unavailable(fixtureId, "live_quote_provider_unavailable");
    return evaluateQuoteCheck(row, quote.rows, quote.observedAt);
  });
  return { status: "ok", snapshotId, checks };
}

/** Test/development isolation hook; never called by a request handler. */
export function resetV8QuoteCacheForTests(): void {
  quoteCache.clear();
  quoteFlights.clear();
}
