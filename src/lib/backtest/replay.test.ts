import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Replay-gate contract tests: opt out of the hard Vault-integrity feed
// filter (historical replay has no current book quotes/movement; the filter
// itself is covered in src/lib/engine/selector.vaultIntegrity.test.ts).
beforeAll(() => { process.env.VAULT_FEED_MIN_GATES = "0"; });
afterAll(() => { delete process.env.VAULT_FEED_MIN_GATES; });
import {
  ORACLE_TEAM_METRIC_FIELDS,
  canonicalIdentityForStatsQuery,
  oracleOrchestrator,
  resetOracleStatsServiceForTests,
} from "../data/oracleStatsService";
import type { CanonicalMetricObservation } from "../data/oracleContract";
import { createMockedBacktestDataset, syntheticDemoPredictionAdapter } from "./sample";
import { runBacktest, type BacktestPredictionAdapter } from "./replay";

function smallDataset(includeSecondResult = true) {
  const fixtures = [0, 1].map((index) => {
    const base = Date.UTC(2025, 0, index + 1, 18, 0, 0);
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    return {
      id: `replay-${index + 1}`,
      league_slug: "eng.1",
      league_name: "Premier League",
      kickoff_at: at(0),
      prediction_at: at(-30),
      home_team: "Arsenal",
      away_team: "Chelsea",
      neutral_site: false,
      pre_match_stats: {
        as_of: at(-120),
        sample_size: 8,
        home: { team_xg: 1.6, team_xga: 1, goals_scored: 1.5, corners_per_game: 5.2 },
        away: { team_xg: 1.1, team_xga: 1.4, goals_scored: 1, corners_per_game: 4.6 },
      },
    };
  });
  const odds = fixtures.flatMap((fixture) => [
    {
      fixture_id: fixture.id,
      phase: "decision",
      observed_at: new Date(Date.parse(fixture.prediction_at) - 5 * 60_000).toISOString(),
      market_label: "h2h",
      selection: "Home",
      line: null,
      decimal_odds: 2.1,
      source: "local-test-feed",
      bookmaker: "Local Test Book",
    },
    {
      fixture_id: fixture.id,
      phase: "closing",
      observed_at: new Date(Date.parse(fixture.kickoff_at) - 30_000).toISOString(),
      market_label: "h2h",
      selection: "Home",
      line: null,
      decimal_odds: 2,
      source: "local-test-feed",
      bookmaker: "Local Test Book",
    },
  ]);
  const results = [
    { fixture_id: fixtures[0]?.id, home_score: 2, away_score: 1 },
    ...(includeSecondResult ? [{ fixture_id: fixtures[1]?.id, home_score: 0, away_score: 1 }] : []),
  ];
  return { fixtures, odds, results };
}

function archivedObservation(
  fixture: {
    id: string;
    league_slug: string;
    kickoff_at: string;
    prediction_at: string;
    home_team: string;
    away_team: string;
  },
  metric: "team_xG" | "team_xGA",
  side: "home" | "away",
  value: number,
  source: "Understat" | "Oracle Academy" = "Understat",
): CanonicalMetricObservation {
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  });
  const basis = "rolling_average" as const;
  return {
    metric,
    value,
    unit: "goals",
    measurement_basis: basis,
    subject: {
      entity_type: "team",
      canonical_team_id: side === "home"
        ? identity.canonical_home_team_id
        : identity.canonical_away_team_id,
      canonical_competition_id: identity.canonical_competition_id,
      canonical_event_id: identity.canonical_event_id,
      home_away_orientation: side,
    },
    provenance: {
      source_name: source,
      timestamp: fixture.prediction_at,
      as_of_date: fixture.prediction_at.slice(0, 10),
      measurement_basis: basis,
      sample_size: 3,
      fetch_method: source === "Understat" ? "python_scraper" : "local_dataset",
    },
  };
}

function archivedDataset(source: "Understat" | "Oracle Academy" = "Understat") {
  const base = smallDataset();
  const original = base.fixtures[0]!;
  const fixture = {
    ...original,
    pre_match_stats: undefined,
    pre_match_observations: [
      archivedObservation(original, "team_xG", "home", 1.6, source),
      archivedObservation(original, "team_xGA", "home", 1.0, source),
      archivedObservation(original, "team_xG", "away", 1.1, source),
      archivedObservation(original, "team_xGA", "away", 1.4, source),
    ],
  };
  return {
    fixtures: [fixture],
    odds: base.odds.filter((quote) => quote.fixture_id === fixture.id),
    results: base.results.filter((result) => result.fixture_id === fixture.id),
  };
}

const syntheticHomeWinPrediction: BacktestPredictionAdapter = ({ fixture }) => ({
  qualification: { status: "betting-qualified", reason: "test qualification" },
  top10: [{
    id: `pick-${fixture.id}`,
    name: "Match Result (1X2)",
    family: "Match Result",
    selection: `${fixture.home_team} Win`,
    rejected: false,
    qualification: { status: "betting-qualified", reason: "test pick" },
  }],
});

beforeEach(() => {
  resetOracleStatsServiceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOracleStatsServiceForTests();
});

