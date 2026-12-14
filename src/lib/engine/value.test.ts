import { describe, expect, it } from "vitest";
import type { Market } from "./types";
import { findValueBets, type BookmakerOdds } from "./value";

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
