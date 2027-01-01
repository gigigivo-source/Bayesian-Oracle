// Server-only adapters for V6 Hybrid Market.
//
// xG is the same canonical-first, future-pre-kickoff path used by V5. Market
// rows are different: a V6 quote must have a defensible observation time. The
// live adapter therefore bypasses the undated persistent odds cache, records
// the client receipt time of the provider response, and rejects fixtures that
// have started by then. It never promotes Bzzoiro/ESPN consensus or an archived
// closing quote into a bookmaker prediction input.

import type { FixtureLite } from "@/lib/espn";
import type { RealEngineInputs } from "@/lib/engine";
import type { ResolvedXg } from "@/lib/engine/realLambdas";
import {
  bestPriceForFixture,
  diagnoseMarketPriceForFixture,
  type MarketBookPrice,
  type MarketPriceDiagnostics,
} from "@/lib/market-odds";
import {
  fetchLeagueRealOdds,
  fetchLeagueRealOddsFresh,
  type FreshLeagueOddsResult,
  type RealBookOdds,
} from "@/lib/va/realOddsFetcher";
import {
  impliedProbabilities,
  type MatchOdds,
  type XgPair,
} from "@/lib/v4-predictor";
import {
  resolveV5SlateXg,
  v5XgFromCanonicalStats,
  v5XgFromResolvedXg,
} from "@/lib/v5-predictor-server";

export const V6_LIVE_ODDS_TIMESTAMP_BASIS = "client-observed-response" as const;

export interface V6LiveMarket extends MatchOdds {
  bookmaker: string;
  observedAt: string;
  timestampBasis: typeof V6_LIVE_ODDS_TIMESTAMP_BASIS;
  probabilities: [number, number, number];
  overround: number;
}

export type V6MarketDiagnostics = MarketPriceDiagnostics & { fixtureId: string };

export interface ResolveV6SlateMarketsOptions {
  strictFresh?: boolean;
  onFreshResponse?: (result: FreshLeagueOddsResult) => void;
}

/** Explicit V6 alias; the implementation remains canonical-first V5 logic. */
export function v6XgFromCanonicalStats(inputs: RealEngineInputs): XgPair | null {
  return v5XgFromCanonicalStats(inputs);
}

/** Accept only resolved source-backed xG, never anchor/proxy estimates. */
export function v6XgFromResolvedXg(resolved: ResolvedXg): XgPair | null {
  return v5XgFromResolvedXg(resolved);
}

/** Recheck fixture state and kickoff after a potentially slow stats load. */
export function v6XgPairsBeforeKickoff(
  fixtures: readonly FixtureLite[],
  pairs: readonly (XgPair | null)[],
  observedAt: Date,
): (XgPair | null)[] {
  const observedMs = observedAt.getTime();
  if (!Number.isFinite(observedMs)) return fixtures.map(() => null);
  return fixtures.map((fixture, index) => {
    const kickoffMs = Date.parse(fixture.date);
    const pair = pairs[index];
    if (fixture.state !== "pre" || !Number.isFinite(kickoffMs) || kickoffMs <= observedMs || !pair) return null;
    return Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[0] >= 0 && pair[1] >= 0
      ? pair
      : null;
  });
}

/** Resolve future pre-kickoff canonical xG for a V6 slate. */
export async function resolveV6SlateXg(
  fixtures: readonly FixtureLite[],
  now: Date = new Date(),
): Promise<(XgPair | null)[]> {
  const pairs = await resolveV5SlateXg(fixtures, now);
  // The initial V5 check is not sufficient if a provider load crosses kickoff.
  return v6XgPairsBeforeKickoff(fixtures, pairs, new Date());
}

