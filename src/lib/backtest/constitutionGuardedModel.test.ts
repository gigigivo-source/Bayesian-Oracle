import { describe, expect, it } from "vitest";
import {
  CONSTITUTION_FEATURE_NAMES,
} from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  predictConstitutionGuarded,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

describe("Constitution-Guarded regularized count model", () => {
  it("fits finite home/away NB2 regressions and normalized score probabilities", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    expect(model.home.converged).toBe(true);
    expect(model.away.converged).toBe(true);
    expect(model.scaler.mean).toHaveLength(CONSTITUTION_FEATURE_NAMES.length);
    expect(model.home.coefficients).toHaveLength(CONSTITUTION_FEATURE_NAMES.length + 1);
    expect(model.home.coefficients.every(Number.isFinite)).toBe(true);

    const pick = predictConstitutionGuarded(
      model,
      syntheticRows(1)[0]!.features,
      { home: 2.2, draw: 3.4, away: 3.1 },
    );
    expect(pick).not.toBeNull();
    expect(pick?.scoreline).toMatch(/^\d+-\d+$/);
    expect(pick?.homeMean).toBeGreaterThan(0);
    expect(pick?.awayMean).toBeGreaterThan(0);
    const modelTotal = Object.values(pick?.modelOutcomeProbabilities ?? {}).reduce((sum, value) => sum + value, 0);
    const blendedTotal = Object.values(pick?.blendedOutcomeProbabilities ?? {}).reduce((sum, value) => sum + value, 0);
    expect(modelTotal).toBeCloseTo(1, 10);
    expect(blendedTotal).toBeCloseTo(1, 10);
  });

  it("shrinks standardized slopes more strongly as ridge increases", () => {
    const rows = syntheticRows();
    const weak = fitConstitutionGuardedModel(rows, { ridgeLambda: 1 });
    const strong = fitConstitutionGuardedModel(rows, { ridgeLambda: 1_000 });
    const slopeNorm = (coefficients: readonly number[]) =>
      Math.sqrt(coefficients.slice(1).reduce((sum, value) => sum + value * value, 0));
    expect(slopeNorm(strong.home.coefficients)).toBeLessThan(slopeNorm(weak.home.coefficients));
    expect(slopeNorm(strong.away.coefficients)).toBeLessThan(slopeNorm(weak.away.coefficients));
  });

  it("fails closed for malformed features and markets", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const features = syntheticRows(1)[0]!.features;
    expect(predictConstitutionGuarded(model, features.slice(1), { home: 2, draw: 3, away: 4 })).toBeNull();
    expect(predictConstitutionGuarded(model, features, { home: 1, draw: 3, away: 4 })).toBeNull();
  });
});
