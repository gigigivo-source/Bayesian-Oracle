import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  predictConstitutionGuarded,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import { pickV6Hybrid } from "../v6-predictor";
import { predictV8Ensemble, V8_ENSEMBLE_WEIGHT } from "./v8Ensemble";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

const market = { home: 2.2, draw: 3.4, away: 3.1 };

describe("V8 No-Cheat ensemble", () => {
  it("averages the two blended 1X2 distributions for the outcome lock", () => {
    const rows = syntheticRows();
    const model = fitConstitutionGuardedModel(rows, { ridgeLambda: 10 });
    const input = {
      homeXg: 1.4,
      awayXg: 0.9,
      features: rows[0]!.features,
      market,
    };
    const pick = predictV8Ensemble(model, input);
    expect(pick).not.toBeNull();
    const v6 = pickV6Hybrid(input.homeXg, input.awayXg, market, model.rho, model.maxGoals);
    const ml = predictConstitutionGuarded(model, input.features, market);
    expect(v6).not.toBeNull();
    expect(ml).not.toBeNull();
    if (!pick || !v6 || !ml) throw new Error("expected valid component predictions");

    for (const outcome of ["H", "D", "A"] as const) {
      expect(pick.ensembleOutcomeProbabilities[outcome]).toBeCloseTo(
        V8_ENSEMBLE_WEIGHT * v6.blendedOutcomeProbabilities[outcome] +
          (1 - V8_ENSEMBLE_WEIGHT) * ml.blendedOutcomeProbabilities[outcome],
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

  it("fails closed when causal features or the market are invalid", () => {
    const rows = syntheticRows();
    const model = fitConstitutionGuardedModel(rows, { ridgeLambda: 10 });
    const base = {
      homeXg: 1.4,
      awayXg: 0.9,
      features: rows[0]!.features,
      market,
    };
    expect(predictV8Ensemble(model, { ...base, features: base.features.slice(1) })).toBeNull();
    expect(predictV8Ensemble(model, { ...base, market: { home: 1, draw: 3, away: 4 } })).toBeNull();
    expect(predictV8Ensemble(model, { ...base, homeXg: Number.NaN })).toBeNull();
  });
});