function validDate(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function toLiveMarket(price: MarketBookPrice, observedAt: Date): V6LiveMarket | null {
  const odds: MatchOdds = { home: price.home, draw: price.draw, away: price.away };
  const probabilities = impliedProbabilities(odds);
  const overround = 1 / odds.home + 1 / odds.draw + 1 / odds.away;
  if (!probabilities || !Number.isFinite(overround) || overround <= 1 || overround > 1.30) return null;
  return {
    ...odds,
    bookmaker: price.bookmaker,
    observedAt: observedAt.toISOString(),
    timestampBasis: V6_LIVE_ODDS_TIMESTAMP_BASIS,
    probabilities,
    overround,
  };
}

/**
 * Convert rows from one provider response into index-aligned V6 markets.
 * `observedAt` is the client receipt time for the whole response, not a
 * provider-reported quote timestamp. Every fixture must still be pre-kickoff
 * at both the request time and that observation time.
 */
export function v6MarketsFromRows(
  rows: readonly RealBookOdds[],
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  observedAt: Date,
  now: Date = observedAt,
  diagnostics?: V6MarketDiagnostics[],
): (V6LiveMarket | null)[] {
  if (diagnostics) {
    for (let index = 0; index < fixtures.length; index += 1) {
      diagnostics[index] = {
        fixtureId: fixtures[index]?.id ?? "",
        selectedBookmaker: null,
        skippedBookmakers: [],
      };
    }
  }
  if (fixtures.length !== names.length || !validDate(observedAt) || !validDate(now)) {
    return fixtures.map(() => null);
  }
  const observedMs = observedAt.getTime();
  const nowMs = now.getTime();
  return fixtures.map((fixture, index) => {
    const kickoffMs = Date.parse(fixture.date);
    if (fixture.state !== "pre" || !Number.isFinite(kickoffMs) ||
        kickoffMs <= nowMs || kickoffMs <= observedMs) return null;
    const target = names[index];
    if (!target) return null;
    // All rows passed here came from the same response. bestPriceForFixture
    // still enforces fixture identity, kickoff, same-book H/D/A completeness,
    // explicit club aliases, malformed-line rejection, and the strict overround.
    const price = bestPriceForFixture(rows, target.home, target.away, fixture.date);
    if (diagnostics) {
      diagnostics[index] = {
        fixtureId: fixture.id,
        ...diagnoseMarketPriceForFixture(rows, target.home, target.away, fixture.date),
      };
    }
    return price ? toLiveMarket(price, observedAt) : null;
  });
}

/**
 * Fetch one fresh league response and timestamp it at client receipt.
 * Persistent-cache reads are intentionally disabled: an old cached row has no
 * trustworthy observation timestamp for a new V6 forecast.
 */
export async function resolveV6SlateMarkets(
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  now: Date = new Date(),
  diagnostics?: V6MarketDiagnostics[],
  options: ResolveV6SlateMarketsOptions = {},
): Promise<(V6LiveMarket | null)[]> {
  if (diagnostics) {
    for (let index = 0; index < fixtures.length; index += 1) {
      diagnostics[index] = {
        fixtureId: fixtures[index]?.id ?? "",
        selectedBookmaker: null,
        skippedBookmakers: [],
      };
    }
  }
  if (fixtures.length === 0) return [];
  if (fixtures.length !== names.length || !validDate(now)) return fixtures.map(() => null);
  const eligible = fixtures.some((fixture) => {
    const kickoffMs = Date.parse(fixture.date);
    return fixture.state === "pre" && Number.isFinite(kickoffMs) && kickoffMs > now.getTime();
  });
  if (!eligible) return fixtures.map(() => null);
  const kickoffs = fixtures
    .map((fixture) => Date.parse(fixture.date))
    .filter((value) => Number.isFinite(value) && value > now.getTime());
  const earliest = kickoffs.length > 0 ? new Date(Math.min(...kickoffs)) : null;
  if (options.strictFresh) {
    const fresh = await fetchLeagueRealOddsFresh("eng.1", earliest);
    options.onFreshResponse?.(fresh);
    // Use the strict response receipt, never a cached row's timestamp.
    const observedAt = new Date(fresh.observedAt);
    return v6MarketsFromRows(fresh.rows, fixtures, names, observedAt, now, diagnostics);
  }
  const rows = await fetchLeagueRealOdds("eng.1", earliest, false, { usePersistentCache: false });
  // Receipt time is after the provider response and before predictions are
  // generated. It is explicitly not relabelled as a source-reported time.
  const observedAt = new Date();
  return v6MarketsFromRows(rows, fixtures, names, observedAt, now, diagnostics);
}
