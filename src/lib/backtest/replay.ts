import type { CanonicalMatchStats, MatchStatsQuery, StatKey } from "../data/types";
import { emptyCanonicalMatchStats } from "../data/types";
import {
  ORACLE_TEAM_METRIC_FIELDS,
  canonicalIdentityForStatsQuery,
  oracleOrchestrator,
} from "../data/oracleStatsService";
import type {
  MockSourceAdapter,
  OracleVersionedResult,
  UniversalAskOrchestrator,
} from "../data/oracleOrchestrator";
import type {
  CanonicalMetricKey,
  CanonicalMetricObservation,
  CanonicalTeamSubjectIdentity,
} from "../data/oracleContract";
import type { StatsFieldSources } from "../data/aggregator";
import type { FixtureLite } from "../espn";
import type { RankingMode } from "../engine/selector";
import type { Market } from "../engine/types";
import { runOracle } from "../engine/oracle";
import type {
  BacktestFinancialMetrics,
  BacktestFinancialEntry,
  SettledBacktestOutcome,
} from "./metrics";
import {
  asFixtureLite,
  bestMatchingQuote,
  calculateClvPercent,
  closingResultForFixture,
  latestQuotesByMarket,
  profitForEntry,
  settlePickFromResult,
  summarizeFinancialMetrics,
} from "./metrics";
import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalFixture,
  type HistoricalMatchResult,
  type HistoricalOddsQuote,
  type PreMatchMetricKey,
} from "./ingestion";

export const LOCAL_HISTORICAL_SOURCE = "Backtest historical data" as const;
export const DEFAULT_BACKTEST_STAKE_UNITS = 1;

export interface BacktestPick {
  id?: string;
  name: string;
  family: string;
  selection: string;
  rejected?: boolean;
  qualification?: {
    status: string;
    reason?: string;
  } | null;
}

/** The pre-match shape consumed from the real engine or a deterministic test/demo adapter. */
export interface BacktestPrediction {
  qualification?: {
    status: string;
    reason?: string;
  } | null;
  top1?: readonly BacktestPick[];
  top10?: readonly BacktestPick[];
}

export interface BacktestPredictionContext {
  /** Contains fixture identity and historical pre-match inputs only. */
  fixture: HistoricalFixture;
  oracle_fixture: FixtureLite;
  historical_stats: CanonicalMatchStats | null;
  stats_lifecycle: OracleVersionedResult;
  /** Decision-time quotes only; closing prices and actual results are never passed to prediction. */
  decision_market_prices: readonly HistoricalOddsQuote[];
}

export type BacktestPredictionAdapter = (
  context: BacktestPredictionContext,
) => BacktestPrediction | null | Promise<BacktestPrediction | null>;

export interface BacktestReplayOptions {
  /** Fixed units staked per qualified pick. Defaults to one flat unit. */
  stake_units?: number;
  ranking_mode?: RankingMode;
  global_deadline_ms?: number;
  /**
   * Test/demo seam. The historical Universal Ask request still runs first for
   * every fixture; only market ranking is replaced. The production default is
   * the existing synchronous `runOracle` prediction engine.
   */
  prediction_adapter?: BacktestPredictionAdapter;
  /** Primarily for isolated tests; defaults to the shared oracleOrchestrator. */
  orchestrator?: Pick<UniversalAskOrchestrator, "ask">;
}

export type UnsettledPickReason =
  | "missing-decision-odds"
  | "missing-closing-odds"
  | "missing-result"
  | "unsupported-market-or-missing-boxscore";

export interface BacktestSettledPick {
  fixture_id: string;
  pick_id: string | null;
  market_name: string;
  selection: string;
  outcome: SettledBacktestOutcome;
  stake_units: number;
  decision_odds: number;
  closing_odds: number;
  decision_source: string;
  decision_bookmaker: string | null;
  closing_source: string;
  closing_bookmaker: string | null;
  clv_pct: number;
  profit_units: number;
}

