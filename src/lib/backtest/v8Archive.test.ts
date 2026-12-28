import { describe, expect, it } from "vitest";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import type { CanonicalMetricObservation } from "../data/oracleContract";
import {
  assertV8HoldoutIsolation,
  assertV8InnerIsolation,
  parseV8Archive,
  prepareV8Rows,
} from "./v8Archive";
import type { V8ReplayRow } from "./v8Replay";

function fixture(id: string, leagueSlug: string) {
  return {
    id,
    league_slug: leagueSlug,
    league_name: leagueSlug,
    kickoff_at: "2020-01-10T20:00:00.000Z",
    prediction_at: "2020-01-10T18:00:00.000Z",
    home_team: `${id} Home`,
    away_team: `${id} Away`,
    neutral_site: false,
  };
}

function quote(id: string, selection: string) {
  return {
    fixture_id: id,
    phase: "decision",
    observed_at: "2020-01-10T18:00:00.000Z",
    timestamp_basis: "source-reported",
    market_label: "h2h",
    selection,
    line: null,
    decimal_odds: 2.5,
    source: "test",
    bookmaker: "book",
  };
}

function completeFixture(id: string) {
  const base = fixture(id, "eng.1");
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: base.league_slug,
    eventId: base.id,
    homeTeam: base.home_team,
    awayTeam: base.away_team,
    date: base.kickoff_at,
    state: "pre",
  });
  const specs = [
    ["team_xG", "Understat"],
    ["team_xGA", "Understat"],
    ["goals_scored", "Oracle Academy"],
    ["goals_conceded", "Oracle Academy"],
    ["corner_average_per_game", "Oracle Academy"],
  ] as const;
  const observations = (["home", "away"] as const).flatMap((side) =>
    specs.map(([metric, source], index) => {
      const basis = source === "Understat" ? "rolling_average" as const : "historical_average" as const;
      return {
        metric,
        value: 1 + index * 0.25 + (side === "away" ? 0.1 : 0),
        unit: metric === "corner_average_per_game" ? "corners_per_game" as const : "goals" as const,
        measurement_basis: basis,
        subject: {
          entity_type: "team",
          canonical_team_id: side === "home" ? identity.canonical_home_team_id : identity.canonical_away_team_id,
          canonical_competition_id: identity.canonical_competition_id,
          canonical_event_id: identity.canonical_event_id,
          home_away_orientation: side,
        },
        provenance: {
          source_name: source,
          timestamp: source === "Understat" ? "2020-01-10T17:00:00.000Z" : "2020-01-10T18:00:00.000Z",
          as_of_date: "2020-01-09",
          measurement_basis: basis,
          sample_size: 3,
          fetch_method: source === "Understat" ? "python_scraper" : "local_dataset",
        },
      } as CanonicalMetricObservation;
    }));
  return { ...base, pre_match_observations: observations };
}

function completeQuotes(id: string) {
  return (["Home", "Draw", "Away"] as const).map((selection, index) => ({
    ...quote(id, selection),
    observed_at: "2020-01-10T18:00:00.000Z",
    timestamp_basis: "inferred-decision-cutoff" as const,
    decimal_odds: [2, 3, 4][index]!,
  }));
}

function rawArchive(nested = false) {
  const dataset = {
    fixtures: [fixture("epl", "eng.1"), fixture("laliga", "esp.1")],
    odds: [
      quote("epl", "Home"), quote("laliga", "Home"),
    ],
    results: [
      { fixture_id: "epl", home_score: 1, away_score: 0 },
      { fixture_id: "laliga", home_score: 0, away_score: 1 },
    ],
  };
  return nested ? { dataset } : dataset;
}

function timelineRow(id: string, predictionAt: string, kickoffAt = predictionAt): V8ReplayRow {
  return { id, predictionAt, kickoffAt } as V8ReplayRow;
}

