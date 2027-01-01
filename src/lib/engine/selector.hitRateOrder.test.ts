// Top-10 ordering contract — the section is labelled
// "TOP 10 HIGHEST HIT RATE MARKETS", so ranking modes A–D must return the
// genuine top 10 by model probability:
//
//   (a) a low-probability market (reported case: Match Result: Draw at 29.9%
//       in Leeds United vs Fulham, shown at #5) is EXCLUDED whenever ten or
//       more higher-probability markets exist in the pool;
//   (b) the returned list is in strict descending hit-rate order — no
//       composite/value keys, no calibration tiers, no padding;
//   (c) #1 is the single highest-hit-rate market in the pool, and top3/top5/
//       top1 are prefixes of the same ordered list.
//
// No probability floor and no diversity dedupe: eligibility gates still
// define the pool, ordering is pure probability.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Ordering-contract tests use synthetic pools without matched book quotes;
// opt out of the hard Vault-integrity feed filter (covered in
// selector.vaultIntegrity.test.ts) so ordering remains the behaviour under test.
beforeAll(() => { process.env.VAULT_FEED_MIN_GATES = "0"; });
afterAll(() => { delete process.env.VAULT_FEED_MIN_GATES; });
import { selectTopPicks } from "./selector";
import type { LambdaSet } from "./lambdas";
import type { Market } from "./types";

const HOME = "Leeds United";
const AWAY = "Fulham";

function lam(): LambdaSet {
  return {
    homeGoals: 1.6,
    awayGoals: 1.2,
    homeCorners: 5.2,
    awayCorners: 4.4,
    homeCards: 1.9,
    awayCards: 1.7,
    homeSot: 5.1,
    awaySot: 4.2,
    homeShots: 13,
    awayShots: 11,
    homeOffsides: 1.5,
    awayOffsides: 1.3,
    homeGoalKicks: 8,
    awayGoalKicks: 7,
    homeSaves: 3,
    awaySaves: 2.5,
    homeThrowIns: 18,
    awayThrowIns: 16,
    homeFouls: 11,
    awayFouls: 10,
    aerialTotal: 22,
    passesTotal: 460,
    interceptionsHome: 8,
    interceptionsAway: 8,
    dribblingHome: 8,
    dribblingAway: 8,
    redCardProb: 0.1,
    penaltyProb: 0.22,
    calibrationNotes: [],
  };
}

let seq = 0;
function market(
  name: string,
  selection: string,
  hitRate: number,
  family = "goals",
): Market {
  seq += 1;
  return {
    id: `mkt-${seq}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    name,
    family,
    selection,
    hitRate,
    ciLower: Math.max(0, hitRate - 0.05),
    ciUpper: Math.min(1, hitRate + 0.05),
    ciWidth: 0.1,
    fairOddsBest: Math.round((1 / hitRate) * 100) / 100,
    fairOddsWorst: Math.round((1 / hitRate) * 115) / 100,
    mqs: 6,
    grade: "B",
    confidence: "HIGH",
    disagreementIndex: 0.02,
    rejected: false,
    niche: false,
  };
}

/** Twelve markets strictly above the reported 29.9% draw. */
const HIGHER_RATES = [
  0.97, 0.95, 0.93, 0.91, 0.89, 0.86, 0.84, 0.82, 0.8, 0.77, 0.74, 0.7,
];
const DRAW_RATE = 0.299;
const LOWER_RATES = [0.27, 0.24, 0.2];

/** Full pool mirroring the reported finished-match case (Leeds vs Fulham). */
function fullPool(): Market[] {
  const higher = HIGHER_RATES.map((rate, i) =>
    market(`Total Goals O/U ${(0.5 + i * 0.5).toFixed(1)}`, `Over ${(0.5 + i * 0.5).toFixed(1)}`, rate),
  );
  // The reported bug: a 29.9% draw ranked #5 while dozens of markets had
  // higher model probability.
  const draw = market("Match Result: Draw", "Draw", DRAW_RATE, "match_result");
  const lower = LOWER_RATES.map((rate, i) =>
    market(`Total Corners O/U ${(6.5 + i).toFixed(1)}`, `Under ${(6.5 + i).toFixed(1)}`, rate, "corners"),
  );
  return [...higher, draw, ...lower];
}

const MODES = ["A", "B", "C", "D"] as const;

describe.each(MODES)("Top-10 hit-rate ordering contract (mode %s)", (mode) => {
  function run() {
    return selectTopPicks(fullPool(), lam(), HOME, AWAY, undefined, {
      rankingMode: mode,
      confidence: { policy: "flag" },
    });
  }

  it("(a) excludes the 29.9% draw whenever ≥10 higher-probability markets exist", () => {
    const res = run();
    expect(res.top10).toHaveLength(10);
    expect(res.top10.some((m) => m.name === "Match Result: Draw")).toBe(false);
    // Every one of the ten highest rates occupies a slot instead.
    const served = res.top10.map((m) => m.hitRate);
    for (const rate of HIGHER_RATES.slice(0, 10)) {
      expect(served).toContain(rate);
    }
  });

  it("(b) returns the list in strict descending hit-rate order", () => {
    const res = run();
    const rates = res.top10.map((m) => m.hitRate);
    for (let i = 1; i < rates.length; i++) {
      expect(rates[i]).toBeLessThan(rates[i - 1]);
    }
    // Tiers are prefixes of the same ordered list.
    expect(res.top1.map((m) => m.id)).toEqual(res.top10.slice(0, 1).map((m) => m.id));
    expect(res.top3.map((m) => m.id)).toEqual(res.top10.slice(0, 3).map((m) => m.id));
    expect(res.top5.map((m) => m.id)).toEqual(res.top10.slice(0, 5).map((m) => m.id));
  });

  it("(c) picks the pool's highest-probability market as #1", () => {
    const res = run();
    const poolMax = Math.max(...fullPool().map((m) => m.hitRate));
    expect(res.top10[0].hitRate).toBe(poolMax);
    expect(res.top1[0]?.id).toBe(res.top10[0].id);
    // …and nothing outside the pool's ten highest made the cut.
    const tenHighest = [...fullPool()]
      .map((m) => m.hitRate)
      .sort((a, b) => b - a)
      .slice(0, 10);
    expect([...res.top10.map((m) => m.hitRate)].sort((a, b) => b - a)).toEqual(tenHighest);
  });
});
