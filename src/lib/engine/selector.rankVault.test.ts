import { describe, expect, it } from "vitest";
import { resolveRankingMode, resolveUnanimousTop1, selectTopPicks } from "./selector";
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

describe("resolveUnanimousTop1", () => {
  it("returns UNKNOWN for empty, partial, or missing A–D leaders", () => {
    expect(resolveUnanimousTop1([]).gate).toBe("UNKNOWN");
    expect(resolveUnanimousTop1(["home"]).gate).toBe("UNKNOWN");
    expect(resolveUnanimousTop1(["home", undefined, "home", "home"]).gate).toBe("UNKNOWN");
  });

  it("returns UNKNOWN for serialized missing-leader placeholders", () => {
    expect(resolveUnanimousTop1([
      "__undefined__", "__undefined__", "__undefined__", "__undefined__",
    ])).toEqual({ gate: "UNKNOWN" });
    expect(resolveUnanimousTop1(["home", "__undefined__", "home", "home"]).gate).toBe("UNKNOWN");
    expect(resolveUnanimousTop1(["undefined", "undefined", "undefined", "undefined"]).gate).toBe("UNKNOWN");
    expect(resolveUnanimousTop1(["null", "null", "null", "null"]).gate).toBe("UNKNOWN");
    expect(resolveUnanimousTop1([" ", " ", " ", " "]).gate).toBe("UNKNOWN");
  });

  it("returns true only for four identical leaders and false for disagreement", () => {
    expect(resolveUnanimousTop1(["home", "home", "home", "home"])).toEqual({
      gate: true,
      unanimousId: "home",
    });
    expect(resolveUnanimousTop1(["home", "away", "home", "home"]).gate).toBe(false);
  });
});

describe("Rank E / Vault shortlist", () => {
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
    expect(result.top10[0].rankEStatus).toMatchObject({
      qualified: true,
      passedGates: 4,
      totalGates: 4,
      unanimousTop1: true,
    });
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

  it("keeps standard A–D outputs and evaluates Rank E when Vault evidence is unavailable", () => {
    for (const rankingMode of ["A", "B", "C", "D"] as const) {
      const served = selectTopPicks(
        [market()],
        lambdas(2, 2),
        HOME,
        AWAY,
        undefined,
        { rankingMode, confidence: { policy: "flag" } },
      );
      expect(served.top1.map((pick) => pick.id), `mode ${rankingMode}`).toEqual(["home-win"]);
      expect(served.top10.map((pick) => pick.id), `mode ${rankingMode}`).toEqual(["home-win"]);
    }

    const result = selectTopPicks(
      [market()],
      lambdas(2, 2),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", confidence: { policy: "flag" } },
    );

    expect(result.top10).toHaveLength(1);
    expect(result.top10[0].rankEStatus).toMatchObject({
      qualified: false,
      passedGates: 1,
      totalGates: 4,
      unanimousTop1: true,
      lambdaDivergence: false,
      valueEdge: false,
      favorableMovement: false,
    });
    expect(result.top10[0].rankEStatus?.failedGates).toContain("goal λ divergence not met (requires max > 2.5 and min < 0.8)");
    expect(result.top10[0].rankEStatus?.failedGates).toContain("no directly matched current bookmaker quote");
    expect(result.top10[0].rankEStatus?.failedGates).toContain("six-hour movement is missing or drifting against the selection");
    expect(result.top10[0].factors?.["Unanimous Rank A-D Top 1"]).toBe(1);
  });

  it("does not treat placeholder leaders as unanimous Vault evidence", () => {
    const result = selectTopPicks(
      [market({ id: "__undefined__" })],
      lambdas(),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", context: favorableContext, confidence: { policy: "flag" } },
    );

    expect(result.top10[0]?.rankEStatus).toMatchObject({
      qualified: false,
      unanimousTop1: "UNKNOWN",
    });
    expect(result.top10[0]?.rankEStatus?.failedGates).toContain(
      "Rank A–D Top-1 evidence unavailable; unanimity not evaluated (UNKNOWN)",
    );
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

    expect(result.top10).toHaveLength(1);
    expect(result.top10[0].rankEStatus).toMatchObject({ qualified: false, valueEdge: false });
    expect(result.top10[0].rankEStatus?.failedGates).toContain("direct model edge is below 20 percentage points");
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
    expect(result.top1[0].rankEStatus).toMatchObject({ qualified: true, valueEdge: true });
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

    expect(result.top10).toHaveLength(1);
    expect(result.top10[0].rankEStatus).toMatchObject({ qualified: false, valueEdge: false });
    expect(result.top10[0].rankEStatus?.failedGates).toContain("direct model edge is below 20 percentage points");
  });

  it("shows provisional candidates when a directly matched current quote is missing", () => {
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

    expect(noQuote.top10).toHaveLength(1);
    expect(otherOutcomeQuote.top10).toHaveLength(1);
    expect(noQuote.top10[0].rankEStatus?.failedGates).toContain("no directly matched current bookmaker quote");
    expect(otherOutcomeQuote.top10[0].rankEStatus?.failedGates).toContain("no directly matched current bookmaker quote");
  });

  it("shows provisional candidates and reports missing or adverse six-hour movement", () => {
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

    for (const result of [missingMovement, directionOnlyMovement, unrelatedMarketMovement, adverseMovement]) {
      expect(result.top10).toHaveLength(1);
      expect(result.top10[0].rankEStatus?.favorableMovement).toBe(false);
      expect(result.top10[0].rankEStatus?.failedGates).toContain("six-hour movement is missing or drifting against the selection");
    }
  });

  it("returns a three-pick provisional shortlist from a larger eligible pool", () => {
    const pool = [
      market({ id: "goals-over", name: "Total Goals O/U 2.5", family: "goals", selection: "Over 2.5", hitRate: 0.76 }),
      market({ id: "corners-over", name: "Total Corners O/U 9.5", family: "corners", selection: "Over 9.5", hitRate: 0.74 }),
      market({ id: "cards-over", name: "Total Cards O/U 3.5", family: "cards", selection: "Over 3.5", hitRate: 0.72 }),
      market({ id: "shots-over", name: "Total Shots O/U 23.5", family: "shots", selection: "Over 23.5", hitRate: 0.70 }),
      market({ id: "offsides-over", name: "Total Offsides O/U 3.5", family: "offsides", selection: "Over 3.5", hitRate: 0.68 }),
    ];
    const result = selectTopPicks(
      pool,
      lambdas(),
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", confidence: { policy: "flag" } },
    );

    expect(result.top1).toHaveLength(1);
    expect(result.top3).toHaveLength(3);
    expect(result.top5).toHaveLength(3);
    expect(result.top10).toHaveLength(3);
    expect(result.top10.every((pick) => pick.rankEStatus !== undefined)).toBe(true);
    expect(result.top10.some((pick) => pick.rankEStatus?.qualified === false)).toBe(true);
    expect(result.rankingNotes?.every((note) => note.includes("Vault candidate"))).toBe(true);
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

    expect(result.top10).toHaveLength(1);
    expect(result.top10[0].rankEStatus?.lambdaDivergence).toBe(false);
    expect(
      result.top10[0].rankEStatus?.failedGates.some((reason) =>
        reason.includes("goal λ divergence not met"),
      ),
    ).toBe(true);
  });
});
