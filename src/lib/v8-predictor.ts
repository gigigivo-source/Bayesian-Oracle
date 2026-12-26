import {
  predictV8Ensemble,
  V8_CATEGORY,
  type V8PredictionInput,
} from "./backtest/v8Ensemble";
import type { ConstitutionGuardedModel } from "./backtest/constitutionGuardedModel";
import { translateTeamName, type Prediction, type V2FixtureInput } from "./v4-predictor";
import {
  SUPERSPORT_SOURCE,
  generateSuperSportPrediction,
  type SuperSportEpDiagnostics,
  type SuperSportFallbackDiagnostic,
  type SuperSportFallbackInput,
} from "./supersport-predictor";

export const V8_DATA_INSUFFICIENT_CATEGORY = "V8: DATA INSUFFICIENT";

export type V8SlatePredictionInput = V8PredictionInput | SuperSportFallbackInput;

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
  reason: "model_unavailable" | "input_unavailable" | "prediction_unavailable" | "fallback_unavailable" | null;
  /** Frozen V8 diagnostics only; SuperSport diagnostics use `superSport`. */
  diagnostics: V8PredictionDiagnostics | null;
  /** Explicit source identity prevents a fallback being presented as V8. */
  source?: "v8" | typeof SUPERSPORT_SOURCE;
  superSport?: SuperSportEpDiagnostics | SuperSportFallbackDiagnostic | null;
}

function isSuperSportInput(
  input: V8SlatePredictionInput | null,
): input is SuperSportFallbackInput {
  return Boolean(input && typeof input === "object" && "kind" in input &&
    input.kind === SUPERSPORT_SOURCE);
}

function fixturePair(fixture: V2FixtureInput): [string, string] {
  return Array.isArray(fixture)
    ? [translateTeamName(fixture[0]), translateTeamName(fixture[1])]
    : [translateTeamName(fixture.home), translateTeamName(fixture.away)];
}

/**
 * Convert resolved causal inputs into the app's prediction contract. Ordinary
 * V8 inputs still require the frozen model and its complete market contract.
 * Only an explicitly typed SuperSport input takes the separate EP-only path;
 * a null input never causes V4/V5/V6 substitution.
 */
export function generateV8Predictions(
  fixtures: readonly V2FixtureInput[],
  inputs: readonly (V8SlatePredictionInput | null)[],
  model: ConstitutionGuardedModel | null,
): V8PredictionResult[] {
  return fixtures.map((fixture, index) => {
    let home: string;
    let away: string;
    try {
      [home, away] = fixturePair(fixture);
    } catch {
      return { prediction: null, reason: "input_unavailable", diagnostics: null, source: "v8" };
    }
    if (!home || !away) {
      return { prediction: null, reason: "input_unavailable", diagnostics: null, source: "v8" };
    }
    const input = inputs[index];
    if (isSuperSportInput(input)) {
      const generated = generateSuperSportPrediction(home, away, input);
      if (generated.prediction) {
        return {
          prediction: generated.prediction,
          reason: null,
          diagnostics: null,
          source: SUPERSPORT_SOURCE,
          superSport: generated.diagnostics,
        };
      }
      return {
        prediction: null,
        reason: generated.reason,
        diagnostics: null,
        source: SUPERSPORT_SOURCE,
        superSport: generated.fallback,
      };
    }
    if (!model) {
      return { prediction: null, reason: "model_unavailable", diagnostics: null, source: "v8" };
    }
    if (!input) {
      return { prediction: null, reason: "input_unavailable", diagnostics: null, source: "v8" };
    }
    let pick: ReturnType<typeof predictV8Ensemble>;
    try {
      pick = predictV8Ensemble(model, input);
    } catch {
      // Malformed provider/model data is not a reason to invent a scoreline or
      // turn a row-level failure into a whole-route fallback.
      return { prediction: null, reason: "prediction_unavailable", diagnostics: null, source: "v8" };
    }
    if (!pick) {
      return { prediction: null, reason: "prediction_unavailable", diagnostics: null, source: "v8" };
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
      source: "v8",
      superSport: null,
    };
  });
}