export interface BacktestUnsettledPick {
  fixture_id: string;
  pick_id: string | null;
  market_name: string;
  selection: string;
  reason: UnsettledPickReason;
}

export interface BacktestReport {
  fixture_count: number;
  oracle_requests: number;
  fixtures_with_qualified_picks: number;
  qualified_picks: number;
  unsettled_qualified_picks: number;
  prediction_mode: "oracle" | "injected-demo-or-test";
  financials: BacktestFinancialMetrics;
  bets: BacktestSettledPick[];
  unsettled: BacktestUnsettledPick[];
}

const PRE_MATCH_OBSERVATION_MAP: ReadonlyArray<{
  pre_match_key: PreMatchMetricKey;
  metric: CanonicalMetricKey;
  unit: "goals" | "corners_per_game";
}> = [
  { pre_match_key: "team_xg", metric: "team_xG", unit: "goals" },
  { pre_match_key: "team_xga", metric: "team_xGA", unit: "goals" },
  { pre_match_key: "goals_scored", metric: "goals_scored", unit: "goals" },
  { pre_match_key: "goals_conceded", metric: "goals_conceded", unit: "goals" },
  { pre_match_key: "corners_per_game", metric: "corner_average_per_game", unit: "corners_per_game" },
];

const METRIC_TO_STAT_KEY: Partial<Record<CanonicalMetricKey, StatKey>> = {
  team_xG: "xg",
  team_xGA: "xga",
  goals_scored: "goals",
  goals_conceded: "goalsConceded",
  corner_average_per_game: "avgCornersPerGame",
  raw_corner_count: "corners",
};

function statsQueryForFixture(fixture: HistoricalFixture): MatchStatsQuery {
  return {
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  };
}

function observationForSide(
  fixture: HistoricalFixture,
  identity: ReturnType<typeof canonicalIdentityForStatsQuery>,
  side: "home" | "away",
  metric: CanonicalMetricKey,
  unit: "goals" | "corners_per_game",
  value: number,
): CanonicalMetricObservation {
  const canonicalTeamId = side === "home"
    ? identity.canonical_home_team_id
    : identity.canonical_away_team_id;
  const subject: CanonicalTeamSubjectIdentity = {
    entity_type: "team",
    canonical_team_id: canonicalTeamId,
    canonical_competition_id: identity.canonical_competition_id,
    canonical_event_id: identity.canonical_event_id,
    home_away_orientation: side,
  };
  const asOf = fixture.pre_match_stats?.as_of;
  if (!asOf) throw new Error(`Fixture '${fixture.id}' has pre-match metrics without an as-of timestamp.`);
  const basis = "historical_average" as const;
  return {
    metric,
    value,
    unit,
    measurement_basis: basis,
    subject,
    provenance: {
      source_name: LOCAL_HISTORICAL_SOURCE,
      timestamp: asOf,
      as_of_date: asOf.slice(0, 10),
      measurement_basis: basis,
      sample_size: fixture.pre_match_stats?.sample_size ?? null,
      fetch_method: "local_dataset",
    },
  } as CanonicalMetricObservation;
}

