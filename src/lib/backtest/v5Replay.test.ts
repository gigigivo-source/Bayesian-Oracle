import { describe, expect, it } from "vitest";
import type { Prediction } from "../v4-predictor";
import {
  exactMcNemarPValue,
  pairedComparison,
  runV5Replay,
  type V5ReplayRow,
} from "./v5Replay";

function prediction(score: string): Prediction {
  return { Match: "fixture", Category: "legacy", Prediction: score, Target_Pts: 10 };
}

function row(
  id: string,
  homeXg: number | null,
  awayXg: number | null,
  actual: [number, number],
  legacy: string,
): V5ReplayRow {
  return {
    id,
    home: "Home",
    away: "Away",
    kickoffAt: "2020-01-01T15:00:00.000Z",
    actual,
    homeXg,
    awayXg,
    legacyPrediction: prediction(legacy),
  };
}

describe("V5 replay metrics", () => {
  it("reports exact, outcome-only, misses, skips, and inclusive Outcome Hit Rate", () => {
    const report = runV5Replay([
      // V5 1-0 exact; legacy 0-1 misses.
      row("exact", 1.5, 0.5, [1, 0], "0-1"),
      // V5 1-1 is outcome-only against 2-2; legacy 2-2 is exact.
      row("outcome-only", 1, 1, [2, 2], "2-2"),
      // Both miss.
      row("miss", 1.5, 0.5, [0, 1], "1-0"),
      // No xG means no v5 prediction and no paired score.
      row("skipped", null, null, [1, 0], "1-0"),
    ]);

    expect(report.fixtures).toBe(4);
    expect(report.eligibleFixtures).toBe(3);
    expect(report.skippedFixtures).toBe(1);
    expect(report.skippedByReason).toEqual({ pre_match_xg_unavailable: 1 });
    expect(report.legacy).toMatchObject({
      totalPoints: 20,
      exactHits: 1,
      outcomeOnlyHits: 0,
      misses: 2,
      correctOutcomes: 1,
    });
    expect(report.legacy.outcomeHitRate).toBeCloseTo(100 / 3);
    expect(report.v5).toMatchObject({
      totalPoints: 30,
      exactHits: 1,
      outcomeOnlyHits: 1,
      misses: 1,
      correctOutcomes: 2,
    });
    expect(report.v5.outcomeHitRate).toBeCloseTo(200 / 3);
    expect(report.paired.fixtures).toBe(3);
    expect(report.outcomePaired).toMatchObject({
      legacyOnlyCorrect: 0,
      v5OnlyCorrect: 1,
      mcNemarPValue: 1,
    });
    expect(report.outcomePaired.differencePercentagePoints).toBeCloseTo(100 / 3);
  });

  it("does not score a row when either arm is unavailable", () => {
    const missingLegacy = row("missing-legacy", 1.5, 0.5, [1, 0], "1-0");
    missingLegacy.legacyPrediction = null;
    const report = runV5Replay([missingLegacy]);
    expect(report.eligibleFixtures).toBe(0);
    expect(report.skippedByReason).toEqual({ legacy_prediction_unavailable: 1 });
    expect(report.v5.fixtures).toBe(0);
  });
});

describe("paired significance", () => {
  it("requires a positive mean and a 95% interval above zero", () => {
    const positive = pairedComparison([10, 10, 10, 10]);
    expect(positive.meanDifference).toBe(10);
    expect(positive.ci95).toEqual([10, 10]);
    expect(positive.significantImprovement).toBe(true);

    const mixed = pairedComparison([10, -10, 10, -10]);
    expect(mixed.meanDifference).toBe(0);
    expect(mixed.ci95?.[0]).toBeLessThan(0);
    expect(mixed.significantImprovement).toBe(false);
  });

  it("does not invent a verdict for an empty or single-pair sample", () => {
    expect(pairedComparison([]).ci95).toBeNull();
    expect(pairedComparison([20]).significantImprovement).toBe(false);
    expect(exactMcNemarPValue(0, 0)).toBe(1);
    expect(exactMcNemarPValue(2, 0)).toBeCloseTo(0.5, 12);
  });
});
