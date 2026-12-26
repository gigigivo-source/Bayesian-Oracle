import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  predictConstitutionGuarded,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import { pickV6Hybrid } from "../v6-predictor";
import { predictV8Ensemble } from "./v8Ensemble";
import { predictV9Ensemble } from "./v9Ensemble";
import { V9_WEIGHT_CANDIDATES } from "./v9Protocol";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

const market = { home: 2.2, draw: 3.4, away: 3.1 };

describe("V9 optimized smart ensemble", () => {
  it("uses the supplied V6 weight for both probability objects", () => {
    const rows = syntheticRows();
    const model = fitConstitutionGuardedModel(rows, { ridgeLambda: 10 });
    const input = {
      homeXg: 1.4,
      awayXg: 0.9,
      features: rows[0]!.features,
      market,
    };
    const pick = predictV9Ensemble(model, input, 0.65);
    const v6 = pickV6Hybrid(input.homeXg, input.awayXg, market, model.rho, model.maxGoals);
    const ml = predictConstitutionGuarded(model, input.features, market);
    expect(pick).not.toBeNull();
    expect(v6).not.toBeNull();
    expect(ml).not.toBeNull();
    if (!pick || !v6 || !ml) throw new Error("expected valid component predictions");

    expect(pick.v6Weight).toBe(0.65);
    expect(pick.mlWeight).toBeCloseTo(0.35, 12);
    for (const outcome of ["H", "D", "A"] as const) {
      expect(pick.ensembleOutcomeProbabilities[outcome]).toBeCloseTo(
        0.65 * v6.blendedOutcomeProbabilities[outcome] +
          0.35 * ml.blendedOutcomeProbabilities[outcome],
        12,
      );
    }
    const outcomeTotal = Object.values(pick.ensembleOutcomeProbabilities)
      .reduce((sum, value) => sum + value, 0);
    const modelGridTotal = Object.values(pick.modelEnsembleOutcomeProbabilities)
      .reduce((sum, value) => sum + value, 0);
    expect(outcomeTotal).toBeCloseTo(1, 10);
    expect(modelGridTotal).toBeCloseTo(1, 10);
    expect(pick.outcomeProbability).toBe(pick.ensembleOutcomeProbabilities[pick.outcome]);
    expect(pick.scoreline).toMatch(/^\d+-\d+$/);
    expect(pick.expectedPoints).toBeCloseTo(10 * pick.outcomeProbability + 10 * pick.exactProbability, 10);
  });

  it("reproduces the frozen V8 arm when the V6 weight is 0.5", () => {
    const rows = syntheticRows();
    const model = fitConstitutionGuardedModel(rows, { ridgeLambda: 10 });
    const input = {
      homeXg: 1.4,
      awayXg: 0.9,
      features: rows[0]!.features,
      market,
    };
    const v8 = predictV8Ensemble(model, input);
    const v9 = predictV9Ensemble(model, input, 0.5);
    expect(v8).not.toBeNull();
    expect(v9).not.toBeNull();
    if (!v8 || !v9) throw new Error("expected valid V8 and V9 predictions");
    expect(v9.scoreline).toBe(v8.scoreline);
    expect(v9.outcome).toBe(v8.outcome);
    expect(v9.exactProbability).toBeCloseTo(v8.exactProbability, 12);
    expect(v9.outcomeProbability).toBeCloseTo(v8.outcomeProbability, 12);
  });

  it("fails closed for invalid weights, features, markets, and xG", () => {
    const rows = syntheticRows();
    const model = fitConstitutionGuardedModel(rows, { ridgeLambda: 10 });
    const base = {
      homeXg: 1.4,
      awayXg: 0.9,
      features: rows[0]!.features,
      market,
    };
    expect(predictV9Ensemble(model, base, -0.01)).toBeNull();
    expect(predictV9Ensemble(model, base, 1.01)).toBeNull();
    expect(predictV9Ensemble(model, base, Number.NaN)).toBeNull();
    expect(predictV9Ensemble(model, { ...base, features: base.features.slice(1) }, 0.65)).toBeNull();
    expect(predictV9Ensemble(model, { ...base, market: { home: 1, draw: 3, away: 4 } }, 0.65)).toBeNull();
    expect(predictV9Ensemble(model, { ...base, homeXg: Number.NaN }, 0.65)).toBeNull();
  });

  it("pre-registers a grid containing both pure arms and the V8 weight", () => {
    expect(V9_WEIGHT_CANDIDATES).toHaveLength(101);
    expect(V9_WEIGHT_CANDIDATES[0]).toBe(0);
    expect(V9_WEIGHT_CANDIDATES[50]).toBe(0.5);
    expect(V9_WEIGHT_CANDIDATES[100]).toBe(1);
  });
});
