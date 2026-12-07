import { describe, expect, it } from "vitest";
import {
  BacktestDatasetError,
  ingestHistoricalDataset,
  ingestHistoricalJsonFiles,
} from "./ingestion";

const fixture = {
  id: "fixture-1",
  league_slug: "eng.1",
  league_name: "Premier League",
  prediction_at: "2025-01-01T17:30:00.000Z",
  kickoff_at: "2025-01-01T18:00:00.000Z",
  home_team: "Arsenal",
  away_team: "Chelsea",
  neutral_site: false,
  pre_match_stats: {
    as_of: "2025-01-01T16:00:00.000Z",
    sample_size: 8,
    home: { team_xg: 1.65, team_xga: 0.98, corners_per_game: 5.4 },
    away: { team_xg: 1.2, team_xga: 1.4, goals_scored: 1.1 },
  },
};

const odds = [
  {
    fixture_id: "fixture-1",
    phase: "decision",
    observed_at: "2025-01-01T17:20:00.000Z",
    market_label: "h2h",
    selection: "Home",
    line: null,
    decimal_odds: 2.1,
    source: "local-test-feed",
    bookmaker: "Test Book",
  },
  {
    fixture_id: "fixture-1",
    phase: "closing",
    observed_at: "2025-01-01T17:59:00.000Z",
    market_label: "h2h",
    selection: "Home",
    line: null,
    decimal_odds: 2,
    source: "local-test-feed",
    bookmaker: "Test Book",
  },
];

const results = [{
  fixture_id: "fixture-1",
  home_score: 2,
  away_score: 1,
  home_stats: { corners: 7, yellowCards: 2, redCards: 0 },
  away_stats: { corners: 4, yellowCards: 3, redCards: 0 },
  goal_events: [{ team: "home", minute: 17 }, { team: "away", minute: 64 }],
}];

describe("historical backtest ingestion", () => {
  it("ingests separate fixtures, decision/closing odds, and actual results", () => {
    const dataset = ingestHistoricalDataset({ fixtures: [fixture], odds, results });
    expect(dataset.fixtures).toHaveLength(1);
    expect(dataset.fixtures[0]?.pre_match_stats?.home.team_xg).toBe(1.65);
    expect(dataset.odds.map((quote) => quote.phase)).toEqual(["decision", "closing"]);
    expect(dataset.results[0]).toMatchObject({
      fixture_id: "fixture-1",
      home_score: 2,
      away_score: 1,
      home_stats: { corners: 7 },
      goal_events: [{ team: "home", minute: 17 }, { team: "away", minute: 64 }],
    });
  });

  it("loads the common three-JSON-file layout", () => {
    const dataset = ingestHistoricalJsonFiles({
      fixtures: JSON.stringify([fixture]),
      odds: JSON.stringify(odds),
      results: JSON.stringify(results),
    });
    expect(dataset.fixtures[0]?.id).toBe("fixture-1");
    expect(dataset.odds).toHaveLength(2);
    expect(dataset.results).toHaveLength(1);
  });

  it("rejects post-cutoff pre-match stats and decision odds to prevent look-ahead", () => {
    expect(() => ingestHistoricalDataset({
      fixtures: [{
        ...fixture,
        pre_match_stats: { ...fixture.pre_match_stats, as_of: "2025-01-01T17:31:00Z" },
      }],
      odds,
      results,
    })).toThrow(/must not be later than prediction_at/);

    expect(() => ingestHistoricalDataset({
      fixtures: [fixture],
      odds: [{ ...odds[0], observed_at: "2025-01-01T17:31:00Z" }],
      results,
    })).toThrow(/decision odds must be available by prediction_at/);
  });

  it("rejects malformed odds, duplicate IDs, and dangling result references", () => {
    expect(() => ingestHistoricalDataset({
      fixtures: [fixture],
      odds: [{ ...odds[0], decimal_odds: 1 }],
      results,
    })).toThrow(/decimal odds must be greater than 1/);

    expect(() => ingestHistoricalDataset({
      fixtures: [fixture, fixture],
      odds: [],
      results: [],
    })).toThrow(/duplicate fixture id/);

    expect(() => ingestHistoricalDataset({
      fixtures: [fixture],
      odds: [],
      results: [{ ...results[0], fixture_id: "missing" }],
    })).toThrow(/does not reference a known fixture/);
  });

  it("rejects malformed JSON with a path-aware dataset error", () => {
    expect(() => ingestHistoricalJsonFiles({ fixtures: "[", odds: "[]", results: "[]" }))
      .toThrow(BacktestDatasetError);
  });
});