function localHistoricalAdapters(
  fixture: HistoricalFixture,
  identity: ReturnType<typeof canonicalIdentityForStatsQuery>,
): MockSourceAdapter[] {
  const aggregateObservations = fixture.pre_match_stats ? [
    ...PRE_MATCH_OBSERVATION_MAP.flatMap(({ pre_match_key, metric, unit }) => {
      const value = fixture.pre_match_stats?.home[pre_match_key];
      return value === undefined ? [] : [observationForSide(fixture, identity, "home", metric, unit, value)];
    }),
    ...PRE_MATCH_OBSERVATION_MAP.flatMap(({ pre_match_key, metric, unit }) => {
      const value = fixture.pre_match_stats?.away[pre_match_key];
      return value === undefined ? [] : [observationForSide(fixture, identity, "away", metric, unit, value)];
    }),
  ] : [];
  const adapters: MockSourceAdapter[] = [];
  if (aggregateObservations.length > 0) {
    adapters.push({
      source_name: LOCAL_HISTORICAL_SOURCE,
      supports: ORACLE_TEAM_METRIC_FIELDS,
      speed_tier: "fast",
      reliability: 1,
      credentials_available: true,
      timeout_ms: 3_000,
      fetch_method: "local_dataset",
      fetch: async (request) => ({
        kind: "observations",
        observations: aggregateObservations.filter((observation) =>
          request.fields.includes(observation.metric),
        ),
      }),
    });
  }

  const archivedBySource = new Map<string, CanonicalMetricObservation[]>();
  for (const observation of fixture.pre_match_observations ?? []) {
    const source = observation.provenance.source_name;
    const existing = archivedBySource.get(source) ?? [];
    existing.push(observation);
    archivedBySource.set(source, existing);
  }
  for (const [sourceName, observations] of archivedBySource) {
    const methods = new Set(observations.map((observation) => observation.provenance.fetch_method));
    const fetchMethod = methods.size === 1 ? observations[0]?.provenance.fetch_method : undefined;
    adapters.push({
      source_name: sourceName,
      supports: [...new Set(observations.map((observation) => observation.metric))],
      speed_tier: "fast",
      reliability: fetchMethod === "python_scraper" ? 0.68 : 1,
      credentials_available: true,
      timeout_ms: 3_000,
      ...(fetchMethod ? { fetch_method: fetchMethod } : {}),
      fetch: async (request) => ({
        kind: "observations",
        observations: observations.filter((observation) => request.fields.includes(observation.metric)),
      }),
    });
  }
  return adapters;
}

function oracleStatsFromLifecycle(
  fixture: HistoricalFixture,
  lifecycle: OracleVersionedResult,
): { stats: CanonicalMatchStats | null; field_sources: StatsFieldSources } {
  const query = statsQueryForFixture(fixture);
  const stats = emptyCanonicalMatchStats(query);
  stats.metadata.source = LOCAL_HISTORICAL_SOURCE;
  stats.metadata.fetchedAt = fixture.pre_match_stats?.as_of ?? fixture.prediction_at;
  const fieldSources: StatsFieldSources = { home: {}, away: {} };
  const contributingSources = new Set<string>();

  for (const [metric, state] of Object.entries(lifecycle.fields) as [
    CanonicalMetricKey,
    OracleVersionedResult["fields"][CanonicalMetricKey],
  ][]) {
    if (!state || (state.status !== "observed" && state.status !== "conflicting")) continue;
    const statKey = METRIC_TO_STAT_KEY[metric];
    if (!statKey) continue;
    for (const observation of state.observations) {
      const side = observation.subject.home_away_orientation;
      if (side !== "home" && side !== "away") continue;
      stats[side][statKey] = observation.value;
      fieldSources[side][statKey] = observation.provenance.source_name;
      contributingSources.add(observation.provenance.source_name);
    }
  }

  if (contributingSources.size === 0) return { stats: null, field_sources: fieldSources };
  stats.metadata.sources = [...contributingSources];
  return { stats, field_sources: fieldSources };
}

async function askForHistoricalData(
  fixture: HistoricalFixture,
  options: BacktestReplayOptions,
): Promise<OracleVersionedResult> {
  const orchestrator = options.orchestrator ?? oracleOrchestrator;
  const query = statsQueryForFixture(fixture);
  const identity = canonicalIdentityForStatsQuery(query);
  const adapters = localHistoricalAdapters(fixture, identity);

  const handle = orchestrator.ask(
    { fixture: identity, requested_fields: ORACLE_TEAM_METRIC_FIELDS },
    adapters,
    { global_deadline_ms: options.global_deadline_ms ?? 3_000 },
  );
  return handle.completion;
}

