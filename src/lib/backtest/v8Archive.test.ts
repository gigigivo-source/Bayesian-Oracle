import { describe, expect, it } from "vitest";
import {
  assertV8HoldoutIsolation,
  assertV8InnerIsolation,
  parseV8Archive,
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
});
