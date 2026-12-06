import { describe, expect, it } from "vitest";
import type { RealMarketPrice } from "../data/matchEnrichment";
import type { Market } from "./types";
import { applyRealMarketPrices } from "./oracleOdds";

const market = (overrides: Partial<Market>): Market => ({
  id: "market-1",
  name: "Total Goals O/U 2.5",
  family: "goals",
  selection: "Over 2.5",
  hitRate: 0.6,
  ciLower: 0.5,
  ciUpper: 0.7,
  ciWidth: 0.2,
  fairOddsBest: 1.43,
  fairOddsWorst: 2,
  mqs: 6,
  grade: "B",
  confidence: "MEDIUM",
  disagreementIndex: 0.05,
  rejected: false,
  niche: false,
  ...overrides,
});

const quote = (overrides: Partial<RealMarketPrice>): RealMarketPrice => ({
  source: "The Odds API",
  bookmaker: "Pinnacle",
  marketLabel: "totals",
  selection: "Over",
  line: 2.5,
  decimalOdds: 2.1,
  ...overrides,
});

describe("Oracle real bookmaker pricing", () => {
  it("matches by market, selection and line, chooses the best actual quote, and calculates EV/Kelly", () => {
    const goals = market({ id: "goals" });
    const wrongLine = market({ id: "wrong-line", name: "Total Goals O/U 3.5", selection: "Over 3.5" });
    const corners = market({ id: "corners", name: "Total Corners O/U 9.5", family: "corners", selection: "Over 9.5" });
    const prices = [
      quote({ bookmaker: "Pinnacle", decimalOdds: 2.05 }),
      quote({ bookmaker: "Bet365", decimalOdds: 2.1 }),
      quote({ bookmaker: "Invalid", decimalOdds: 1 }),
    ];

    const count = applyRealMarketPrices([goals, wrongLine, corners], prices, "Arsenal", "Chelsea");

    expect(count).toBe(1);
    expect(goals.marketOdds).toBe(2.1);
    expect(goals.marketOddsSource).toBe("The Odds API");
    expect(goals.marketOddsBookmaker).toBe("Bet365");
    expect(goals.valueEdge).toBeCloseTo(0.6 - 1 / 2.1, 4);
    expect(goals.kelly).toBeCloseTo(0.2364, 4);
    expect(wrongLine).not.toHaveProperty("marketOdds");
    expect(wrongLine).not.toHaveProperty("valueEdge");
    expect(corners).not.toHaveProperty("marketOdds");
    expect(corners).not.toHaveProperty("kelly");
  });

  it("matches Bzzoiro encoded goal-total and corners markets only at the generated line", () => {
    const goals = market({ name: "Total Goals O/U 2.5", selection: "Under 2.5" });
    const corners = market({
      name: "Total Corners O/U 9.5", family: "corners", selection: "Over 9.5",
    });
    const wrongLine = market({
      name: "Total Corners O/U 10.5", family: "corners", selection: "Over 10.5",
    });
    const prices = [
      quote({ marketLabel: "over_under_25", selection: "Under", line: 2.5, decimalOdds: 1.85 }),
      quote({ marketLabel: "total_corners", selection: "Over", line: 9.5, decimalOdds: 2.05 }),
    ];

    expect(applyRealMarketPrices([goals, corners, wrongLine], prices, "Arsenal", "Chelsea")).toBe(2);
    expect(goals.marketOdds).toBe(1.85);
    expect(corners.marketOdds).toBe(2.05);
    expect(wrongLine).not.toHaveProperty("marketOdds");
  });

  it("prices 1X2, double chance, draw-no-bet, and BTTS only against matching real outcomes", () => {
    const result = market({ name: "Match Result (1X2)", family: "match_result", selection: "Arsenal Win", hitRate: 0.58 });
    const doubleChance = market({ name: "Double Chance", family: "match_result", selection: "Arsenal or Draw", hitRate: 0.82 });
    const drawNoBet = market({ name: "Draw No Bet", family: "match_result", selection: "Chelsea DNB", hitRate: 0.56 });
    const btts = market({ name: "Both Teams To Score", family: "goals", selection: "Yes", hitRate: 0.62 });
    const prices = [
      quote({ marketLabel: "h2h", selection: "Home", line: null, decimalOdds: 2.25 }),
      quote({ source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "Double Chance", selection: "1X", line: null, decimalOdds: 1.42 }),
      quote({ source: "Bzzoiro", bookmaker: "Bet365", marketLabel: "draw_no_bet", selection: "Away", line: null, decimalOdds: 2.05 }),
      quote({ marketLabel: "btts", selection: "Yes", line: null, decimalOdds: 1.95 }),
    ];

    expect(applyRealMarketPrices([result, doubleChance, drawNoBet, btts], prices, "Arsenal", "Chelsea")).toBe(4);
    expect(result.marketOdds).toBe(2.25);
    expect(doubleChance.marketOdds).toBe(1.42);
    expect(doubleChance.marketOddsSource).toBe("Bzzoiro");
    expect(drawNoBet.marketOddsBookmaker).toBe("Bet365");
    expect(btts.marketOdds).toBe(1.95);
  });

  it("does not emit prices, edges, or Kelly stakes when no provider quote matches", () => {
    const candidate = market({
      marketOdds: 9,
      marketOddsSource: "stale source",
      marketOddsBookmaker: "stale book",
      valueEdge: 0.9,
      kelly: 0.25,
    });

    expect(applyRealMarketPrices([candidate], [], "Arsenal", "Chelsea")).toBe(0);
    expect(candidate).not.toHaveProperty("marketOdds");
    expect(candidate).not.toHaveProperty("marketOddsSource");
    expect(candidate).not.toHaveProperty("marketOddsBookmaker");
    expect(candidate).not.toHaveProperty("valueEdge");
    expect(candidate).not.toHaveProperty("kelly");
  });
});