function resultStatsFromBoxScore(
  fixture: HistoricalFixture,
  result: HistoricalMatchResult,
): CanonicalMatchStats {
  const stats = emptyCanonicalMatchStats(statsQueryForFixture(fixture));
  stats.metadata.source = "Local historical result";
  stats.metadata.sources = ["Local historical result"];
  stats.metadata.fetchedAt = fixture.kickoff_at;
  stats.home.goals = result.home_score;
  stats.home.goalsConceded = result.away_score;
  stats.away.goals = result.away_score;
  stats.away.goalsConceded = result.home_score;
  if (result.home_stats) Object.assign(stats.home, result.home_stats);
  if (result.away_stats) Object.assign(stats.away, result.away_stats);
  return stats;
}

function asRealMarketPrices(quotes: readonly HistoricalOddsQuote[]) {
  return quotes.map((quote) => ({
    source: quote.source,
    bookmaker: quote.bookmaker,
    marketLabel: quote.market_label,
    selection: quote.selection,
    line: quote.line,
    decimalOdds: quote.decimal_odds,
  }));
}

function resultAfterSettlementGrace(fixture: HistoricalFixture): number {
  const knownFinishedMatchCutoff = Date.parse(fixture.kickoff_at) + 28 * 60 * 60 * 1_000;
  return Math.max(Date.now(), knownFinishedMatchCutoff);
}

function closingQuotesForEntry(
  quotes: readonly HistoricalOddsQuote[],
  entry: HistoricalOddsQuote,
): HistoricalOddsQuote[] {
  return quotes.filter((quote) => entry.bookmaker !== null
    ? quote.bookmaker === entry.bookmaker
    : quote.bookmaker === null && quote.source === entry.source,
  );
}

function qualifiedPicks(prediction: BacktestPrediction | null): BacktestPick[] {
  if (prediction?.qualification?.status !== "betting-qualified") return [];
  return [...(prediction.top10 ?? prediction.top1 ?? [])].filter((pick) =>
    pick.qualification?.status === "betting-qualified" && !pick.rejected,
  );
}

function asMarket(pick: BacktestPick): Pick<Market, "name" | "selection" | "family"> {
  return { name: pick.name, selection: pick.selection, family: pick.family };
}

/**
 * Replay a point-in-time local dataset. Every fixture is first sent through the
 * existing Universal Ask `oracleOrchestrator` with a local-only historical
 * adapter, then ranked in pre-match mode. Closing prices and final results are
 * withheld from the prediction callback and used only in later settlement.
 */
