// Frozen V10 experiment settings. No EPL row is an input to model fitting,
// meta-model selection, guardrail selection, or fallback selection.

import {
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_RHO,
} from "./v8Protocol";
import {
  V9_INNER_TRAIN_CUTOFF,
  V9_INNER_VALIDATION_CUTOFF,
  V9_RIDGE_LAMBDA,
} from "./v9Protocol";

export const V10_PROTOCOL_VERSION = "v10-dynamic-context-aware-2";
export const V10_TRAINING_LEAGUE_RULE = "league_slug !== eng.1";
export const V10_HOLDOUT_LEAGUE_RULE = "league_slug === eng.1";
export const V10_INNER_TRAIN_CUTOFF = V9_INNER_TRAIN_CUTOFF;
export const V10_META_TRAIN_START = V9_INNER_TRAIN_CUTOFF;
/** Meta-train is [2020-01-01, 2021-01-01); meta-validation is [2021-01-01, 2021-06-01). */
export const V10_META_TRAIN_END = "2021-01-01T00:00:00.000Z";
/** Rolling base-model folds inside meta-train; each fold uses only earlier rows. */
export const V10_META_TRAIN_FOLD_CUTOFFS: readonly string[] = Object.freeze([
  "2020-06-01T00:00:00.000Z",
  "2020-12-01T00:00:00.000Z",
]);
export const V10_META_VALIDATION_START = V10_META_TRAIN_END;
export const V10_META_VALIDATION_END = V9_INNER_VALIDATION_CUTOFF;
export const V10_RIDGE_LAMBDA = V9_RIDGE_LAMBDA;
export const V10_NB_SIZE = V8_NB_SIZE;
export const V10_MAX_GOALS = V8_MAX_GOALS;
export const V10_RHO = V8_RHO;

/** A coarse grid keeps the multi-output logistic models identifiable. */
export const V10_WEIGHT_CANDIDATES: readonly number[] = Object.freeze(
  Array.from({ length: 11 }, (_, index) => Number((index / 10).toFixed(1))),
);
export const V10_L2_CANDIDATES: readonly number[] = Object.freeze([0.1, 1, 10]);
export const V10_FALLBACK_V6_WEIGHT = 0.5;
// Zero is deliberate: no predicted exact-score sacrifice is tolerated. This
// margin was fixed before V10 training and was not derived from an EPL result.
export const V10_EXACT_NON_INFERIORITY_MARGIN_PP = 0;
// Operational definition of the user's same-holdout "massive" exception.
export const V10_SAME_HOLDOUT_MASSIVE_MEAN_POINTS = 0.5;
export const V10_SELECTION_CRITERION =
  "on non-EPL meta-validation, select the converged L2 candidate with maximum realized V10 points among policies that beat V8 points and satisfy exact-rate non-inferiority; exact ties choose stronger regularization; if none qualifies, disable the meta-model and use V8 fallback";
export const V10_INDEPENDENT_CHAMPION_GATE =
  "independent exam only: V10 must beat V6 and V8 on identical rows in points and OHR, both paired point intervals must exclude zero in favor of V10, and V10 exact rate must be non-inferior to V8 within the frozen margin";
export const V10_SAME_HOLDOUT_CHAMPION_GATE =
  "same-holdout diagnostic exception only: the independent gate must pass and paired V10-minus-V8 mean points must be at least 0.50 with its 95% CI excluding zero; otherwise champion=false and the result remains a diagnostic";

export interface V10FrozenProtocol {
  architecture: string;
  trainingData: "non-EPL only";
  metaTrainingData: "rolling non-EPL folds within 2020-01-01 through 2020-12-31; each base fit uses earlier folds only";
  metaTrainFoldCutoffs: readonly string[];
  metaValidationData: "2021-01-01 through 2021-05-31 non-EPL validation rows";
  finalExam: "2023-24 independent archive if validated; otherwise the 2021-22/2022-23 same-holdout diagnostic";
  features: "six causal context features derived from pre-match xG, decision market, and out-of-sample base predictions; no result or closing odds";
  outcomeProbability: "fixture-specific V6-weighted average of V6 blended and NB blended 1X2 distributions; H/D/A lock";
  exactScoreProbability: "same fixture-specific weight applied to normalized model-only V6/NB scoreline grids; modal cell in locked outcome";
  correctScoreMarket: "absent; not inferred from 1X2";
  ridgeLambda: number;
  weightCandidates: readonly number[];
  l2Candidates: readonly number[];
  exactNonInferiorityMarginPP: number;
  fallbackV6Weight: number;
  innerTrainCutoff: string;
  metaTrainEnd: string;
  metaValidationEnd: string;
  nbSize: number;
  maxGoals: number;
  rho: number;
  selectionCriterion: string;
  finalFit: string;
  finalExamScoring: string;
  independentChampionGate: string;
  sameHoldoutChampionGate: string;
}

/** Machine-readable statement fixed before V10 training or any EPL read. */
export const V10_FROZEN_PROTOCOL: V10FrozenProtocol = {
  architecture: "V10 dynamic context-aware ensemble: multinomial logistic 0/10/20 point-value meta-model with exact-score non-inferiority guardrail and V8 fallback",
  trainingData: "non-EPL only",
  metaTrainingData: "rolling non-EPL folds within 2020-01-01 through 2020-12-31; each base fit uses earlier folds only",
  metaTrainFoldCutoffs: V10_META_TRAIN_FOLD_CUTOFFS,
  metaValidationData: "2021-01-01 through 2021-05-31 non-EPL validation rows",
  finalExam: "2023-24 independent archive if validated; otherwise the 2021-22/2022-23 same-holdout diagnostic",
  features: "six causal context features derived from pre-match xG, decision market, and out-of-sample base predictions; no result or closing odds",
  outcomeProbability: "fixture-specific V6-weighted average of V6 blended and NB blended 1X2 distributions; H/D/A lock",
  exactScoreProbability: "same fixture-specific weight applied to normalized model-only V6/NB scoreline grids; modal cell in locked outcome",
  correctScoreMarket: "absent; not inferred from 1X2",
  ridgeLambda: V10_RIDGE_LAMBDA,
  weightCandidates: V10_WEIGHT_CANDIDATES,
  l2Candidates: V10_L2_CANDIDATES,
  exactNonInferiorityMarginPP: V10_EXACT_NON_INFERIORITY_MARGIN_PP,
  fallbackV6Weight: V10_FALLBACK_V6_WEIGHT,
  innerTrainCutoff: V10_INNER_TRAIN_CUTOFF,
  metaTrainEnd: V10_META_TRAIN_END,
  metaValidationEnd: V10_META_VALIDATION_END,
  nbSize: V10_NB_SIZE,
  maxGoals: V10_MAX_GOALS,
  rho: V10_RHO,
  selectionCriterion: V10_SELECTION_CRITERION,
  finalFit: "after meta-model selection and freezing, refit the NB base model on all eligible non-EPL rows with ridge 10; freeze the complete pipeline before any EPL read",
  finalExamScoring: "V6, V8, and V10 on identical holdout rows; 20 exact / 10 outcome-only / 0 miss; V10 weight selection never reads actual results",
  independentChampionGate: V10_INDEPENDENT_CHAMPION_GATE,
  sameHoldoutChampionGate: V10_SAME_HOLDOUT_CHAMPION_GATE,
};
