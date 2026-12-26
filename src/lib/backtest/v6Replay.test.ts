import { describe, expect, it } from "vitest";
import { impliedProbabilities, type Actual, type Prediction } from "../v4-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import { runV6Replay, type V6ReplayRow } from "./v6Replay";

const ODDS = { home: 1.5, draw: 4, away: 6 };

function prediction(score: string): Prediction {
  return { Match: "fixture", Category: "legacy", Prediction: score, Target_Pts: 10 };
}

function market(fixtureId: string): ArchivedDecisionMarket {
  const probabilities = impliedProbabilities(ODDS);
  if (!probabilities) throw new Error("test odds must be valid");
  return {
    fixtureId,
    bookmaker: "Bet365",
    odds: { ...ODDS },
    probabilities,
    overround: 1 / ODDS.home + 1 / ODDS.draw + 1 / ODDS.away,
    observedAt: "2020-01-02T14:30:00.000Z",
    timestampBasis: "inferred-decision-cutoff",
    source: "test feed",
  };
}

function row(
  id: string,
  actual: Actual,
  legacy: string,
  xg: [number | null, number | null] = [0, 0],
  withMarket = true,
): V6ReplayRow {
  return {
    id,
    home: "Arsenal",
    away: "Chelsea",
    kickoffAt: "2020-01-02T15:00:00.000Z",
    actual,
    homeXg: xg[0],
    awayXg: xg[1],
    legacyPrediction: prediction(legacy),
    v6Market: withMarket ? market(id) : null,
  };
}

describe("V6 three-arm replay", () => {
  it("scores all arms on the same eligible rows and builds a mistake autopsy", () => {
    const report = runV6Replay([
      row("exact", [0, 0], "1-0"),
      row("outcome-only", [1, 1], "1-1"),
      row("wrong-outcome", [0, 1], "0-1"),
      row("missing-market", [1, 0], "1-0", [0, 0], false),
      row("missing-xg", [1, 0], "1-0", [null, null]),
    ]);

    expect(report.fixtures).toBe(5);
    expect(report.eligibleFixtures).toBe(3);
    expect(report.skippedByReason).toEqual({
      bookmaker_1x2_unavailable: 1,
      pre_match_xg_unavailable: 1,
    });
    expect(report.legacy).toMatchObject({
      totalPoints: 40,
      exactHits: 2,
      outcomeOnlyHits: 0,
      misses: 1,
      correctOutcomes: 2,
    });
    expect(report.v5).toMatchObject({
      totalPoints: 30,
      exactHits: 1,
      outcomeOnlyHits: 1,
      misses: 1,
      correctOutcomes: 2,
    });
    expect(report.v6).toMatchObject({
      totalPoints: 30,
      exactHits: 1,
      outcomeOnlyHits: 1,
      misses: 1,
      correctOutcomes: 2,
    });
    expect(report.v6.outcomeHitRate).toBeCloseTo(200 / 3, 12);
    expect(report.comparisons.v5V6.meanDifference).toBe(0);
    expect(report.outcomeComparisons.v5V6.mcNemarPValue).toBe(1);
    expect(report.autopsy).toMatchObject({
      wrongOutcome: 1,
      wrongExactScore: 1,
      exactHits: 1,
      marketXgDisagreement: { fixtures: 3, correctOutcomes: 2, wrongOutcomes: 1 },
    });
    expect(report.autopsy.outcomeMatrix.D).toEqual({ H: 0, D: 2, A: 1 });
    expect(report.autopsy.byActualOutcome.D).toEqual({
      fixtures: 2, legacyCorrect: 1, v5Correct: 2, v6Correct: 2,
    });
    expect(report.autopsy.examples).toHaveLength(2);
    expect(report.scored.every((item) => item.v6.outcome === "D" && item.v6Prediction.Prediction === "0-0")).toBe(true);
  });

  it("does not score a row when the market belongs to another fixture", () => {
    const input = row("right", [0, 0], "1-0");
    input.v6Market = market("another-fixture");
    const report = runV6Replay([input]);
    expect(report.eligibleFixtures).toBe(0);
    expect(report.skippedByReason).toEqual({ bookmaker_1x2_unavailable: 1 });
    expect(report.legacy.fixtures).toBe(0);
  });
});
