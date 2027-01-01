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
import { constitutionCausalViolations } from "@/lib/backtest/constitutionGuardedFeatures";
import { extractLiveConstitutionFeatures } from "@/lib/backtest/liveConstitutionFeatures";
import type { V8PredictionInput } from "@/lib/backtest/v8Ensemble";
import {
  resolveV6SlateMarkets,
  V6_LIVE_ODDS_TIMESTAMP_BASIS,
  type V6LiveMarket,
  type V6MarketDiagnostics,
} from "./v6-predictor-server";
import { isRealBookmakerName, type MarketBookSkip } from "./market-odds";
import type { FreshLeagueOddsResult } from "./va/realOddsFetcher";
import { validV8MarketProvenance } from "./v8-predictor-provenance";

export interface V8LiveInput extends V8PredictionInput {
  market: V6LiveMarket;
  /** Original provider observation/receipt times retained for snapshot audit. */
  causalObservedAt: string[];
}

export interface V8StatsDiagnostic {
  fromCache: boolean;
  failures: Array<{
    source: string;
    status: string;
    reason: string;
  }>;
}

export interface V8IntakeDiagnostic {
  fixtureId: string;
  selectedBookmaker: string | null;
  skippedBookmakers: MarketBookSkip[];
  issues: string[];
  statsDiagnostics?: V8StatsDiagnostic;
}

export interface ResolveV8SlateInputsOptions {
  strictFreshMarkets?: boolean;
  onFreshResponse?: (result: FreshLeagueOddsResult) => void;
}

function makeStatsDiagnostic(
  result: OracleStatsFetchResult | null,
): V8StatsDiagnostic | undefined {
  if (!result) return undefined;
  const failures = (result.attempts ?? []).flatMap((attempt) => {
    if (attempt.fields > 0 || !attempt.reason || attempt.reason === "not-applicable") return [];
    return [{
      source: attempt.source,
      status: attempt.status,
      reason: attempt.reason,
    }];
  });
  return { fromCache: Boolean(result.from_cache), failures };
}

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
  onIssue?: (issue: string) => void,
  snapshotCutoffAt?: Date,
): V8LiveInput | null {
  const reject = (issue: string): null => {
    onIssue?.(issue);
    return null;
  };
  const predictionMs = predictionAt.getTime();
  const kickoffMs = Date.parse(fixture.date);
  const observedMs = typeof market?.observedAt === "string"
    ? Date.parse(market.observedAt)
    : Number.NaN;
  const snapshotCutoffMs = snapshotCutoffAt?.getTime() ?? Number.NaN;
  if (snapshotCutoffAt && (!Number.isFinite(snapshotCutoffMs) || predictionMs >= snapshotCutoffMs)) {
    return reject("invalid_or_post_snapshot_cutoff");
  }
  if (!market) return reject("missing_market");
  if (!isRealBookmakerName(market.bookmaker)) return reject("non_bookmaker_market");
  if (!validV8MarketProvenance(market)) return reject("invalid_market_provenance");
  if (!stats) return reject("missing_stats");
  if (fixture.state !== "pre") return reject("fixture_not_pre");
  if (!Number.isFinite(predictionMs) || !Number.isFinite(kickoffMs) || predictionMs >= kickoffMs) {
    return reject("invalid_or_post_kickoff_forecast_cutoff");
  }
  if (market.timestampBasis !== V6_LIVE_ODDS_TIMESTAMP_BASIS) {
    return reject("invalid_market_timestamp_basis");
  }
  if (!Number.isFinite(observedMs)) return reject("invalid_market_observation_time");
  if (snapshotCutoffAt && observedMs >= snapshotCutoffMs) return reject("market_after_snapshot_cutoff");
  if (observedMs > predictionMs) return reject("market_after_forecast_cutoff");
  if (observedMs >= kickoffMs) return reject("market_after_kickoff");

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
    const features = extractLiveConstitutionFeatures(
      historicalFixture,
      marketQuotes(fixture, market),
      historicalFixture.pre_match_observations ?? [],
      onIssue,
    );
    if (!features) return reject("live_feature_extraction_failed");
    const violations = constitutionCausalViolations(historicalFixture, features);
    if (violations.length > 0) {
      for (const violation of violations) onIssue?.(violation);
      return reject("causal_validation_failed");
    }
    return {
      homeXg: features.homeXg,
      awayXg: features.awayXg,
      features: features.values,
      market,
      causalObservedAt: [
        market.observedAt,
        ...features.observationAudit.map((observation) => observation.timestamp),
      ],
    };
  } catch {
    // Provider payloads are untrusted at this boundary. Malformed lifecycle
    // rows are unavailable causal inputs, not a reason to invent a prediction.
    return reject("malformed_provider_input");
  }
}

