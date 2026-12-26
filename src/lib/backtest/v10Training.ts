// Supervised label construction for V10 meta-training. This module is used only
// on non-EPL development rows. Candidate predictions are created first; actual
// results are read here only to construct 0/10/20 labels.

import { calculateScore, type Actual, type Prediction } from "../v4-predictor";
import type { V10MetaTrainingExample, V10ScoreClass } from "./v10MetaModel";
import type { V10PredictionBundle } from "./v10Ensemble";

export interface V10CandidateLabel {
  weight: number;
  points: number;
  scoreClass: V10ScoreClass;
  outcomeHit: boolean;
}

export interface V10LabeledBundle {
  bundle: V10PredictionBundle;
  candidates: readonly V10CandidateLabel[];
  v6Points: number;
  v8Points: number;
  v6OutcomeHit: boolean;
  v8OutcomeHit: boolean;
}

function pointsFor(prediction: Prediction, actual: Actual): number {
  return calculateScore([prediction], [actual])[0][0]?.Points ?? 0;
}

function outcomeOf(actual: Actual): "H" | "D" | "A" {
  return actual[0] > actual[1] ? "H" : actual[0] < actual[1] ? "A" : "D";
}

function predictionFor(bundle: V10PredictionBundle, scoreline: string): Prediction {
  return {
    Match: `${bundle.row.home} vs ${bundle.row.away}`,
    Category: "V10 development label",
    Prediction: scoreline,
    Target_Pts: 20,
  };
}

/** Construct labels only after every candidate prediction has been made. */
export function labelV10Bundle(bundle: V10PredictionBundle): V10LabeledBundle {
  const actual = bundle.row.actual;
  const actualOutcome = outcomeOf(actual);
  const v6Prediction = predictionFor(bundle, bundle.reference.v6.scoreline);
  const v8Prediction = predictionFor(bundle, bundle.reference.scoreline);
  const candidates = bundle.candidates.map((candidate) => {
    const points = pointsFor(predictionFor(bundle, candidate.pick.scoreline), actual);
    if (points !== 0 && points !== 10 && points !== 20) {
      throw new Error(`Unexpected V10 development score ${points} for ${bundle.row.id}.`);
    }
    return {
      weight: candidate.weight,
      points,
      scoreClass: (points / 10) as V10ScoreClass,
      outcomeHit: candidate.pick.outcome === actualOutcome,
    };
  });
  return {
    bundle,
    candidates,
    v6Points: pointsFor(v6Prediction, actual),
    v8Points: pointsFor(v8Prediction, actual),
    v6OutcomeHit: bundle.reference.v6.outcome === actualOutcome,
    v8OutcomeHit: bundle.reference.outcome === actualOutcome,
  };
}

export function makeV10MetaTrainingExamples(
  labeled: readonly V10LabeledBundle[],
): V10MetaTrainingExample[] {
  return labeled.map((item) => {
    if (!item.bundle.context) throw new Error(`V10 context unavailable for ${item.bundle.row.id}.`);
    return {
      context: item.bundle.context,
      scoreClasses: item.candidates.map((candidate) => candidate.scoreClass),
    };
  });
}
