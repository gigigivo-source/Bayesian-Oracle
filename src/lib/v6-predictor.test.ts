import { describe, expect, it } from "vitest";
import { DEFAULT_RHO, dixonColesGrid } from "./data/dixonColes";
import { getScorelineOutcome } from "./v4-predictor";
import {
  generateV6Predictions,
  pickV6Hybrid,
  v6MarketProbabilities,
  V6_CATEGORY,
  V6InputUnavailableError,
  type V6Outcome,
} from "./v6-predictor";

const MARKET = { home: 1.5, draw: 4, away: 6 };

function outcomeOf(score: string): V6Outcome {
  return getScorelineOutcome(score);
}

describe("V6 Hybrid Market selector", () => {
  it("de-vigs a complete decimal 1X2 line and rejects malformed lines", () => {
    const probabilities = v6MarketProbabilities(MARKET);
    expect(probabilities).not.toBeNull();
    const inverse = [1 / MARKET.home, 1 / MARKET.draw, 1 / MARKET.away];
    const total = inverse.reduce((sum, value) => sum + value, 0);
    expect(probabilities?.H).toBeCloseTo(inverse[0] / total, 12);
    expect(probabilities?.D).toBeCloseTo(inverse[1] / total, 12);
    expect(probabilities?.A).toBeCloseTo(inverse[2] / total, 12);
    expect(probabilities && Object.values(probabilities).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(v6MarketProbabilities({ home: 1, draw: 4, away: 6 })).toBeNull();
    expect(v6MarketProbabilities({ home: 3, draw: 3, away: 3 })).toBeNull();
    expect(v6MarketProbabilities({ H: 0.2, D: 0.3, A: 0.5 })).toEqual({ H: 0.2, D: 0.3, A: 0.5 });
  });

  it("blends inclusive outcome probabilities 50/50 and locks the exact cell to that outcome", () => {
    const homeXg = 1.7;
    const awayXg = 0.8;
    const pick = pickV6Hybrid(homeXg, awayXg, MARKET);
    expect(pick).not.toBeNull();
    if (!pick) return;
    const grid = dixonColesGrid(homeXg, awayXg, DEFAULT_RHO, 10);
    const xg: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
    for (const cell of grid.cells) {
      const outcome = cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
      xg[outcome] += cell.probability;
    }
    for (const outcome of ["H", "D", "A"] as const) {
      expect(pick.xgOutcomeProbabilities[outcome]).toBeCloseTo(xg[outcome], 12);
      expect(pick.blendedOutcomeProbabilities[outcome]).toBeCloseTo(
        0.5 * xg[outcome] + 0.5 * pick.marketOutcomeProbabilities[outcome], 12,
      );
    }
    const best = Math.max(...Object.values(pick.blendedOutcomeProbabilities));
    expect(pick.blendedProbability).toBeCloseTo(best, 12);
    expect(outcomeOf(pick.scoreline)).toBe(pick.outcome);
    expect(pick.exactProbability).toBeGreaterThan(0);
  });

  it("can let the market lock a draw while xG still supplies the 0-0 exact cell", () => {
    const pick = pickV6Hybrid(0, 0, MARKET);
    expect(pick).toMatchObject({ outcome: "D", scoreline: "0-0" });
  });

  it("never substitutes a legacy or Safety Net pick when an input is missing", () => {
    expect(() => generateV6Predictions([{ home: "Arsenal", away: "Chelsea" }], () => [0, 0])).toThrowError(V6InputUnavailableError);
    expect(() => generateV6Predictions([{ home: "Arsenal", away: "Chelsea" }], null, () => MARKET)).toThrowError(V6InputUnavailableError);
    const predictions = generateV6Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      () => [0, 0],
      () => MARKET,
    );
    expect(predictions).toEqual([{
      Match: "Arsenal vs Chelsea",
      Category: V6_CATEGORY,
      Prediction: "0-0",
      Target_Pts: 20,
    }]);
  });
});
