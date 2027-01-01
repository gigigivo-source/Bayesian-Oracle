import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Mode-separation tests: opt out of the hard Vault-integrity feed filter
// (covered in selector.vaultIntegrity.test.ts).
beforeAll(() => { process.env.VAULT_FEED_MIN_GATES = "0"; });
afterAll(() => { delete process.env.VAULT_FEED_MIN_GATES; });
import {
  RANKING_WEIGHTS,
  RANKING_WEIGHTS_CLASSIC,
  scoreMarket,
  scoreMarketClassic,
  selectTopPicks,
} from "./selector";
import type { LambdaSet } from "./lambdas";
import type { Market } from "./types";

const HOME = "Home United";
const AWAY = "Away City";

function market(id: string): Market {
  return {
    id,
    name: "Total Goals O/U 2.5",
    family: "goals",
    selection: "Over 2.5",
    hitRate: 0.72,
    ciLower: 0.62,
    ciUpper: 0.82,
    ciWidth: 0.2,
    fairOddsBest: 1.22,
    fairOddsWorst: 1.61,
    mqs: 6,
    grade: "B",
    confidence: "HIGH",
    disagreementIndex: 0.02,
    rejected: false,
    niche: false,
  };
}

function lambdas(): LambdaSet {
  return {
    homeGoals: 2.1,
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

const confidenceMap = {
  "market-a": 0,
  "market-b": 1,
};

function run(mode: "A" | "B" | "C" | "D") {
  return selectTopPicks(
    [market("market-a"), market("market-b")],
    lambdas(),
    HOME,
    AWAY,
    confidenceMap,
    { rankingMode: mode, confidence: { policy: "flag" } },
  );
}

describe("A–D ranking mode separation", () => {
  it("uses different A and B scorecards and does not collapse to one selector", () => {
    // A's classic score includes the caller's market-confidence signal; B's
    // balanced scorecard does not consume confidenceMap.
    const scoreA = scoreMarketClassic(market("market-b"), lambdas(), HOME, AWAY, confidenceMap);
    const scoreB = scoreMarket(market("market-b"), lambdas(), HOME, AWAY, confidenceMap);
    expect(Object.keys(RANKING_WEIGHTS_CLASSIC)).toHaveLength(11);
    expect(Object.keys(RANKING_WEIGHTS)).toHaveLength(12);
    expect(scoreA.composite).not.toBeCloseTo(scoreB.composite, 6);

    const a = run("A");
    const b = run("B");
    // Top-1 is hit-rate driven for every mode (both markets tie at 0.72, so
    // the deterministic id tiebreak picks market-a) — the modes stay distinct
    // in their SCORECARDS, which is what this separation test guards.
    expect(a.top1[0]?.id).toBe("market-a");
    expect(b.top1[0]?.id).toBe("market-a");
    expect(a.top10.map((m) => m.id)).toEqual(["market-a", "market-b"]);
    expect(b.top10.map((m) => m.id)).toEqual(["market-a", "market-b"]);
    expect(a.top1[0]?.factors).toHaveProperty("Market confidence");
    expect(a.top1[0]?.factors).not.toHaveProperty("Stats");
    expect(b.top1[0]?.factors).toHaveProperty("Stats");
    expect(b.top1[0]?.factors).not.toHaveProperty("Market confidence");
  });

  it("runs C as the A/B score blend and D as the A/B/C rank consensus", () => {
    const c = run("C");
    const d = run("D");
    // Hit-rate order (tie → id) puts market-a first in every mode; the hybrid
    // composite and consensus positions are still attached per pick.
    const scoreA = scoreMarketClassic(market("market-a"), lambdas(), HOME, AWAY, confidenceMap);
    const scoreB = scoreMarket(market("market-a"), lambdas(), HOME, AWAY, confidenceMap);

    expect(c.top1[0]?.id).toBe("market-a");
    expect(c.top1[0]?.compositeScore).toBeCloseTo(
      Math.round(((scoreA.composite + scoreB.composite) / 2) * 100) / 100,
      2,
    );
    expect(c.rankingNotes?.[0]).toContain("hybrid composite");

    expect(d.top1[0]?.id).toBe("market-a");
    expect(d.top1[0]?.factors).toMatchObject({
      "Rank A Position": 1,
      "Rank B Position": 1,
      "Rank C Position": 1,
      "Consensus Avg Rank": 1,
    });
    expect(d.rankingNotes?.[0]).toContain("consensus avgRank");
  });
});