/**
 * Resolve V8's complete causal input set for a slate. The market adapter keeps
 * same-book, pre-kickoff provenance; the canonical stats lifecycle supplies
 * real provider averages. The live-only extractor accepts those averages with
 * their original source/basis while the frozen archive extractor remains
 * unchanged. Every failure returns null for that fixture, never a guess.
 */
export async function resolveV8SlateInputs(
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  now: Date = new Date(),
  diagnostics?: V8IntakeDiagnostic[],
  snapshotCutoffAt?: Date,
  options: ResolveV8SlateInputsOptions = {},
): Promise<(V8LiveInput | null)[]> {
  if (diagnostics) {
    for (let index = 0; index < fixtures.length; index += 1) {
      diagnostics[index] = {
        fixtureId: fixtures[index]?.id ?? "",
        selectedBookmaker: null,
        skippedBookmakers: [],
        issues: [],
      };
    }
  }
  if (fixtures.length !== names.length) {
    if (diagnostics) {
      for (const diagnostic of diagnostics) diagnostic.issues = ["fixture_name_count_mismatch"];
    }
    return fixtures.map(() => null);
  }
  const marketDiagnostics: V6MarketDiagnostics[] = [];
  const [markets, stats] = await Promise.all([
    resolveV6SlateMarkets(fixtures, names, now, marketDiagnostics, {
      strictFresh: options.strictFreshMarkets,
      onFreshResponse: options.onFreshResponse,
    }).catch((error) => {
      if (options.strictFreshMarkets) throw error;
      return fixtures.map(() => null);
    }),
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
        }, { refreshIfEmpty: true });
      } catch {
        return null;
      }
    })),
  ]);

  if (diagnostics) {
    for (let index = 0; index < fixtures.length; index += 1) {
      const fixture = fixtures[index]!;
      const marketDiagnostic = marketDiagnostics[index];
      diagnostics[index] = {
        ...diagnostics[index]!,
        fixtureId: fixture.id,
        selectedBookmaker: marketDiagnostic?.selectedBookmaker ?? markets[index]?.bookmaker ?? null,
        skippedBookmakers: marketDiagnostic?.skippedBookmakers ?? [],
      };
    }
  }

  // This timestamp is deliberately taken after both provider operations. It is
  // the actual forecast cutoff, not an earlier time chosen to make a row pass.
  // Use one cutoff for the whole slate so a slow row cannot change the causal
  // boundary halfway through prediction.
  const predictionAt = new Date();
  // There is deliberately no fallback branch here. Missing or invalid live
  // inputs remain null so the route returns DATA INSUFFICIENT; it must not
  // invoke the SuperSport CSV adapter or substitute another engine's pick.
  return fixtures.map((fixture, index) => {
    const issues: string[] = [];
    const input = v8LiveInputFromResolved(
      fixture,
      markets[index] ?? null,
      stats[index] ?? null,
      predictionAt,
      (issue) => issues.push(issue),
      snapshotCutoffAt,
    );
    if (!input && issues.length === 0) issues.push("input_unavailable");
    const statsDiagnostic = !input ? makeStatsDiagnostic(stats[index] ?? null) : undefined;
    if (diagnostics) {
      diagnostics[index] = {
        ...diagnostics[index]!,
        issues,
        ...(statsDiagnostic ? { statsDiagnostics: statsDiagnostic } : {}),
      };
    }
    if (!input && process.env.NODE_ENV === "development") {
      const skipped = marketDiagnostics[index]?.skippedBookmakers
        .map((skip) => `${skip.bookmaker}:${skip.reason}${skip.missingSelections?.length
          ? `(${skip.missingSelections.join("/")})`
          : ""}`)
        .join(", ") ?? "";
      const statsSummary = statsDiagnostic
        ? `; stats(fromCache=${statsDiagnostic.fromCache}, failures=${statsDiagnostic.failures
          .map((failure) => `${failure.source}:${failure.reason}`)
          .join(",") || "none"})`
        : "";
      console.warn(`[V8 intake] ${fixture.id}: ${issues.join("; ")}${statsSummary}${skipped ? `; skipped=${skipped}` : ""}`);
    }
    return input;
  });
}
