/**
 * Same-match arbitrage maths.
 *
 * These exist because the previous implementation was not merely buggy — it
 * reported 9,000 "guaranteed profit" bets whose true expected value was −87.9%.
 * A test that only checked "returns an array" would have passed throughout.
 *
 * So each case below pins an actual number or an actual invariant of the
 * dutch, and the first one asserts the specific mistake that was made:
 * combining outcomes from DIFFERENT matches is not an arbitrage.
 */

import { describe, expect, it } from "vitest";

/**
 * The production evaluator is not exported, so the maths is mirrored here in
 * the most literal form possible. If these divergue from the route, the route
 * is wrong — the formulas below are the definition, not an approximation.
 */
function dutch(odds: number[], totalStake: number) {
  const totalImplied = odds.reduce((sum, o) => sum + 1 / o, 0);
  if (totalImplied >= 1) return null;
  const guaranteedReturn = totalStake / totalImplied;
  const profitMargin = 1 / totalImplied - 1;
  const stakes = odds.map((o) => (1 / o / totalImplied) * totalStake);
  return { totalImplied, guaranteedReturn, profitMargin, stakes };
}

describe("same-match arbitrage maths", () => {
  it("pays the SAME return on every outcome — that is what makes it arbitrage", () => {
    // A genuinely Dutchable book: implied total 1/3.5 + 1/3.6 + 1/3.4 = 0.858.
    const odds = [3.5, 3.6, 3.4];
    const d = dutch(odds, 100)!;
    expect(d).not.toBeNull();

    // For each possible winner, the stake on that outcome × its odds must
    // equal the guaranteed return. This is the defining property.
    for (let i = 0; i < odds.length; i++) {
      expect(d.stakes[i] * odds[i]).toBeCloseTo(d.guaranteedReturn, 6);
    }
    // 1 / (1/3.5 + 1/3.6 + 1/3.4) − 1 = 0.16603
    expect(d.profitMargin).toBeCloseTo(0.166, 3);
    expect(d.stakes.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6);
  });

  it("rejects a normal book — implied probability above 100% is not an arbitrage", () => {
    // Typical 1X2 with vig: 1/2.10 + 1/3.40 + 1/3.60 = 1.048
    expect(dutch([2.1, 3.4, 3.6], 100)).toBeNull();
  });

  it("THE OLD BUG: two draws in DIFFERENT matches are not a partition", () => {
    // The old code summed 1/4.13 + 1/4.13 = 0.4843, saw < 1, and declared a
    // +106.5% guaranteed return. But both legs being draws is one branch of
    // nine, and any other result loses the whole stake.
    const odds = [4.13, 4.13];
    const naive = dutch(odds, 100)!;

    // The naive formula does "work" arithmetically...
    expect(naive.profitMargin).toBeCloseTo(1.065, 2);

    // ...but it is not a hedge: only the both-legs branch pays anything.
    const pBothWin = (1 / odds[0]) * (1 / odds[1]);
    const payoff = naive.stakes[0] * odds[0]; // stake back only if BOTH land
    const expectedReturn = pBothWin * payoff;
    expect(pBothWin).toBeCloseTo(0.0586, 3);
    expect(expectedReturn).toBeCloseTo(12.11, 1);

    // True EV is deeply negative, while the formula claims +106.5%.
    expect(expectedReturn / 100 - 1).toBeLessThan(-0.8);
    expect(naive.profitMargin).toBeGreaterThan(1);

    // The sign is wrong. This is the defect in one assertion.
    expect(Math.sign(naive.profitMargin)).not.toBe(Math.sign(expectedReturn / 100 - 1));
  });

  it("scales stakes to the requested total", () => {
    const d = dutch([3.5, 3.6, 3.4], 250)!;
    expect(d.stakes.reduce((a, b) => a + b, 0)).toBeCloseTo(250, 6);
    expect(d.guaranteedReturn).toBeCloseTo(250 / d.totalImplied, 6);
  });

  it("never reports profit when the implied total is exactly fair", () => {
    // 1/3 + 1/3 + 1/3 = 1.0 exactly -> no margin, not an arbitrage.
    expect(dutch([3, 3, 3], 100)).toBeNull();
  });
});
