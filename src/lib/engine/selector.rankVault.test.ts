import { describe, expect, it } from "vitest";
import { resolveRankingMode, selectTopPicks } from "./selector";
import type { Market } from "./types";
import type { LambdaSet } from "./lambdas";

const HOME = "Home United";
const AWAY = "Away City";

function market(overrides: Partial<Market> = {}): Market {
  return {
    id: "home-win",
    name: `Match Result: ${HOME} Win`,
    family: "Match Result",
    selection: `${HOME} Win`,
    hitRate: 0.85,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "B",
    confidence: "HIGH",
    disagreementIndex: null,
    rejected: false,
    niche: false,
    ...overrides,
  };
}

function lambdas(homeGoals = 2.6, awayGoals = 0.7): LambdaSet {
  return {
    homeGoals,
    awayGoals,
    homeCorners: 5,
    awayCorners: 3,
    homeCards: 2,
    awayCards: 2,
    homeSot: 6,
    awaySot: 2,
    homeShots: 14,
    awayShots: 8,
    homeOffsides: 2,
    awayOffsides: 1,
    homeGoalKicks: 7,
    awayGoalKicks: 9,
    homeSaves: 2,
    awaySaves: 5,
    homeThrowIns: 18,
    awayThrowIns: 16,
    homeFouls: 11,
    awayFouls: 13,
    aerialTotal: 20,
    passesTotal: 400,
    interceptionsHome: 8,
    interceptionsAway: 9,
    dribblingHome: 8,
    dribblingAway: 5,
    redCardProb: 0.05,
    penaltyProb: 0.1,
    calibrationNotes: [],
  };
}

const favorableContext = {
  odds: { homeML: 400 }, // +400 American odds => 20% raw implied probability
  marketVolatility: {
    dataAvailable: true,
    stable: false,
    direction: "shortening" as const,
    maxMovePctLast6h: 8,
  },
};

