import { describe, expect, it } from "vitest";
import { emptyCanonicalMatchStats } from "../data/types";
import type { Market } from "../engine/types";
import type { HistoricalOddsQuote } from "./ingestion";
import {
  bestMatchingQuote,
  calculateClvPercent,
  closingResultForFixture,
  profitForEntry,
  settlePickFromResult,
  summarizeFinancialMetrics,
} from "./metrics";

const market: Pick<Market, "name" | "selection" | "family"> = {
  name: "Match Result (1X2)",
  selection: "Arsenal Win",
  family: "Match Result",
};

const quote = (overrides: Partial<HistoricalOddsQuote>): HistoricalOddsQuote => ({
  fixture_id: "fixture-1",
  phase: "decision",
  observed_at: "2025-01-01T17:00:00.000Z",
  market_label: "h2h",
  selection: "Home",
  line: null,
  decimal_odds: 2.1,
  source: "local-feed",
  bookmaker: "Local Book",
  ...overrides,
});

describe("backtest market and financial metrics", () => {
  it("matches real historical quotes using Oracle market and selection semantics", () => {
    const best = bestMatchingQuote(market, [
      quote({ decimal_odds: 2.05 }),
      quote({ decimal_odds: 2.2, bookmaker: "Other Book" }),
      quote({ selection: "Away", decimal_odds: 4.5 }),
    ], "Arsenal", "Chelsea");
    expect(best?.decimal_odds).toBe(2.2);
    expect(best?.bookmaker).toBe("Other Book");
  });

  it("calculates odds-based CLV as decision price over closing price minus one", () => {
    expect(calculateClvPercent(2.1, 2)).toBe(5);
    expect(calculateClvPercent(1.9, 2)).toBe(-5);
    expect(() => calculateClvPercent(1, 2)).toThrow(/greater than 1/);
  });

  it("settles a qualified market against the actual final score", () => {
    const fixture = {
      id: "fixture-1",
      league_slug: "eng.1",
      kickoff_at: "2025-01-01T18:00:00.000Z",
      home_team: "Arsenal",
      away_team: "Chelsea",
    };
    const result = closingResultForFixture(fixture, { home_score: 2, away_score: 1 });
    expect(settlePickFromResult(
      { name: "Match Result (1X2)", selection: "Arsenal Win" },
      result,
      null,
      Date.parse("2025-01-03T00:00:00Z"),
    )).toBe("won");
    expect(settlePickFromResult(
      { name: "Total Goals O/U 2.5", selection: "Under 2.5" },
      result,
      null,
      Date.parse("2025-01-03T00:00:00Z"),
    )).toBe("lost");
  });

  it("settles a line push distinctly from a missing-stat void", () => {
    const fixture = {
      id: "fixture-1",
      league_slug: "eng.1",
      kickoff_at: "2025-01-01T18:00:00.000Z",
      home_team: "Arsenal",
      away_team: "Chelsea",
    };
    const result = closingResultForFixture(fixture, { home_score: 1, away_score: 1 });
    expect(settlePickFromResult(
      { name: "Draw No Bet", selection: "Arsenal DNB" },
      result,
      null,
      Date.parse("2025-01-03T00:00:00Z"),
    )).toBe("push");

    const stats = emptyCanonicalMatchStats({
      leagueSlug: "eng.1",
      eventId: "fixture-1",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      date: fixture.kickoff_at,
      state: "post",
    });
    expect(settlePickFromResult(
      { name: "Total Corners O/U 8.5", selection: "Over 8.5" },
      result,
      stats,
      Date.parse("2025-01-03T00:00:00Z"),
    )).toBeNull();
  });

  it("calculates flat-stake PnL, ROI, yield, and mean CLV", () => {
    const metrics = summarizeFinancialMetrics([
      { outcome: "won", stake_units: 1, closing_odds: 2 },
      { outcome: "lost", stake_units: 1, closing_odds: 1.5 },
      { outcome: "push", stake_units: 1, closing_odds: 3 },
    ], [10, 20]);

    expect(metrics).toEqual({
      settled_bets: 3,
      wins: 1,
      losses: 1,
      pushes: 1,
      total_stake_units: 3,
      net_profit_units: 0,
      roi_pct: 0,
      yield_pct: 0,
      average_clv_pct: 15,
      clv_samples: 2,
    });
    expect(profitForEntry({ outcome: "won", stake_units: 2, closing_odds: 2.5 })).toBe(3);
    expect(summarizeFinancialMetrics([], []).roi_pct).toBeNull();
    expect(summarizeFinancialMetrics([], []).yield_pct).toBeNull();
    expect(summarizeFinancialMetrics([], []).average_clv_pct).toBeNull();
  });
});