describe("V8 archive isolation", () => {
  it.each([false, true])("removes EPL fixtures and their references from training (nested=%s)", (nested) => {
    const parsed = parseV8Archive(Buffer.from(JSON.stringify(rawArchive(nested))), "training");
    expect(parsed.excludedFixtures).toBe(1);
    expect(parsed.dataset.fixtures.map((row) => row.id)).toEqual(["laliga"]);
    expect(parsed.dataset.odds.map((row) => row.fixture_id)).toEqual(["laliga"]);
    expect(parsed.dataset.results.map((row) => row.fixture_id)).toEqual(["laliga"]);
  });

  it("keeps only EPL rows in an explicitly supplied holdout view", () => {
    const parsed = parseV8Archive(Buffer.from(JSON.stringify(rawArchive())), "holdout");
    expect(parsed.excludedFixtures).toBe(1);
    expect(parsed.dataset.fixtures.map((row) => row.id)).toEqual(["epl"]);
    expect(parsed.dataset.odds.map((row) => row.fixture_id)).toEqual(["epl"]);
    expect(parsed.dataset.results.map((row) => row.fixture_id)).toEqual(["epl"]);
  });

  it("rejects overlapping or non-chronological inner splits", () => {
    const train = [timelineRow("train", "2019-12-01T18:00:00.000Z", "2019-12-01T20:00:00.000Z")];
    const validation = [timelineRow("validation", "2020-01-02T18:00:00.000Z", "2020-01-02T20:00:00.000Z")];
    expect(() => assertV8InnerIsolation(train, validation)).not.toThrow();
    expect(() => assertV8InnerIsolation(train, train)).toThrow(/overlapping|non-empty/);
    expect(() => assertV8InnerIsolation(validation, train)).toThrow(/forward in time/);
  });

  it("requires the fresh exam to be disjoint and later than all training rows", () => {
    const training = [timelineRow("train", "2021-05-01T18:00:00.000Z", "2021-05-01T20:00:00.000Z")];
    const later = [timelineRow("later", "2023-08-01T18:00:00.000Z", "2023-08-01T20:00:00.000Z")];
    expect(() => assertV8HoldoutIsolation(training, later)).not.toThrow();
    expect(() => assertV8HoldoutIsolation(training, training)).toThrow(/overlapping/);
    expect(() => assertV8HoldoutIsolation(later, training)).toThrow(/later than every training/);
  });

  it("collects eligible and skipped ledger entries only when requested", () => {
    const complete = completeFixture("complete");
    const incomplete = fixture("incomplete", "eng.1");
    const dataset = {
      fixtures: [complete, incomplete],
      odds: [...completeQuotes("complete"), ...completeQuotes("incomplete")],
      results: [
        { fixture_id: "complete", home_score: 1, away_score: 0 },
        { fixture_id: "incomplete", home_score: 0, away_score: 1 },
      ],
    };
    const parsed = parseV8Archive(Buffer.from(JSON.stringify(dataset)), "holdout");
    const split = () => "fresh_epl_holdout" as const;
    const normal = prepareV8Rows(parsed.dataset, "holdout", split);
    expect(normal.fixtureLedger).toBeUndefined();

    const withLedger = prepareV8Rows(parsed.dataset, "holdout", split, { includeFixtureLedger: true });
    expect(withLedger.rows).toEqual(normal.rows);
    expect(withLedger.observationCount).toBe(normal.observationCount);
    expect(withLedger.skippedByReason).toEqual(normal.skippedByReason);
    expect(withLedger.fixtureLedger).toHaveLength(2);

    const eligible = withLedger.fixtureLedger?.find((entry) => entry.id === "complete");
    expect(eligible).toMatchObject({
      status: "eligible",
      skipReason: null,
      observationCount: 10,
      completeDecisionMarketCount: 1,
      selectedBookmaker: "book",
    });
    expect(eligible?.observationAudit).toHaveLength(10);

    const skipped = withLedger.fixtureLedger?.find((entry) => entry.id === "incomplete");
    expect(skipped).toMatchObject({
      status: "skipped",
      skipReason: "pre_match_features_or_decision_market_unavailable",
      observationCount: 0,
      completeDecisionMarketCount: 1,
    });
    expect(skipped?.issues).toEqual(expect.arrayContaining([
      "no_valid_home_team_xG",
      "no_valid_away_team_xG",
    ]));
  });
});