describe("Rank E / Nuclear Protocol", () => {
  it("resolves explicit and environment-selected E mode", () => {
    expect(resolveRankingMode({ rankingMode: "E" })).toBe("E");

    const previous = process.env.RANKING_MODE;
    process.env.RANKING_MODE = "e";
    try {
      expect(resolveRankingMode()).toBe("E");
    } finally {
      if (previous === undefined) delete process.env.RANKING_MODE;
      else process.env.RANKING_MODE = previous;
    }
  });

  it("returns the unanimously selected market when all four gates pass", () => {
    const source = market();
    const result = selectTopPicks(
      [source],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", context: favorableContext, confidence: { policy: "flag" } },
    );

    expect(result.top1.map((pick) => pick.id)).toEqual([source.id]);
    expect(result.top3).toHaveLength(1);
    expect(result.top5).toHaveLength(1);
    expect(result.top10).toHaveLength(1);
    expect(result.top10.length).toBeLessThanOrEqual(3);
    expect(result.top10[0].factors).toEqual({
      "Unanimous Rank A-D Top 1": 1,
      "Extreme λ divergence": 1,
      "Model edge ≥20 percentage points": 1,
      "Odds not drifting against selection": 1,
    });
    // The upstream scoring passes work on clones and do not decorate the input.
    expect(source.factors).toBeUndefined();
    expect(source.compositeScore).toBeUndefined();
  });

  it("fails the 20-percentage-point edge gate (85% model vs 80% implied)", () => {
    const result = selectTopPicks(
      [market({ marketOdds: 1.25 })], // decimal odds => 80% implied
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: { marketVolatility: { dataAvailable: true, direction: "stable", stable: true, maxMovePctLast6h: 0 } },
        confidence: { policy: "flag" },
      },
    );

    expect(result.top10).toEqual([]);
    expect(result.skipped).toContain("model hit rate must be at least 20 percentage points above implied probability");
  });

  it("accepts an edge exactly 20 percentage points above implied probability", () => {
    const result = selectTopPicks(
      [market({ hitRate: 0.9, marketOdds: 10 / 7 })], // 70% implied; model is exactly 20 percentage points higher
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: { marketVolatility: { dataAvailable: true, direction: "stable", stable: true, maxMovePctLast6h: 0 } },
        confidence: { policy: "flag" },
      },
    );

    expect(result.top1.map((pick) => pick.id)).toEqual(["home-win"]);
  });

  it("rejects an edge just below 20 percentage points", () => {
    const result = selectTopPicks(
      [market({ hitRate: 0.899, marketOdds: 10 / 7 })], // 70% implied; 19.9 percentage points higher
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: { marketVolatility: { dataAvailable: true, direction: "stable", stable: true, maxMovePctLast6h: 0 } },
        confidence: { policy: "flag" },
      },
    );

    expect(result.top10).toEqual([]);
    expect(result.skipped).toContain("model hit rate must be at least 20 percentage points above implied probability");
  });

  it("fails closed without a directly matched current quote", () => {
    const noQuote = selectTopPicks(
      [market()],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: { marketVolatility: { dataAvailable: true, direction: "stable", stable: true, maxMovePctLast6h: 0 } },
        confidence: { policy: "flag" },
      },
    );
    const otherOutcomeQuote = selectTopPicks(
      [market()],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: {
          odds: { awayML: 400 }, // available, but not the Home Win quote
          marketVolatility: { dataAvailable: true, direction: "stable", stable: true, maxMovePctLast6h: 0 },
        },
        confidence: { policy: "flag" },
      },
    );

    expect(noQuote.top10).toEqual([]);
    expect(otherOutcomeQuote.top10).toEqual([]);
    expect(noQuote.skipped).toContain("no directly matched current bookmaker odds");
    expect(otherOutcomeQuote.skipped).toContain("no directly matched current bookmaker odds");
  });

  it("fails closed for missing or adverse six-hour movement", () => {
    const missingMovement = selectTopPicks(
      [market({ marketOdds: 5 })],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", confidence: { policy: "flag" } },
    );
    const directionOnlyMovement = selectTopPicks(
      [market()],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: {
          odds: { homeML: 400 },
          marketVolatility: { dataAvailable: true, stable: true, direction: "stable" },
        },
        confidence: { policy: "flag" },
      },
    );
    const unrelatedMarketMovement = selectTopPicks(
      [market()],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: {
          odds: { homeML: 400 },
          marketVolatility: {
            dataAvailable: true,
            direction: "shortening",
            maxMovePctLast6h: 0,
            marketMovePctLast6h: { "different-market": 0 },
          },
        },
        confidence: { policy: "flag" },
      },
    );
    const adverseMovement = selectTopPicks(
      [market()],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      {
        rankingMode: "E",
        context: {
          odds: { homeML: 400 },
          marketVolatility: {
            dataAvailable: true,
            stable: false,
            direction: "drifting",
            maxMovePctLast6h: 8,
          },
        },
        confidence: { policy: "flag" },
      },
    );

    expect(missingMovement.top10).toEqual([]);
    expect(directionOnlyMovement.top10).toEqual([]);
    expect(unrelatedMarketMovement.top10).toEqual([]);
    expect(adverseMovement.top10).toEqual([]);
    expect(directionOnlyMovement.skipped).toContain("six-hour odds movement is missing or indicates drift");
    expect(unrelatedMarketMovement.skipped).toContain("six-hour odds movement is missing or indicates drift");
    expect(adverseMovement.skipped).toContain("six-hour odds movement is missing or indicates drift");
  });

  it.each([
    [2.5, 0.7],
    [2.6, 0.8],
  ])("requires strict λ thresholds (home=%s, away=%s)", (homeGoals, awayGoals) => {
    const result = selectTopPicks(
      [market()],
      lambdas(homeGoals, awayGoals),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", context: favorableContext, confidence: { policy: "flag" } },
    );

    expect(result.top10).toEqual([]);
    expect(result.skipped).toContain("goal λ divergence failed");
  });
});
