import { describe, expect, it } from "vitest";
import { getV8ProductionModel, V8_PRODUCTION_MODEL_METADATA } from "@/lib/backtest/v8ProductionModel";
import { generateV8Predictions } from "./v8-predictor";

const input = {
  homeXg: 1.4,
  awayXg: 0.8,
  features: [1.4, 1.1, 1.5, 1.2, 5.2, 0.8, 0.9, 1.1, 1.3, 4.8, -0.8, -1.2, -1.1],
  market: { home: 2.2, draw: 3.4, away: 3.1 },
};

describe("V8 production prediction contract", () => {
  it("loads the frozen non-EPL artifact and emits V8 exact-score predictions", () => {
    const model = getV8ProductionModel();
    expect(model?.trainingFixtures).toBe(2645);
    expect(V8_PRODUCTION_MODEL_METADATA.championQualified).toBe(false);
    expect(V8_PRODUCTION_MODEL_METADATA.status).toBe("training_complete_fresh_exam_pending");
    expect(V8_PRODUCTION_MODEL_METADATA.productionDeploymentApproved).toBe(false);
    expect(V8_PRODUCTION_MODEL_METADATA.trainingArchiveSha256).toBe(
      "b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218",
    );
    const [result] = generateV8Predictions([{ home: "Arsenal FC", away: "Chelsea FC" }], [input], model);
    expect(result?.prediction).toMatchObject({
      Category: "V8: NO-CHEAT ENSEMBLE",
      Target_Pts: 20,
    });
    expect(result?.prediction?.Prediction).toMatch(/^\d+-\d+$/);
    expect(result?.diagnostics?.expectedPoints).toBeGreaterThan(0);
    expect(result?.diagnostics?.outcomeProbability).toBeGreaterThan(0);
    expect(result?.reason).toBeNull();
  });

  it("returns insufficient results instead of substituting another engine", () => {
    const model = getV8ProductionModel();
    const [missingInput] = generateV8Predictions([{ home: "Arsenal", away: "Chelsea" }], [null], model);
    expect(missingInput).toMatchObject({ prediction: null, reason: "input_unavailable", diagnostics: null });
    const [missingModel] = generateV8Predictions([{ home: "Arsenal", away: "Chelsea" }], [input], null);
    expect(missingModel).toMatchObject({ prediction: null, reason: "model_unavailable" });
    const [badFeatures] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, features: input.features.slice(1) }],
      model,
    );
    expect(badFeatures).toMatchObject({ prediction: null, reason: "prediction_unavailable" });
    const [malformedMarket] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, market: { home: Number.NaN, draw: 3.4, away: 3.1 } }],
      model,
    );
    expect(malformedMarket).toMatchObject({ prediction: null, reason: "prediction_unavailable" });
    const [malformedFixture] = generateV8Predictions([null as never], [input], model);
    expect(malformedFixture).toMatchObject({ prediction: null, reason: "input_unavailable" });
  });
});
