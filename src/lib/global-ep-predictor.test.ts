import { describe, expect, it } from "vitest";
import { DEFAULT_RHO } from "./data/dixonColes";
import {
  buildGlobalEpGrid,
  generateGlobalEpPredictions,
  GLOBAL_EP_CATEGORY,
  GlobalEpInputUnavailableError,
  pickGlobalEp,
} from "./global-ep-predictor";
import { pickV6Hybrid } from "./v6-predictor";
import type { V6Outcome } from "./v6-predictor";

const MARKET = { home: 1.5, draw: 4, away: 6 };

describe("Global-EP coherent grid selector", () => {
  it("preserves V6 outcome probabilities while allocating market mass within each outcome", () => {
    const homeXg = 1.2;
    const awayXg = 0.8;
    const grid = buildGlobalEpGrid(homeXg, awayXg, MARKET);
    const v6 = pickV6Hybrid(homeXg, awayXg, MARKET);
    expect(grid).not.toBeNull();
    expect(v6).not.toBeNull();
    if (!grid || !v6) return;

    expect(grid.cells).toHaveLength(121);
    expect(new Set(grid.cells.map((cell) => `${cell.homeGoals}-${cell.awayGoals}`)).size).toBe(121);
    const outcomes: V6Outcome[] = ["H", "D", "A"];
    for (const outcome of outcomes) {
      expect(grid.blendedOutcomeProbabilities[outcome]).toBeCloseTo(
        v6.blendedOutcomeProbabilities[outcome], 12,
      );
      const cells = grid.cells.filter((cell) => cell.outcome === outcome);
      const outcomeMass = cells.reduce((sum, cell) => sum + cell.exactProbability, 0);
      expect(outcomeMass).toBeCloseTo(grid.blendedOutcomeProbabilities[outcome], 12);
      for (const cell of cells) {
        const expectedMarket = grid.marketOutcomeProbabilities[outcome] *
          cell.xgProbability / grid.xgOutcomeProbabilities[outcome];
        expect(cell.marketConditionalProbability).toBeCloseTo(expectedMarket, 12);
      }
    }
    expect(grid.cells.reduce((sum, cell) => sum + cell.exactProbability, 0)).toBeCloseTo(1, 12);
    for (const cell of grid.cells) {
      expect(cell.expectedPoints).toBeCloseTo(
        10 * cell.outcomeProbability + 10 * cell.exactProbability, 12,
      );
    }
  });

  it("ranks every scoreline globally rather than locking the V6 outcome", () => {
    const homeXg = 0.2;
    const awayXg = 1;
    const v6 = pickV6Hybrid(homeXg, awayXg, MARKET);
    const grid = buildGlobalEpGrid(homeXg, awayXg, MARKET);
    const pick = pickGlobalEp(homeXg, awayXg, MARKET);
    expect(v6).toMatchObject({ outcome: "A", scoreline: "0-1" });
    expect(grid?.cells[0]).toMatchObject({ outcome: "H", homeGoals: 1, awayGoals: 0 });
    expect(pick).toMatchObject({ outcome: "H", scoreline: "1-0" });
    expect(pick?.expectedPoints).toBe(grid?.cells[0]?.expectedPoints);
    const cells = grid?.cells ?? [];
    for (let index = 1; index < cells.length; index += 1) {
      expect((cells[index - 1]?.expectedPoints ?? 0) + 1e-12)
        .toBeGreaterThanOrEqual(cells[index]?.expectedPoints ?? 0);
    }
  });

  it("fails closed when proportional allocation has zero xG mass", () => {
    expect(buildGlobalEpGrid(0, 0, MARKET, DEFAULT_RHO, 1)).toBeNull();
    expect(pickGlobalEp(0, 0, MARKET, DEFAULT_RHO, 1)).toBeNull();
    expect(buildGlobalEpGrid(-1, 0, MARKET)).toBeNull();
    expect(buildGlobalEpGrid(0, 0, { home: 1, draw: 4, away: 6 })).toBeNull();
  });

  it("generates one fail-closed prediction with the experimental category", () => {
    expect(() => generateGlobalEpPredictions(
      [{ home: "Arsenal", away: "Chelsea" }], () => [0.5, 0.5],
    )).toThrowError(GlobalEpInputUnavailableError);
    expect(() => generateGlobalEpPredictions(
      [{ home: "Arsenal", away: "Chelsea" }], null, () => MARKET,
    )).toThrowError(GlobalEpInputUnavailableError);
    const predictions = generateGlobalEpPredictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      () => [0.5, 0.5],
      () => MARKET,
    );
    const pick = pickGlobalEp(0.5, 0.5, MARKET);
    expect(predictions).toEqual([{
      Match: "Arsenal vs Chelsea",
      Category: GLOBAL_EP_CATEGORY,
      Prediction: pick?.scoreline,
      Target_Pts: 20,
    }]);
  });
});
