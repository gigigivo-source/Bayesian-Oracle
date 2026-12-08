import { describe, expect, it } from "vitest";
import type { HistoricalBacktestDataset, HistoricalFixture } from "./ingestion";
import { mergeHistoricalXG, type HistoricalXGPartition } from "./historicalXGMerge";
import type { HistoricalXGMatch } from "./historicalXGFetcher";

function fixture(
  id: string,
  kickoff: string,
  home = "Arsenal",
  away = "Chelsea",
): HistoricalFixture {
  const kickoffMs = Date.parse(kickoff);
  return {
    id,
    league_slug: "eng.1",
    league_name: "Premier League",
    kickoff_at: kickoff,
    prediction_at: new Date(kickoffMs - 30 * 60_000).toISOString(),
    prediction_time_basis: "inferred-lead-time",
    home_team: home,
    away_team: away,
    neutral_site: false,
  };
}

function xgMatch(
  season: string,
  date: string,
  sourceId: string,
  homeXg: number,
  awayXg: number,
  home = "Arsenal",
  away = "Chelsea",
): HistoricalXGMatch {
  return {
    season,
    league: "E0",
    source_match_id: sourceId,
    match_date: date,
    home_team: home,
    away_team: away,
    home_score: 1,
    away_score: 0,
    home_xg: homeXg,
    away_xg: awayXg,
    shot_count: 20,
    source_path: "datasets/epl/shots_epl_19-20.csv",
  };
}

function partition(fixtures: HistoricalFixture[]): HistoricalXGPartition {
  const dataset: HistoricalBacktestDataset = {
    fixtures,
    odds: [],
    results: fixtures.map((item) => ({ fixture_id: item.id, home_score: 1, away_score: 0 })),
  };
  return { season: "1920", league: "E0", timezone: "Europe/London", dataset };
}

describe("Phase 10 Understat xG historical merge", () => {
  it("joins results by season, league, teams, date and score, then creates causal rolling xG/xGA", () => {
    const fixtures = [1, 2, 3, 4, 5].map((day) => fixture(
      `fixture-${day}`,
      `2020-01-0${day}T15:00:00.000Z`,
    ));
    const xg = [
      xgMatch("1920", "2020-01-01", "m1", 1, 0.5),
      xgMatch("1920", "2020-01-02", "m2", 2, 0.6),
      xgMatch("1920", "2020-01-03", "m3", 3, 0.7),
      xgMatch("1920", "2020-01-04", "m4", 4, 0.8),
      xgMatch("1920", "2020-01-05", "m5", 9, 1.5),
    ];
    const result = mergeHistoricalXG([partition(fixtures)], xg);

    expect(result.joined_match_count).toBe(5);
    expect(result.feature_fixture_count).toBe(2);
    expect(result.coverage).toEqual([expect.objectContaining({
      fixtures: 5,
      understat_matches: 5,
      joined_fixtures: 5,
      xg_feature_fixtures: 2,
    })]);
    const fixtureFour = result.snapshots.find((snapshot) => snapshot.fixture_id === "fixture-4");
    expect(fixtureFour?.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "team_xG", value: 2, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
      expect.objectContaining({ metric: "team_xGA", value: 0.6, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
    ]));
    const fixtureFive = result.snapshots.find((snapshot) => snapshot.fixture_id === "fixture-5");
    expect(fixtureFive?.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "team_xG", value: 2.5, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
      expect.objectContaining({ metric: "team_xGA", value: 0.65, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
      expect.objectContaining({ metric: "team_xG", value: 0.65, subject: expect.objectContaining({ home_away_orientation: "away" }) }),
      expect.objectContaining({ metric: "team_xGA", value: 2.5, subject: expect.objectContaining({ home_away_orientation: "away" }) }),
    ]));
    expect(fixtureFive?.observations.every((observation) =>
      observation.provenance.fetch_method === "python_scraper" && observation.measurement_basis === "rolling_average",
    )).toBe(true);
  });

  it("excludes a same-day match that could not have finished by the decision cutoff", () => {
    const fixtures = [
      fixture("a1", "2020-01-01T15:00:00.000Z"),
      fixture("a2", "2020-01-02T15:00:00.000Z"),
      fixture("a3", "2020-01-03T15:00:00.000Z"),
      fixture("same-day", "2020-01-04T11:00:00.000Z", "Arsenal", "Tottenham"),
      fixture("target", "2020-01-04T13:00:00.000Z"),
    ];
    const xg = [
      xgMatch("1920", "2020-01-01", "m1", 1, 0.3),
      xgMatch("1920", "2020-01-02", "m2", 2, 0.4),
      xgMatch("1920", "2020-01-03", "m3", 3, 0.5),
      xgMatch("1920", "2020-01-04", "m4", 100, 0.1, "Arsenal", "Tottenham"),
      xgMatch("1920", "2020-01-04", "m5", 8, 0.6),
    ];
    const result = mergeHistoricalXG([partition(fixtures)], xg);
    const target = result.snapshots.find((snapshot) => snapshot.fixture_id === "target");
    expect(target?.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "team_xG", value: 2, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
      expect.objectContaining({ metric: "team_xGA", value: 0.4, subject: expect.objectContaining({ home_away_orientation: "home" }) }),
    ]));
    expect(target?.observations.some((observation) => observation.value > 10)).toBe(false);
  });

  it("normalizes known Understat/football-data team names and rejects score mismatches", () => {
    const manUnitedFixture = fixture("man-utd", "2020-01-10T15:00:00.000Z", "Man United", "Chelsea");
    const match = xgMatch("1920", "2020-01-10", "man-xg", 1.4, 0.8, "Manchester United", "Chelsea");
    const joined = mergeHistoricalXG([partition([manUnitedFixture])], [match]);
    expect(joined.joined_match_count).toBe(1);

    expect(() => mergeHistoricalXG([partition([manUnitedFixture])], [{ ...match, home_score: 0 }]))
      .toThrow(/score mismatch/);
  });
});
