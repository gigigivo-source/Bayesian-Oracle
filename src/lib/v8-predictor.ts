import {
  predictV8Ensemble,
  V8_CATEGORY,
  type V8PredictionInput,
} from "./backtest/v8Ensemble";
import type { ConstitutionGuardedModel } from "./backtest/constitutionGuardedModel";
import type { V8LiveInput } from "./v8-predictor-server";
import { validV8LiveInput } from "./v8-predictor-provenance";
import { translateTeamName, type Prediction, type V2FixtureInput } from "./v4-predictor";

export const V8_DATA_INSUFFICIENT_CATEGORY = "V8: DATA INSUFFICIENT";

export interface V8PredictionDiagnostics {
  expectedPoints: number;
  outcomeProbability: number;
  exactProbability: number;
  homeMean: number;
  awayMean: number;
  ensembleWeight: number;
}

export interface V8PredictionResult {
  prediction: Prediction | null;
  reason: "model_unavailable" | "input_unavailable" | "prediction_unavailable" | null;
  diagnostics: V8PredictionDiagnostics | null;
}

function fixturePair(fixture: V2FixtureInput): [string, string] {
  return Array.isArray(fixture)
    ? [translateTeamName(fixture[0]), translateTeamName(fixture[1])]
    : [translateTeamName(fixture.home), translateTeamName(fixture.away)];
}

/**
 * Convert resolved causal inputs into the app's prediction contract. There is
 * deliberately no fallback branch: a null result is returned to the route and
 * rendered as DATA INSUFFICIENT instead of a V4/V6 scoreline or a CSV-backed
 * SuperSport pick.
 */
export function generateV8Predictions(
  fixtures: readonly V2FixtureInput[],
  inputs: readonly (V8PredictionInput | V8LiveInput | null)[],
  model: ConstitutionGuardedModel | null,
): V8PredictionResult[] {
  return fixtures.map((fixture, index) => {
    let home: string;
    let away: string;
    try {
      [home, away] = fixturePair(fixture);
    } catch {
      return { prediction: null, reason: "input_unavailable", diagnostics: null };
    }
    if (!home || !away) {
      return { prediction: null, reason: "input_unavailable", diagnostics: null };
    }
    if (!model) {
      return { prediction: null, reason: "model_unavailable", diagnostics: null };
    }
    const input = inputs[index];
    if (!input || !validV8LiveInput(input)) {
      // The application adapter accepts resolved live inputs only. The archived
      // backtest entry point (`predictV8Ensemble`) remains available for research;
      // it must not become a production fallback for an unprovenanced row.
      return { prediction: null, reason: "input_unavailable", diagnostics: null };
    }
    let pick: ReturnType<typeof predictV8Ensemble>;
    try {
      pick = predictV8Ensemble(model, input);
    } catch {
      // Malformed provider/model data is not a reason to invent a scoreline or
      // turn a row-level failure into a whole-route fallback.
      return { prediction: null, reason: "prediction_unavailable", diagnostics: null };
    }
    if (!pick) {
      return { prediction: null, reason: "prediction_unavailable", diagnostics: null };
    }
    return {
      prediction: {
        Match: `${home} vs ${away}`,
        Category: V8_CATEGORY,
        Prediction: pick.scoreline,
        Target_Pts: 20,
      },
      reason: null,
      diagnostics: {
        expectedPoints: pick.expectedPoints,
        outcomeProbability: pick.outcomeProbability,
        exactProbability: pick.exactProbability,
        homeMean: pick.homeMean,
        awayMean: pick.awayMean,
        ensembleWeight: pick.ensembleWeight,
      },
    };
  });
}
