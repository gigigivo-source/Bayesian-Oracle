import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES, type ConstitutionFeatureSet } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import type { ArchivedDecisionMarket } from "./v6Archive";
import type { V9ReplayRow } from "./v9Replay";
import {
  createV10PredictionBundle,
  selectV10Prediction,
} from "./v10Ensemble";
import { scoreV10Selection } from "./v10Replay";
import { labelV10Bundle } from "./v10Training";
import {
  V10_CONTEXT_FEATURE_NAMES,
  type V10MetaModel,
  type V10MultinomialModel,
} from "./v10MetaModel";
import {
  V10_PROTOCOL_VERSION,
  V10_WEIGHT_CANDIDATES,
} from "./v10Protocol";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

function replayRow(id: string, actual: [number, number]): V9ReplayRow {
  const odds = { home: 2.2, draw: 3.4, away: 3.1 };
  const market: ArchivedDecisionMarket = {
    fixtureId: id,
    bookmaker: "book",
    odds,
    probabilities: [0.45, 0.3, 0.25],
    overround: 1.07,
    observedAt: "2020-01-01T18:00:00.000Z",
    timestampBasis: "source-reported",
    source: "test",
  };
  const features: ConstitutionFeatureSet = {
    values: [...syntheticRows(1)[0]!.features],
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    observationAudit: [],
  };
  return {
    id,
    home: "Home",
    away: "Away",
    kickoffAt: "2020-01-01T20:00:00.000Z",
    predictionAt: "2020-01-01T18:00:00.000Z",
    actual,
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    features,
    split: "non_epl_validation",
  };
}

function fakeMetaModel(enabled = true): V10MetaModel {
  const models: V10MultinomialModel[] = V10_WEIGHT_CANDIDATES.map((weight) => {
    const coefficients = [Array.from({ length: 7 }, () => 0), Array.from({ length: 7 }, () => 0)];
    if (weight === 0.9) coefficients[1]![0] = 6;
    else coefficients[0]![0] = 2;
    return { coefficients, l2Lambda: 1, converged: true, iterations: 1, objective: 0 };
  });
  return {
    protocolVersion: V10_PROTOCOL_VERSION,
    featureNames: V10_CONTEXT_FEATURE_NAMES,
    candidateWeights: [...V10_WEIGHT_CANDIDATES],
    scaler: { mean: Array.from({ length: 6 }, () => 0), scale: Array.from({ length: 6 }, () => 1) },
    models,
    l2Lambda: 1,
    trainingFixtures: 1,
    converged: true,
    enabled,
  };
}

describe("V10 dynamic policy and replay", () => {
  it("selects a context-driven weight using full 0/10/20 EV", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const bundle = createV10PredictionBundle(replayRow("dynamic", [2, 0]), model);
    const selection = selectV10Prediction(bundle, fakeMetaModel());
    expect(selection.weight).toBe(0.9);
    expect(selection.pick.dynamicWeight).toBe(0.9);
    expect(selection.usedFallback).toBe(false);
    expect(selection.pick.metaExpectedPoints).toBeGreaterThan(10);
  });

  it("falls back to the exact V8 0.5 pick when the meta-model is disabled", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const bundle = createV10PredictionBundle(replayRow("fallback", [2, 0]), model);
    const selection = selectV10Prediction(bundle, fakeMetaModel(false));
    expect(selection.weight).toBe(0.5);
    expect(selection.usedFallback).toBe(true);
    expect(selection.fallbackReason).toBe("meta_model_disabled");
    expect(selection.pick.scoreline).toBe(bundle.reference.scoreline);
    expect(selection.pick.outcome).toBe(bundle.reference.outcome);
  });

  it("does not let actual scores change the selected weight or prediction", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const firstBundle = createV10PredictionBundle(replayRow("same", [2, 0]), model);
    const secondBundle = createV10PredictionBundle(replayRow("same", [0, 2]), model);
    const firstSelection = selectV10Prediction(firstBundle, fakeMetaModel());
    const secondSelection = selectV10Prediction(secondBundle, fakeMetaModel());
    expect(secondSelection.weight).toBe(firstSelection.weight);
    expect(secondSelection.pick.scoreline).toBe(firstSelection.pick.scoreline);
    const first = scoreV10Selection(firstBundle, firstSelection);
    const second = scoreV10Selection(secondBundle, secondSelection);
    expect(second.v10.scoreline).toBe(first.v10.scoreline);
    expect(second.v10.expectedPoints).toBe(first.v10.expectedPoints);
  });

  it("constructs one 0/10/20 label per candidate after prediction", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const bundle = createV10PredictionBundle(replayRow("labels", [2, 0]), model);
    const labeled = labelV10Bundle(bundle);
    expect(labeled.candidates).toHaveLength(V10_WEIGHT_CANDIDATES.length);
    for (const candidate of labeled.candidates) {
      expect(candidate.scoreClass).toBe(candidate.points / 10);
      expect([0, 1, 2]).toContain(candidate.scoreClass);
    }
  });
});
