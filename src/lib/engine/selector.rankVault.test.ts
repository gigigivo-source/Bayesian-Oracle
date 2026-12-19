import { describe, expect, it } from "vitest";
import {
  resolveRankingMode,
  scoreMarket,
  scoreMarketClassic,
  selectTopPicks,
  type SelectionResult,
} from "./selector";
import type { Market } from "./types";
import type { LambdaSet } from "./lambdas";

const HOME = "Home United";
const AWAY = "Away City";
const TEST_OPTIONS = { confidence: { policy: "flag" as const } };
const BASE_MODES = ["A", "B", "C", "D"] as const;
type BaseMode = (typeof BASE_MODES)[number];
type BaseResults = Record<BaseMode, SelectionResult>;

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

function marketsForConsensus(): Market[] {
  return [
    market({ id: "home-win", hitRate: 0.82 }),
    market({
      id: "draw",
      name: "Match Result: Draw",
      selection: "Draw",
      hitRate: 0.29,
    }),
    market({
      id: "away-win",
      name: `Match Result: ${AWAY} Win`,
      selection: `${AWAY} Win`,
      hitRate: 0.16,
    }),
    market({
      id: "over-1.5",
      name: "Total Goals O/U 1.5",
      family: "Total Goals",
      selection: "Over 1.5",
      hitRate: 0.77,
    }),
    market({
      id: "under-3.5",
      name: "Total Goals O/U 3.5",
      family: "Total Goals",
      selection: "Under 3.5",
      hitRate: 0.83,
    }),
    market({
      id: "btts-yes",
      name: "Both Teams To Score",
      family: "Both Teams To Score",
      selection: "Yes",
      hitRate: 0.58,
    }),
  ];
}

function cloneMarkets(markets: Market[]): Market[] {
  return markets.map((source) => ({
    ...source,
    factors: source.factors ? { ...source.factors } : undefined,
  }));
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

function rankBaseModes(markets: Market[], lambda = lambdas()): BaseResults {
  const rank = (rankingMode: BaseMode) => selectTopPicks(
    cloneMarkets(markets),
    lambda,
    HOME,
    AWAY,
    undefined,
    { ...TEST_OPTIONS, rankingMode },
  );

  return { A: rank("A"), B: rank("B"), C: rank("C"), D: rank("D") };
}

function frequencyCounts(results: BaseResults): Map<string, number> {
  const counts = new Map<string, number>();
  for (const mode of BASE_MODES) {
    const seenInMode = new Set<string>();
    for (const pick of results[mode].top3) {
      if (seenInMode.has(pick.id)) continue;
      seenInMode.add(pick.id);
      counts.set(pick.id, (counts.get(pick.id) ?? 0) + 1);
    }
  }
  return counts;
}

function compositeTieBreakScore(
  id: string,
  source: Market,
  lambda: LambdaSet,
  ranks: BaseResults,
): number {
  const scoreA = scoreMarketClassic(cloneMarkets([source])[0], lambda, HOME, AWAY, undefined, TEST_OPTIONS).composite;
  const scoreB = scoreMarket(cloneMarkets([source])[0], lambda, HOME, AWAY, undefined, TEST_OPTIONS).composite;
  const scoreC = (scoreA + scoreB) / 2;
  const rankIn = (result: SelectionResult) => {
    const index = result.top10.findIndex((pick) => pick.id === id);
    return index < 0 ? 11 : index + 1;
  };
  const averageRankD = (rankIn(ranks.A) + rankIn(ranks.B) + rankIn(ranks.C)) / 3;
  // Rank D's own score is an average rank (lower is better); normalize and
  // invert it so it can participate in the same higher-is-better mean.
  const scoreD = (11 - averageRankD) / 10;
  return (scoreA + scoreB + scoreC + scoreD) / 4;
}

function expectedConsensusOrder(markets: Market[], lambda: LambdaSet, ranks: BaseResults): string[] {
  const sourceById = new Map(markets.map((source) => [source.id, source]));
  return [...frequencyCounts(ranks).entries()]
    .map(([id, frequency]) => ({
      id,
      frequency,
      score: compositeTieBreakScore(id, sourceById.get(id)!, lambda, ranks),
    }))
    .sort((a, b) => b.frequency - a.frequency || b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map(({ id }) => id);
}

describe("Rank E / A–D Top-3 consensus", () => {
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

  it("returns a pick when the base modes fire, regardless of the removed Vault gates", () => {
    const source = market();
    const result = selectTopPicks(
      [source],
      lambdas(2.5, 0.8), // Old strict λ thresholds would reject equality.
      HOME,
      AWAY,
      undefined,
      { rankingMode: "E", confidence: { policy: "flag" } }, // No quote or movement supplied.
    );

    expect(result.top1.map((pick) => pick.id)).toEqual([source.id]);
    expect(result.top3.map((pick) => pick.id)).toEqual([source.id]);
    expect(result.top5).toHaveLength(1);
    expect(result.top10).toHaveLength(1);
    expect(result.skipped).toBeUndefined();
    // Upstream passes work on clones and do not decorate the caller's markets.
    expect(source.factors).toBeUndefined();
    expect(source.compositeScore).toBeUndefined();
  });

  it("ranks candidates by Top-3 frequency before applying the composite tie-break", () => {
    const markets = marketsForConsensus();
    const lambda = lambdas();
    const ranks = rankBaseModes(markets, lambda);
    const counts = frequencyCounts(ranks);
    const expected = expectedConsensusOrder(markets, lambda, ranks);
    const result = selectTopPicks(
      cloneMarkets(markets),
      lambda,
      HOME,
      AWAY,
      undefined,
      { ...TEST_OPTIONS, rankingMode: "E" },
    );

    expect(counts.size).toBeGreaterThan(0);
    expect(result.top1.map((pick) => pick.id)).toEqual(expected.slice(0, 1));
    expect(result.top3.map((pick) => pick.id)).toEqual(expected);
    expect(result.top10).toHaveLength(Math.min(3, counts.size));
    const maxFrequency = Math.max(...counts.values());
    expect(counts.get(result.top1[0].id)).toBe(maxFrequency);
    expect(result.top10.length).toBeLessThanOrEqual(3);
  });

  it("uses the combined average A–D score to break equal-frequency ties", () => {
    const markets = [
      market({ id: "home-win", hitRate: 0.86 }),
      market({
        id: "draw",
        name: "Match Result: Draw",
        selection: "Draw",
        hitRate: 0.72,
      }),
      market({
        id: "away-win",
        name: `Match Result: ${AWAY} Win`,
        selection: `${AWAY} Win`,
        hitRate: 0.62,
      }),
    ];
    const lambda = lambdas();
    const ranks = rankBaseModes(markets, lambda);
    const counts = frequencyCounts(ranks);
    const expected = expectedConsensusOrder(markets, lambda, ranks);
    const result = selectTopPicks(
      cloneMarkets(markets),
      lambda,
      HOME,
      AWAY,
      undefined,
      { ...TEST_OPTIONS, rankingMode: "E" },
    );

    expect([...counts.values()]).toEqual([4, 4, 4]);
    expect(result.top3.map((pick) => pick.id)).toEqual(expected);
    expect(result.top3.map((pick) => pick.compositeScore)).toEqual(
      expected.map((id) => {
        const source = markets.find((candidate) => candidate.id === id)!;
        const score = compositeTieBreakScore(id, source, lambda, ranks);
        return Math.round(score * 1000) / 1000;
      }),
    );
  });
});
