import type { FixtureLite } from "@/lib/espn";
import {
  fetchOracleStats,
  type OracleStatsFetchResult,
} from "@/lib/data/oracleStatsService";
import type {
  CanonicalMetricKey,
  CanonicalMetricObservation,
} from "@/lib/data/oracleContract";
import type {
  HistoricalFixture,
  HistoricalOddsQuote,
} from "@/lib/backtest/ingestion";
import {
  constitutionCausalViolations,
  extractConstitutionFeatures,
} from "@/lib/backtest/constitutionGuardedFeatures";
import type { V8PredictionInput } from "@/lib/backtest/v8Ensemble";
import {
  resolveV6SlateMarkets,
  type V6LiveMarket,
} from "./v6-predictor-server";
import { isRealBookmakerName } from "./market-odds";
import type { SuperSportFallbackInput } from "./supersport-predictor";

export interface V8LiveInput extends V8PredictionInput {
  market: V6LiveMarket;
}

/** A full V8 input or an explicitly identified SuperSport fallback input. */
export type ResolvedV8SlateInput = V8LiveInput | SuperSportFallbackInput;

const REQUIRED_METRICS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
] as const satisfies readonly CanonicalMetricKey[];

function observationsFromResult(result: OracleStatsFetchResult): CanonicalMetricObservation[] {
  const observations: CanonicalMetricObservation[] = [];
  for (const metric of REQUIRED_METRICS) {
    const state = result.lifecycle[metric];
    if (!state || (state.status !== "observed" && state.status !== "conflicting")) continue;
    for (const observation of state.observations) {
      observations.push(observation as CanonicalMetricObservation);
    }
  }
  return observations;
}

function marketQuotes(fixture: FixtureLite, market: V6LiveMarket): HistoricalOddsQuote[] {
  const selections = ["Home", "Draw", "Away"] as const;
  const prices = [market.home, market.draw, market.away] as const;
  return selections.map((selection, index) => ({
    fixture_id: fixture.id,
    phase: "decision",
    observed_at: market.observedAt,
    timestamp_basis: market.timestampBasis,
    market_label: "h2h",
    selection,
    line: null,
    decimal_odds: prices[index],
    source: market.bookmaker,
    bookmaker: market.bookmaker,
  }));
}

/**
 * Pure bridge used by the server resolver and its tests. The prediction cutoff
 * is supplied by the caller after all inputs have resolved; no current-match
 * statistic or post-kickoff quote can pass the archived causal validator.
 */
export function v8LiveInputFromResolved(
  fixture: FixtureLite,
  market: V6LiveMarket | null,
  stats: OracleStatsFetchResult | null,
  predictionAt: Date,
): V8LiveInput | null {
  const predictionMs = predictionAt.getTime();
  const kickoffMs = Date.parse(fixture.date);
  if (!market || !isRealBookmakerName(market.bookmaker) || !stats ||
      fixture.state !== "pre" || !Number.isFinite(predictionMs) ||
      !Number.isFinite(kickoffMs) || predictionMs >= kickoffMs) return null;

  try {
    const historicalFixture: HistoricalFixture = {
      id: fixture.id,
      league_slug: fixture.leagueSlug,
      league_name: fixture.leagueName,
      kickoff_at: fixture.date,
      prediction_at: predictionAt.toISOString(),
      home_team: fixture.home.name,
      away_team: fixture.away.name,
      neutral_site: fixture.neutralSite,
      pre_match_observations: observationsFromResult(stats),
    };
    const features = extractConstitutionFeatures(
      historicalFixture,
      marketQuotes(fixture, market),
    );
    if (!features || constitutionCausalViolations(historicalFixture, features).length > 0) return null;
    return {
      homeXg: features.homeXg,
      awayXg: features.awayXg,
      features: features.values,
      market,
    };
  } catch {
    // Provider payloads are untrusted at this boundary. Malformed lifecycle
    // rows are unavailable causal inputs, not a reason to invent a prediction.
    return null;
  }
}

/**
 * Resolve V8's complete causal input set for a slate. The market adapter keeps
 * same-book, pre-kickoff provenance; the canonical stats lifecycle supplies the
 * exact Understat/Oracle Academy observations used by the frozen feature
 * extractor. Every failure returns null for that fixture, never a guess.
 */
export async function resolveV8SlateInputs(
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  now: Date = new Date(),
): Promise<(ResolvedV8SlateInput | null)[]> {
  if (fixtures.length !== names.length) return fixtures.map(() => null);
  const [markets, stats] = await Promise.all([
    resolveV6SlateMarkets(fixtures, names, now).catch(() => fixtures.map(() => null)),
    Promise.all(fixtures.map(async (fixture) => {
      if (fixture.state !== "pre") return null;
      try {
        return await fetchOracleStats({
          leagueSlug: fixture.leagueSlug,
          eventId: fixture.id,
          homeTeam: fixture.home.name,
          awayTeam: fixture.away.name,
          date: fixture.date,
          state: fixture.state,
        });
      } catch {
        return null;
      }
    })),
  ]);

  // This timestamp is deliberately taken after both provider operations. It is
  // the actual forecast cutoff, not an earlier time chosen to make a row pass.
  // Use one cutoff for the whole slate so a slow row cannot change the causal
  // boundary halfway through prediction.
  const predictionAt = new Date();
  const liveInputs = fixtures.map((fixture, index) =>
    v8LiveInputFromResolved(fixture, markets[index] ?? null, stats[index] ?? null, predictionAt),
  );
  if (liveInputs.every((input) => input !== null)) return liveInputs;

  // The fallback is lazy: a healthy V8 slate never loads the CSV/network
  // adapter. A null live result may now be either a typed SuperSport input or
  // an explicit fallback failure; it is never silently treated as a V8 input.
  const { resolveSuperSportCsvFallback } = await import("./supersport-predictor-server");
  const fallbackInputs = await resolveSuperSportCsvFallback(fixtures, predictionAt);
  return fixtures.map((_, index) => liveInputs[index] ?? fallbackInputs[index] ?? null);
}
