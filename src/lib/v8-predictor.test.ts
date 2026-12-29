import { describe, expect, it } from "vitest";
import { getV8ProductionModel, V8_PRODUCTION_MODEL_METADATA } from "@/lib/backtest/v8ProductionModel";
import { generateV8Predictions } from "./v8-predictor";

const market = {
  home: 2.2,
  draw: 3.4,
  away: 3.1,
  bookmaker: "Bet365",
  observedAt: "2026-12-25T10:00:00.000Z",
  timestampBasis: "client-observed-response" as const,
  probabilities: [0.4243156199677939, 0.2745571658615137, 0.30112721417069244] as [number, number, number],
  overround: 1 / 2.2 + 1 / 3.4 + 1 / 3.1,
};

const input = {
  homeXg: 1.4,
  awayXg: 0.8,
  features: [
    1.4, 1.1, 1.5, 1.2, 5.2, 0.8, 0.9, 1.1, 1.3, 4.8,
    ...market.probabilities.map((probability) => Math.log(probability)),
  ],
  market,
  causalObservedAt: [
    market.observedAt,
    ...Array.from({ length: 10 }, (_, index) => `2026-12-25T09:${String(index).padStart(2, "0")}:00.000Z`),
  ],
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

  it("rejects xG and market features assembled from different inputs", () => {
    const model = getV8ProductionModel();
    const [mixedXg] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, homeXg: 2.5 }],
      model,
    );
    const mixedFeatures = [...input.features];
    mixedFeatures[10] = mixedFeatures[10]! + 0.25;
    const [mixedMarket] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, features: mixedFeatures }],
      model,
    );
    expect(mixedXg).toMatchObject({ prediction: null, reason: "input_unavailable" });
    expect(mixedMarket).toMatchObject({ prediction: null, reason: "input_unavailable" });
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
    expect(badFeatures).toMatchObject({ prediction: null, reason: "input_unavailable" });
    const [malformedMarket] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, market: { home: Number.NaN, draw: 3.4, away: 3.1 } }],
      model,
    );
    expect(malformedMarket).toMatchObject({ prediction: null, reason: "input_unavailable" });
    const [missingCausalAudit] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, causalObservedAt: [market.observedAt] }],
      model,
    );
    expect(missingCausalAudit).toMatchObject({ prediction: null, reason: "input_unavailable" });
    const [disabledMarket] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, market: { ...market, bookmaker: "Bzzoiro consensus" } }],
      model,
    );
    expect(disabledMarket).toMatchObject({ prediction: null, reason: "input_unavailable" });
    const [missingMarket] = generateV8Predictions(
      [{ home: "Arsenal", away: "Chelsea" }],
      [{ ...input, market: null } as never],
      model,
    );
    expect(missingMarket).toMatchObject({ prediction: null, reason: "input_unavailable" });
    const [malformedFixture] = generateV8Predictions([null as never], [input], model);
    expect(malformedFixture).toMatchObject({ prediction: null, reason: "input_unavailable" });
  });
});