describe("historical backtest replay", () => {
  it("calls the existing orchestrator once per fixture and withholds closing odds/results from prediction", async () => {
    const askSpy = vi.spyOn(oracleOrchestrator, "ask");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const contexts: Parameters<typeof syntheticHomeWinPrediction>[0][] = [];
    const predictionAdapter: BacktestPredictionAdapter = (context) => {
      contexts.push(context);
      return syntheticHomeWinPrediction(context);
    };

    const report = await runBacktest(smallDataset(), {
      prediction_adapter: predictionAdapter,
    });

    expect(askSpy).toHaveBeenCalledTimes(2);
    expect(askSpy.mock.calls[0]?.[0].requested_fields).toEqual(ORACLE_TEAM_METRIC_FIELDS);
    expect(askSpy.mock.calls[0]?.[0].fixture.canonical_event_id).toContain("replay-1");
    expect(contexts).toHaveLength(2);
    expect(contexts.every((context) =>
      context.decision_market_prices.every((quote) => quote.phase === "decision") &&
      !("result" in context) &&
      !("closing_odds" in context),
    )).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(report).toMatchObject({
      fixture_count: 2,
      oracle_requests: 2,
      fixtures_with_qualified_picks: 2,
      qualified_picks: 2,
      unsettled_qualified_picks: 0,
      prediction_mode: "injected-demo-or-test",
      financials: {
        settled_bets: 2,
        wins: 1,
        losses: 1,
        total_stake_units: 2,
        net_profit_units: 0.1,
        roi_pct: 5,
        yield_pct: 5,
        average_clv_pct: 5,
        clv_samples: 2,
      },
    });
    expect(report.bets[0]).toMatchObject({
      decision_odds: 2.1,
      closing_odds: 2,
      outcome: "won",
      profit_units: 1.1,
      clv_pct: 5,
    });
  });

  it("does not settle a pick unless both the Oracle result and pick are Betting-Qualified", async () => {
    const rankOnlyAdapter: BacktestPredictionAdapter = () => ({
      qualification: { status: "rank-only" },
      top10: [{
        id: "not-qualified",
        name: "Match Result (1X2)",
        family: "Match Result",
        selection: "Arsenal Win",
        qualification: { status: "betting-qualified" },
      }],
    });
    const report = await runBacktest({
      fixtures: [smallDataset().fixtures[0]],
      odds: smallDataset().odds.filter((quote) => quote.fixture_id === "replay-1"),
      results: [smallDataset().results[0]],
    }, { prediction_adapter: rankOnlyAdapter });

    expect(report.qualified_picks).toBe(0);
    expect(report.bets).toHaveLength(0);
    expect(report.financials.roi_pct).toBeNull();
  });

  it("tracks comparable CLV but leaves a qualified pick unsettled when the actual result is missing", async () => {
    const report = await runBacktest({
      fixtures: [smallDataset(false).fixtures[0]],
      odds: smallDataset(false).odds.filter((quote) => quote.fixture_id === "replay-1"),
      results: [],
    }, { prediction_adapter: syntheticHomeWinPrediction });

    expect(report.qualified_picks).toBe(1);
    expect(report.unsettled).toEqual([expect.objectContaining({ reason: "missing-result" })]);
    expect(report.financials.settled_bets).toBe(0);
    expect(report.financials.average_clv_pct).toBe(5);
    expect(report.financials.roi_pct).toBeNull();
  });

  it("retains exact archived provider lineage in the prediction context", async () => {
    const contexts: Parameters<BacktestPredictionAdapter>[0][] = [];
    await runBacktest(archivedDataset(), {
      prediction_adapter: (context) => {
        contexts.push(context);
        return null;
      },
    });
    const stats = contexts[0]?.historical_stats;

    expect(stats?.home.xg).toBe(1.6);
    expect(stats?.away.xga).toBe(1.4);
    expect(stats?.metadata.fieldSources).toMatchObject({
      home: { xg: "Understat", xga: "Understat" },
      away: { xg: "Understat", xga: "Understat" },
    });
    expect(stats?.metadata.fieldMeasurementBasis).toMatchObject({
      home: { xg: "rolling_average", xga: "rolling_average" },
      away: { xg: "rolling_average", xga: "rolling_average" },
    });
    expect(stats?.metadata.fieldSampleSizes).toMatchObject({
      home: { xg: 3, xga: 3 },
      away: { xg: 3, xga: 3 },
    });
  });

  it("allows archived provider xG/xGA evidence through the existing replay gate", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const report = await runBacktest(archivedDataset());

    expect(report.fixtures_with_qualified_picks).toBe(1);
    expect(report.qualified_picks).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not upgrade Academy local averages into betting qualification", async () => {
    const report = await runBacktest(archivedDataset("Oracle Academy"));

    expect(report.qualified_picks).toBe(0);
    expect(report.financials.settled_bets).toBe(0);
    expect(report.financials.roi_pct).toBeNull();
  });

  it("keeps local historical provenance rank-only on the real Oracle path without live requests", async () => {
    const askSpy = vi.spyOn(oracleOrchestrator, "ask");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const report = await runBacktest(createMockedBacktestDataset(1));

    expect(askSpy).toHaveBeenCalledTimes(1);
    expect(askSpy.mock.calls[0]?.[1].map((adapter) => adapter.source_name))
      .toEqual(["Backtest historical data"]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(report.prediction_mode).toBe("oracle");
    expect(report.oracle_requests).toBe(1);
    expect(report.qualified_picks).toBe(0);
    expect(report.financials.settled_bets).toBe(0);
    expect(report.financials.roi_pct).toBeNull();
  });
});
