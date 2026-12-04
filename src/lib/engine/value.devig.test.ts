// Guards the two properties that make value detection honest:
//
//  1. the +EV GATE uses the raw implied probability (1/decimal), because
//     EV = p*decimal - 1 > 0  <=>  p > 1/decimal. Gating on the de-vigged
//     probability would surface bets with negative expected value.
//  2. the de-vigged ("fair") probability is computed correctly when a
//     complement exists, and reported separately for display.

import { describe, expect, it } from "vitest";
import { findValueBets, mlToDecimal, mlToImpliedProb, devig } from "./value";
import type { Market } from "./types";

/** Minimal Market — only the fields findValueBets reads. */
function market(over: Partial<Market> & { name: string; selection: string }): Market {
  return {
    rejected: false,
    hitRate: 0.7,
    ...over,
  } as unknown as Market;
}

describe("moneyline helpers", () => {
  it("converts -150 / +130 consistently", () => {
    expect(mlToDecimal(-150)).toBeCloseTo(1.666667, 6);
    expect(mlToDecimal(130)).toBeCloseTo(2.3, 6);
    expect(mlToImpliedProb(-150)).toBeCloseTo(0.6, 6);
    expect(mlToImpliedProb(130)).toBeCloseTo(0.434783, 6);
  });

  it("de-vigs a two-way market to sum 1", () => {
    const [a, b] = devig(mlToImpliedProb(-150), mlToImpliedProb(130));
    expect(a + b).toBeCloseTo(1, 10);
    expect(a).toBeCloseTo(0.579832, 6);
  });
});

describe("+EV gate", () => {
  const odds = { provider: "Test", homeML: -150, awayML: 130 };

  it("rejects a model at the de-vigged fair price — that bet LOSES money", () => {
    // p = 0.5798 (== de-vigged). EV = 0.5798*1.6667 - 1 = -0.0336.
    const m = market({ name: "Match Result", selection: "Home", hitRate: 0.579832 });
    const bets = findValueBets([m], odds, "Home", "Away");
    expect(bets).toHaveLength(0);
  });

  it.each([0.585, 0.59, 0.595, 0.6])(
    "rejects p=%s, which passes a de-vig gate but has negative EV",
    (p) => {
      const m = market({ name: "Match Result", selection: "Home", hitRate: p });
      const bets = findValueBets([m], odds, "Home", "Away");
      expect(bets).toHaveLength(0);
      // Prove the EV really is negative at this price.
      expect(p * mlToDecimal(-150) - 1).toBeLessThan(0);
    },
  );

  it("accepts a model above the raw implied probability, where EV is positive", () => {
    const p = 0.62;
    const m = market({ name: "Match Result", selection: "Home", hitRate: p });
    const bets = findValueBets([m], odds, "Home", "Away");
    expect(bets).toHaveLength(1);
    expect(p * mlToDecimal(-150) - 1).toBeGreaterThan(0);
    expect(bets[0].valueEdge).toBeCloseTo(p - 0.6, 6);
  });
});

describe("de-vigged fair probability is reported", () => {
  it("exposes bookFairProbability for a 1X2 market", () => {
    const odds = { provider: "Test", homeML: -150, drawML: 280, awayML: 130 };
    const m = market({ name: "Match Result", selection: "Home", hitRate: 0.62 });
    const bets = findValueBets([m], odds, "Home", "Away");

    expect(bets).toHaveLength(1);
    expect(bets[0].bookFairProbability).toBeDefined();
    // Fair is below the raw implied (margin removed).
    expect(bets[0].bookFairProbability!).toBeLessThan(bets[0].bookImpliedProbability);
    expect(bets[0].bookFairProbability!).toBeGreaterThan(0);
  });

  it("exposes bookFairProbability for an Over/Under total", () => {
    const odds = { provider: "Test", overUnder: 2.5, overOdds: -150, underOdds: 130 };
    const m = market({ name: "Total Goals O/U 2.5", selection: "Over 2.5", hitRate: 0.62 });
    const bets = findValueBets([m], odds, "Home", "Away");

    expect(bets).toHaveLength(1);
    expect(bets[0].bookFairProbability).toBeCloseTo(0.579832, 5);
  });

  it("omits bookFairProbability when no complement exists in the feed", () => {
    // No draw price → the triple cannot be de-vigged.
    const odds = { provider: "Test", homeML: -150 };
    const m = market({ name: "Match Result", selection: "Home", hitRate: 0.62 });
    const bets = findValueBets([m], odds, "Home", "Away");

    expect(bets).toHaveLength(1);
    expect(bets[0].bookFairProbability).toBeUndefined();
  });
});