export async function runBacktest(
  input: unknown,
  options: BacktestReplayOptions = {},
): Promise<BacktestReport> {
  const dataset: HistoricalBacktestDataset = ingestHistoricalDataset(input);
  const stakeUnits = options.stake_units ?? DEFAULT_BACKTEST_STAKE_UNITS;
  if (!Number.isFinite(stakeUnits) || stakeUnits <= 0) {
    throw new Error("stake_units must be a positive finite number.");
  }

  const quotesByFixture = new Map<string, HistoricalOddsQuote[]>();
  for (const quote of dataset.odds) {
    const existing = quotesByFixture.get(quote.fixture_id) ?? [];
    existing.push(quote);
    quotesByFixture.set(quote.fixture_id, existing);
  }
  const resultsByFixture = new Map(dataset.results.map((result) => [result.fixture_id, result]));
  const settledBets: BacktestSettledPick[] = [];
  const unsettled: BacktestUnsettledPick[] = [];
  const financialEntries: BacktestFinancialEntry[] = [];
  const clvValues: number[] = [];
  let oracleRequests = 0;
  let fixturesWithQualifiedPicks = 0;
  let qualifiedPickCount = 0;

  for (const fixture of dataset.fixtures) {
    const lifecycle = await askForHistoricalData(fixture, options);
    oracleRequests += 1;
    const { stats, field_sources: fieldSources } = oracleStatsFromLifecycle(fixture, lifecycle);
    const fixtureQuotes = quotesByFixture.get(fixture.id) ?? [];
    const decisionQuotes = latestQuotesByMarket(fixtureQuotes.filter((quote) => quote.phase === "decision"));
    const closingQuotes = latestQuotesByMarket(fixtureQuotes.filter((quote) => quote.phase === "closing"));
    const decisionPrices = asRealMarketPrices(decisionQuotes);
    const oracleFixture = asFixtureLite(fixture);

    const prediction = options.prediction_adapter
      ? await options.prediction_adapter({
          fixture,
          oracle_fixture: oracleFixture,
          historical_stats: stats,
          stats_lifecycle: lifecycle,
          decision_market_prices: decisionQuotes,
        })
      : runOracle(oracleFixture, undefined, null, stats, {
          rankingMode: options.ranking_mode,
          marketPrices: decisionPrices,
          statsFieldSources: fieldSources,
          statsFieldLifecycle: lifecycle.fields,
        });

    const picks = qualifiedPicks(prediction);
    if (picks.length > 0) fixturesWithQualifiedPicks += 1;
    for (const pick of picks) {
      qualifiedPickCount += 1;
      const market = asMarket(pick);
      const decisionQuote = bestMatchingQuote(
        market,
        decisionQuotes,
        fixture.home_team,
        fixture.away_team,
      );
      if (!decisionQuote) {
        unsettled.push({
          fixture_id: fixture.id,
          pick_id: pick.id ?? null,
          market_name: pick.name,
          selection: pick.selection,
          reason: "missing-decision-odds",
        });
        continue;
      }

      const sameBookClosingQuotes = closingQuotesForEntry(closingQuotes, decisionQuote);
      const closingQuote = bestMatchingQuote(
        market,
        sameBookClosingQuotes,
        fixture.home_team,
        fixture.away_team,
      );
      if (!closingQuote) {
        unsettled.push({
          fixture_id: fixture.id,
          pick_id: pick.id ?? null,
          market_name: pick.name,
          selection: pick.selection,
          reason: "missing-closing-odds",
        });
        continue;
      }

      const clv = calculateClvPercent(decisionQuote.decimal_odds, closingQuote.decimal_odds);
      clvValues.push(clv);
      const result = resultsByFixture.get(fixture.id);
      if (!result) {
        unsettled.push({
          fixture_id: fixture.id,
          pick_id: pick.id ?? null,
          market_name: pick.name,
          selection: pick.selection,
          reason: "missing-result",
        });
        continue;
      }

      const matchResult = closingResultForFixture(fixture, result);
      const outcome = settlePickFromResult(
        { name: pick.name, selection: pick.selection },
        matchResult,
        resultStatsFromBoxScore(fixture, result),
        resultAfterSettlementGrace(fixture),
      );
      if (!outcome) {
        unsettled.push({
          fixture_id: fixture.id,
          pick_id: pick.id ?? null,
          market_name: pick.name,
          selection: pick.selection,
          reason: "unsupported-market-or-missing-boxscore",
        });
        continue;
      }

      const financialEntry: BacktestFinancialEntry = {
        outcome,
        stake_units: stakeUnits,
        entry_odds: decisionQuote.decimal_odds,
      };
      financialEntries.push(financialEntry);
      settledBets.push({
        fixture_id: fixture.id,
        pick_id: pick.id ?? null,
        market_name: pick.name,
        selection: pick.selection,
        outcome,
        stake_units: stakeUnits,
        decision_odds: decisionQuote.decimal_odds,
        closing_odds: closingQuote.decimal_odds,
        decision_source: decisionQuote.source,
        decision_bookmaker: decisionQuote.bookmaker,
        closing_source: closingQuote.source,
        closing_bookmaker: closingQuote.bookmaker,
        clv_pct: clv,
        profit_units: profitForEntry(financialEntry),
      });
    }
  }

  return {
    fixture_count: dataset.fixtures.length,
    oracle_requests: oracleRequests,
    fixtures_with_qualified_picks: fixturesWithQualifiedPicks,
    qualified_picks: qualifiedPickCount,
    unsettled_qualified_picks: unsettled.length,
    prediction_mode: options.prediction_adapter ? "injected-demo-or-test" : "oracle",
    financials: summarizeFinancialMetrics(financialEntries, clvValues),
    bets: settledBets,
    unsettled,
  };
}
