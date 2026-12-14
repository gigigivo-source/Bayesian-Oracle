import { describe, expect, it } from "vitest";
import type { Market } from "./types";
import { bookmakerQuoteForMarket, findValueBets, type BookmakerOdds } from "./value";

function market(name: string, selection: string, hitRate = 0.72): Market {
  return {
    id: `${name}-${selection}`,
    name,
    family: "Match Result",
    selection,
    hitRate,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    uncertaintyStatus: "not_empirically_calibrated",
    fairOdds: 1 / hitRate,
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "UNRATED",
    confidence: "MEDIUM",
    disagreementIndex: null,
    rejected: false,
    niche: false,
  };
}

const ONE_X_TWO_ONLY: BookmakerOdds = {
  provider: "Test Book",
  homeML: -120,
  drawML: 250,
  awayML: 300,
};

describe("bookmakerQuoteForMarket", () => {
  it("returns a real 1X2 price even when there is no positive model edge", () => {
    const quote = bookmakerQuoteForMarket(
      market("Match Result (1X2)", "Arsenal Win", 0.40),
      { ...ONE_X_TWO_ONLY, homeML: -300 },
      "Arsenal",
      "Chelsea",
    );

    expect(quote).toEqual({ decimalOdds: 1 + 100 / 300, provider: "Test Book" });
  });

  it("uses direct Double Chance quotes and refuses synthetic 1X2 substitutes", () => {
    const pick = market("Double Chance 1X", "Arsenal or Draw (1X)");
    expect(bookmakerQuoteForMarket(pick, ONE_X_TWO_ONLY, "Arsenal", "Chelsea")).toBeNull();
    expect(bookmakerQuoteForMarket(
      pick,
      { ...ONE_X_TWO_ONLY, doubleChance: { "1X": 1.42 }, doubleChanceProvider: "Direct DC" },
      "Arsenal",
      "Chelsea",
    )).toEqual({ decimalOdds: 1.42, provider: "Direct DC" });
  });

  it("does not accept a placeholder or aggregate label as provider identity", () => {
    for (const provider of ["Unknown", "ESPN Pickcenter", "The Odds API · Bet365", "Bzzoiro Consensus"]) {
      expect(bookmakerQuoteForMarket(
        market("Match Result (1X2)", "Arsenal Win"),
        { ...ONE_X_TWO_ONLY, provider, homeML: -120 },
        "Arsenal",
        "Chelsea",
      )).toBeNull();
    }
  });

  it("does not borrow the 1X2 provider identity for a separate Double Chance feed", () => {
    expect(bookmakerQuoteForMarket(
      market("Double Chance 1X", "Arsenal or Draw (1X)"),
      { ...ONE_X_TWO_ONLY, doubleChance: { "1X": 1.42 } },
      "Arsenal",
      "Chelsea",
    )).toBeNull();
  });

  it("maps only the direct over/under side at the quoted total line", () => {
    const over = market("Total Goals O/U 2.5", "Over 2.5");
    const odds: BookmakerOdds = {
      provider: "  Test Book  ",
      overUnder: 2.5,
      overOdds: 110,
      underOdds: -120,
    };

    expect(bookmakerQuoteForMarket(over, odds, "Arsenal", "Chelsea")).toEqual({
      decimalOdds: 2.1,
      provider: "Test Book",
    });
    expect(bookmakerQuoteForMarket(
      market("Total Goals O/U 3.5", "Over 3.5"),
      odds,
      "Arsenal",
      "Chelsea",
    )).toBeNull();
  });

  it("does not treat a model fair price as a bookmaker quote", () => {
    expect(bookmakerQuoteForMarket(
      market("Both Teams To Score", "Yes"),
      ONE_X_TWO_ONLY,
      "Arsenal",
      "Chelsea",
    )).toBeNull();
  });
});

describe("findValueBets — Double Chance price provenance", () => {
  it("does not synthesize Double Chance odds from 1X2 quotes", () => {
    const bets = findValueBets(
      [market("Double Chance 1X", "Arsenal or Draw (1X)")],
      ONE_X_TWO_ONLY,
      "Arsenal",
      "Chelsea",
    );

    expect(bets).toEqual([]);
  });

  it("uses a direct market-specific decimal quote when supplied", () => {
    const bets = findValueBets(
      [market("Double Chance 1X", "Arsenal or Draw (1X)", 0.72)],
      {
        ...ONE_X_TWO_ONLY,
        provider: "Match Odds Source",
        doubleChance: { "1X": 1.8 },
        doubleChanceProvider: "Direct DC Source",
      },
      "Arsenal",
      "Chelsea",
    );

    expect(bets).toHaveLength(1);
    expect(bets[0]).toMatchObject({
      bookDecimalOdds: 1.8,
      bookImpliedProbability: 1 / 1.8,
      provider: "Direct DC Source",
    });
    expect(bets[0].valueEdge).toBeCloseTo(0.72 - 1 / 1.8);
  });

  it("ignores invalid direct Double Chance prices", () => {
    const bets = findValueBets(
      [market("Double Chance 1X", "Arsenal or Draw (1X)")],
      { ...ONE_X_TWO_ONLY, doubleChance: { "1X": 1 } },
      "Arsenal",
      "Chelsea",
    );

    expect(bets).toEqual([]);
  });

  it("ignores non-finite or zero American prices", () => {
    expect(findValueBets(
      [market("Match Result (1X2)", "Arsenal Win")],
      { ...ONE_X_TWO_ONLY, homeML: Number.POSITIVE_INFINITY },
      "Arsenal",
      "Chelsea",
    )).toEqual([]);
    expect(findValueBets(
      [market("Match Result (1X2)", "Arsenal Win")],
      { ...ONE_X_TWO_ONLY, homeML: 0 },
      "Arsenal",
      "Chelsea",
    )).toEqual([]);
  });

  it("keeps direct Match Result pricing unchanged", () => {
    const bets = findValueBets(
      [market("Match Result (1X2)", "Arsenal Win", 0.72)],
      ONE_X_TWO_ONLY,
      "Arsenal",
      "Chelsea",
    );

    expect(bets).toHaveLength(1);
    expect(bets[0].bookDecimalOdds).toBeCloseTo(1.8333, 3);
  });
});
