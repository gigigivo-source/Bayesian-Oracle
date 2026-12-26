import { describe, expect, it } from "vitest";
import {
  generateV7Predictions,
  pickV7DrawRescue,
  V7_CATEGORY,
  V7_DRAW_RESCUE_BOOST,
  V7_DRAW_RESCUE_XG_GAP,
  V7InputUnavailableError,
  V7_SAFETY_NET_CATEGORY,
  V7_SAFETY_NET_DRAW,
} from "./v7-predictor";
import { pickV6Hybrid } from "./v6-predictor";

const MARKET = { home: 1.5, draw: 4, away: 6 };

describe("V7 Draw Rescue selector", () => {
  it("preserves V6 exactly outside the strict tight-xG window", () => {
    const v6 = pickV6Hybrid(1.7, 0.8, MARKET);
    const v7 = pickV7DrawRescue(1.7, 0.8, MARKET);
    expect(v6).not.toBeNull();
    expect(v7).not.toBeNull();
    if (!v6 || !v7) return;
    expect(v7.scoreline).toBe(v6.scoreline);
    expect(v7.outcome).toBe(v6.outcome);
    expect(v7.blendedOutcomeProbabilities).toEqual(v6.blendedOutcomeProbabilities);
    expect(v7.drawRescueApplied).toBe(false);
    expect(v7.drawOutcomeRescued).toBe(false);

    const boundary = pickV7DrawRescue(0.3, 0, MARKET);
    const boundaryV6 = pickV6Hybrid(0.3, 0, MARKET);
    expect(boundary?.xgGap).toBeCloseTo(V7_DRAW_RESCUE_XG_GAP, 12);
    expect(boundary?.drawRescueApplied).toBe(false);
    expect(boundary?.scoreline).toBe(boundaryV6?.scoreline);
  });

  it("boosts Draw in a tight Home pick and uses the 1-1 Safety Net line", () => {
    const v6 = pickV6Hybrid(0.5, 0.5, MARKET);
    const v7 = pickV7DrawRescue(0.5, 0.5, MARKET);
    expect(v6).toMatchObject({ outcome: "H", scoreline: "1-0" });
    expect(v7).toMatchObject({
      outcome: "D",
      scoreline: V7_SAFETY_NET_DRAW,
      v6Outcome: "H",
      drawRescueApplied: true,
      drawOutcomeRescued: true,
      safetyNetDrawApplied: true,
    });
    if (!v6 || !v7) return;
    const total = v6.blendedOutcomeProbabilities.H +
      v6.blendedOutcomeProbabilities.D + V7_DRAW_RESCUE_BOOST +
      v6.blendedOutcomeProbabilities.A;
    expect(v7.blendedOutcomeProbabilities.D).toBeCloseTo(
      (v6.blendedOutcomeProbabilities.D + V7_DRAW_RESCUE_BOOST) / total, 12,
    );
    expect(Object.values(v7.blendedOutcomeProbabilities).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it("does not rewrite an existing V6 Draw into a different exact score", () => {
    const v6 = pickV6Hybrid(0, 0, MARKET);
    const v7 = pickV7DrawRescue(0, 0, MARKET);
    expect(v6).toMatchObject({ outcome: "D", scoreline: "0-0" });
    expect(v7).toMatchObject({
      outcome: "D",
      scoreline: "0-0",
      drawRescueApplied: true,
      drawOutcomeRescued: false,
      safetyNetDrawApplied: false,
    });
  });

  it("fails closed for missing xG or market input", () => {
    expect(() => generateV7Predictions([{ home: "Arsenal", away: "Chelsea" }], () => [0, 0])).toThrowError(V7InputUnavailableError);
    expect(() => generateV7Predictions([{ home: "Arsenal", away: "Chelsea" }], null, () => MARKET)).toThrowError(V7InputUnavailableError);
    expect(generateV7Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      () => [0.5, 0.5],
      () => MARKET,
    )).toEqual([{
      Match: "Arsenal vs Chelsea",
      Category: V7_SAFETY_NET_CATEGORY,
      Prediction: "1-1",
      Target_Pts: 20,
    }]);
    expect(V7_CATEGORY).toBe("V7: DRAW RESCUE");
  });
});
