import { describe, expect, it } from "vitest";
import {
  generateV5Predictions,
  pickV5SafetyNet,
  V5XgUnavailableError,
} from "./v5-predictor";

describe("V5 xG + Safety Net selector", () => {
  it("uses xG as the grid inputs and keeps a confident modal exact score", () => {
    const pick = pickV5SafetyNet(1.5, 0.5);
    expect(pick).toMatchObject({
      homeXg: 1.5,
      awayXg: 0.5,
      scoreline: "1-0",
      outcome: "H",
      modalScoreline: "1-0",
      safetyNetApplied: false,
    });
    expect(pick?.overallModalExactProbability).toBeGreaterThanOrEqual(0.15);
  });

  it("uses the canonical home line when the overall exact cell is below 15%", () => {
    const pick = pickV5SafetyNet(2.5, 1);
    expect(pick).toMatchObject({
      outcome: "H",
      scoreline: "1-0",
      modalScoreline: "2-0",
      safetyNetApplied: true,
    });
    expect(pick?.overallModalExactProbability).toBeLessThan(0.15);
  });

  it("uses the canonical away line for an away safety net", () => {
    const pick = pickV5SafetyNet(1, 2.5);
    expect(pick).toMatchObject({
      outcome: "A",
      scoreline: "0-1",
      safetyNetApplied: true,
    });
  });

  it("uses 1-1 for a draw safety net rather than chasing 0-0", () => {
    const pick = pickV5SafetyNet(1, 1);
    expect(pick).toMatchObject({
      outcome: "D",
      scoreline: "1-1",
      modalScoreline: "0-0",
      safetyNetApplied: true,
    });
    expect(pick?.overallModalExactProbability).toBeLessThan(0.15);
  });

  it("normalizes fixture names and fails closed when xG is missing", () => {
    const predictions = generateV5Predictions(
      [{ home: "Manchester United", away: "Tottenham Hotspur" }],
      () => [1.5, 0.5],
    );
    expect(predictions[0]).toMatchObject({
      Match: "Man Utd vs Spurs",
      Prediction: "1-0",
    });
    expect(() => generateV5Predictions([{ home: "Arsenal", away: "Chelsea" }])).toThrow(
      V5XgUnavailableError,
    );
    expect(() => generateV5Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      () => [Number.NaN, 1],
    )).toThrow(V5XgUnavailableError);
  });

  it("is deterministic for symmetric xG inputs", () => {
    const first = pickV5SafetyNet(2.2, 2.2);
    const second = pickV5SafetyNet(2.2, 2.2);
    expect(first).toEqual(second);
    expect(first?.scoreline).toMatch(/^\d+-\d+$/);
  });
});
