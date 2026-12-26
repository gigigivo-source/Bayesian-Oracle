import { describe, expect, it } from "vitest";
import type { HistoricalOddsQuote } from "./ingestion";
import {
  archivedDecisionMarkets,
  bestArchivedDecisionMarket,
  type ArchivedV6Fixture,
} from "./v6Archive";

const FIXTURE: ArchivedV6Fixture = {
  id: "fixture:test",
  kickoff_at: "2020-01-02T15:00:00.000Z",
  prediction_at: "2020-01-02T14:30:00.000Z",
  home_team: "Arsenal",
  away_team: "Chelsea",
};

function quote(
  selection: "Home" | "Draw" | "Away",
  decimalOdds: number,
  overrides: Partial<HistoricalOddsQuote> = {},
): HistoricalOddsQuote {
  return {
    fixture_id: FIXTURE.id,
    phase: "decision",
    observed_at: FIXTURE.prediction_at,
    timestamp_basis: "inferred-decision-cutoff",
    source_column: `test${selection}`,
    market_label: "h2h",
    selection,
    line: null,
    decimal_odds: decimalOdds,
    source: "test bookmaker feed",
    bookmaker: "Bet365",
    ...overrides,
  };
}

function line(bookmaker: string, odds: [number, number, number], overrides: Partial<HistoricalOddsQuote> = {}) {
  return (["Home", "Draw", "Away"] as const).map((selection, index) =>
    quote(selection, odds[index], { bookmaker, ...overrides }));
}

describe("archived V6 decision markets", () => {
  it("extracts complete same-book lines and keeps inferred provenance", () => {
    const markets = archivedDecisionMarkets(FIXTURE, [
      ...line("Bet365", [1.5, 4, 6]),
      ...line("Pinnacle", [1.8, 3.5, 5]),
      quote("Home", 1.1, { phase: "closing", observed_at: "2020-01-02T14:59:00.000Z", timestamp_basis: "inferred-pre-kickoff-close" }),
      quote("Home", 1.2, { bookmaker: null, source_column: "AvgH" }),
    ]);
    expect(markets).toHaveLength(2);
    expect(markets[0]).toMatchObject({
      fixtureId: FIXTURE.id,
      bookmaker: "Bet365",
      observedAt: FIXTURE.prediction_at,
      timestampBasis: "inferred-decision-cutoff",
    });
    expect(markets[0]?.probabilities.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(bestArchivedDecisionMarket(markets)?.bookmaker).toBe("Pinnacle");
  });

  it("rejects closing, post-cutoff, mixed-book, duplicate, and wrong-fixture quotes", () => {
    expect(archivedDecisionMarkets(FIXTURE, line("Bet365", [1.5, 4, 6], {
      phase: "closing",
      observed_at: "2020-01-02T14:59:00.000Z",
      timestamp_basis: "inferred-pre-kickoff-close",
    }))).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, line("Bet365", [1.5, 4, 6], {
      observed_at: "2020-01-02T14:31:00.000Z",
    }))).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, [
      quote("Home", 1.5, { bookmaker: "Bet365" }),
      ...line("Pinnacle", [1.8, 3.5, 5]).slice(1),
    ])).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, [
      ...line("Bet365", [1.5, 4, 6]),
      quote("Home", 1.6),
    ])).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, line("Bet365", [1.5, 4, 6], { fixture_id: "another" }))).toEqual([]);
  });

  it("does not assemble a line from different observation times or unknown basis", () => {
    const mixedTimes = line("Bet365", [1.5, 4, 6], { timestamp_basis: "source-reported" });
    mixedTimes[0] = { ...mixedTimes[0], observed_at: "2020-01-02T14:29:00.000Z" };
    expect(archivedDecisionMarkets(FIXTURE, mixedTimes)).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, line("Bet365", [1.5, 4, 6], {
      timestamp_basis: "inferred-pre-kickoff-close",
    }))).toEqual([]);
    expect(archivedDecisionMarkets(FIXTURE, line("Bet365", [1.5, 4, 6], { bookmaker: null }))).toEqual([]);
  });
});
