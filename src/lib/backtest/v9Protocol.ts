// Frozen V9 experiment settings. The weight is selected only from non-EPL
// development data; the resulting selection is verified against an artifact
// before the same EPL holdout is scored.

import {
  V8_INNER_TRAIN_CUTOFF,
  V8_INNER_VALIDATION_CUTOFF,
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_RHO,
} from "./v8Protocol";

export const V9_PROTOCOL_VERSION = "v9-optimized-smart-ensemble-1";
export const V9_TRAINING_LEAGUE_RULE = "league_slug !== eng.1";
export const V9_HOLDOUT_LEAGUE_RULE = "league_slug === eng.1";
export const V9_INNER_TRAIN_CUTOFF = V8_INNER_TRAIN_CUTOFF;
export const V9_INNER_VALIDATION_CUTOFF = V8_INNER_VALIDATION_CUTOFF;
// V8 selected ridge 10 using non-EPL validation only. Keeping it fixed makes
// V9 a controlled comparison of the blend weight rather than a new model search.
export const V9_RIDGE_LAMBDA = 10;
export const V9_NB_SIZE = V8_NB_SIZE;
export const V9_MAX_GOALS = V8_MAX_GOALS;
export const V9_RHO = V8_RHO;
export const V9_WEIGHT_STEP = 0.01;
export const V9_WEIGHT_CANDIDATES: readonly number[] = Object.freeze(
  Array.from({ length: 101 }, (_, index) => Number((index * V9_WEIGHT_STEP).toFixed(2))),
);
export const V9_SELECTION_CRITERION =
  "maximum realized 20/10/0 points on non-EPL inner validation; exact ties choose the weight closest to 0.5, then the lower V6 weight";
export const V9_CHAMPION_GATE =
  "same-holdout experimental comparison only: V9 must beat V6 and V8 on identical rows in points and OHR, and both paired V9-minus-comparator 95% point intervals must exclude zero in favor of V9; otherwise champion=false";

export interface V9FrozenProtocol {
  architecture: string;
  trainingData: "non-EPL only";
  tuningData: "non-EPL chronological train/validation only";
  finalExam: "the same supplied fresh EPL holdout used for V8; a same-holdout comparison, not a new independent exam";
  features: "existing causal point-in-time extractor; no result or closing odds";
  outcomeProbability: "V6-weighted average of V6 blended and NB blended 1X2 distributions; H/D/A lock";
  exactScoreProbability: "V6-weighted average of normalized model-only V6/NB scoreline grids; modal cell in locked outcome";
  correctScoreMarket: "absent; not inferred from 1X2";
  ridgeLambda: number;
  ridgeSelectionBasis: string;
  v6WeightCandidates: readonly number[];
  innerTrainCutoff: string;
  innerValidationCutoff: string;
  nbSize: number;
  maxGoals: number;
  rho: number;
  selectionCriterion: string;
  finalFit: string;
  finalExamScoring: string;
  championGate: string;
}

/** Machine-readable statement fixed before weight selection or holdout scoring. */
export const V9_FROZEN_PROTOCOL: V9FrozenProtocol = {
  architecture: "V9 optimized smart ensemble: V6 hybrid and regularized NB2 goal-count model with a non-EPL-selected blend weight",
  trainingData: "non-EPL only",
  tuningData: "non-EPL chronological train/validation only",
  finalExam: "the same supplied fresh EPL holdout used for V8; a same-holdout comparison, not a new independent exam",
  features: "existing causal point-in-time extractor; no result or closing odds",
  outcomeProbability: "V6-weighted average of V6 blended and NB blended 1X2 distributions; H/D/A lock",
  exactScoreProbability: "V6-weighted average of normalized model-only V6/NB scoreline grids; modal cell in locked outcome",
  correctScoreMarket: "absent; not inferred from 1X2",
  ridgeLambda: V9_RIDGE_LAMBDA,
  ridgeSelectionBasis: "inherited from V8's non-EPL ridge selection (ridge 10); not tuned on EPL",
  v6WeightCandidates: V9_WEIGHT_CANDIDATES,
  innerTrainCutoff: V9_INNER_TRAIN_CUTOFF,
  innerValidationCutoff: V9_INNER_VALIDATION_CUTOFF,
  nbSize: V9_NB_SIZE,
  maxGoals: V9_MAX_GOALS,
  rho: V9_RHO,
  selectionCriterion: V9_SELECTION_CRITERION,
  finalFit: "fixed selected ridge on all eligible non-EPL inner train + validation rows; selected weight remains frozen",
  finalExamScoring: "V6, V8 (V6 weight 0.5), and V9 on identical fresh EPL rows; 20 exact / 10 outcome-only / 0 miss",
  championGate: V9_CHAMPION_GATE,
};
