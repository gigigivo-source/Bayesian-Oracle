// Frozen V11 experiment settings. All fitting, threshold selection, and
// assessment uses non-EPL rows only. The EPL archive is opened by a separate
// exam phase after the complete artifact has been frozen and verified.

import {
  V8_ENSEMBLE_WEIGHT,
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_RHO,
} from "./v8Protocol";
import {
  V9_INNER_TRAIN_CUTOFF,
  V9_INNER_VALIDATION_CUTOFF,
  V9_RIDGE_LAMBDA,
} from "./v9Protocol";

export const V11_PROTOCOL_VERSION = "v11-variance-aware-risk-1";
export const V11_TRAINING_LEAGUE_RULE = "league_slug !== eng.1";
export const V11_HOLDOUT_LEAGUE_RULE = "league_slug === eng.1";
export const V11_INNER_TRAIN_CUTOFF = V9_INNER_TRAIN_CUTOFF;
export const V11_THRESHOLD_SELECTION_START = V9_INNER_TRAIN_CUTOFF;
export const V11_THRESHOLD_SELECTION_END = "2021-01-01T00:00:00.000Z";
/** Rolling base-model folds inside threshold selection; earlier rows only. */
export const V11_THRESHOLD_SELECTION_FOLD_CUTOFFS: readonly string[] = Object.freeze([
  "2020-06-01T00:00:00.000Z",
  "2020-12-01T00:00:00.000Z",
]);
export const V11_THRESHOLD_ASSESSMENT_START = V11_THRESHOLD_SELECTION_END;
export const V11_THRESHOLD_ASSESSMENT_END = V9_INNER_VALIDATION_CUTOFF;
export const V11_RIDGE_LAMBDA = V9_RIDGE_LAMBDA;
export const V11_NB_SIZE = V8_NB_SIZE;
export const V11_MAX_GOALS = V8_MAX_GOALS;
export const V11_RHO = V8_RHO;
export const V11_ENSEMBLE_WEIGHT = V8_ENSEMBLE_WEIGHT;

/** The complete pre-registered grid: 0.00, 0.05, ..., 1.00. */
export const V11_THRESHOLD_CANDIDATES: readonly number[] = Object.freeze(
  Array.from({ length: 21 }, (_, index) => Number((index * 0.05).toFixed(2))),
);
export const V11_FALLBACK_THRESHOLD = 1;
export const V11_VARIANCE_METRIC = "total_variation_half_l1" as const;
export const V11_EXACT_NON_INFERIORITY_MARGIN_PP = 0;
export const V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS = 0.5;
export const V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS = 721;
export const V11_EXPECTED_INNER_TRAIN_FIXTURES = 572;
export const V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES = 1205;
export const V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES = 868;
export const V11_SELECTION_CRITERION =
  "on the 2020 non-EPL threshold-selection fold, select the threshold with maximum realized V11 points among valid policies that beat V8 points and satisfy exact-rate non-inferiority; ties choose higher V11 outcome-hit rate, then fewer safety switches, then higher threshold; if no threshold qualifies, freeze tau=1 and use V8 fallback";
export const V11_ASSESSMENT_CRITERION =
  "the threshold selected on the 2020 fold is assessed once on the later 2021 non-EPL fold; assessment is diagnostic only and never selects, rejects, or retunes the threshold; tau=1 fallback is chosen solely when no selection-fold threshold qualifies";
export const V11_SAME_HOLDOUT_CHAMPION_GATE =
  "same-holdout diagnostic only: on the same 721 eligible rows, V11 must beat V8 in points and OHR, exact-hit rate must be non-inferior to V8 within the frozen margin, and paired V11-minus-V8 points must have mean at least 0.50 with a 95% CI excluding zero in V11's favor; otherwise champion=false and the result remains diagnostic only";

export interface V11FrozenProtocol {
  architecture: string;
  trainingData: "non-EPL only";
  thresholdSelectionData: "2020 non-EPL rolling folds; each base fit uses earlier rows only";
  thresholdSelectionFoldCutoffs: readonly string[];
  thresholdAssessmentData: "2021-01-01 through 2021-05-31 non-EPL rows; one-time diagnostic assessment only, never a tuning or fallback set";
  expectedFoldFixtures: {
    innerTrain: typeof V11_EXPECTED_INNER_TRAIN_FIXTURES;
    thresholdSelection: typeof V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES;
    thresholdAssessment: typeof V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES;
  };
  expectedSameHoldoutEligibleRows: typeof V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS;
  varianceMetric: typeof V11_VARIANCE_METRIC;
  varianceDefinition: "0.5 * sum_over_H_D_A(abs(V6_probability - ML_probability)) after normalization";
  safetyPolicy: "argmax_over_H_D_A(min(V6_probability, ML_probability)); modal ensemble-grid cell in that outcome";
  lowVariancePolicy: "existing V8 prediction unchanged";
  switchingRule: "use safety policy when variance > tau; otherwise use V8";
  thresholdCandidates: readonly number[];
  fallbackThreshold: number;
  ensembleWeight: number;
  exactNonInferiorityMarginPP: number;
  sameHoldoutMassiveMeanPoints: number;
  ridgeLambda: number;
  nbSize: number;
  maxGoals: number;
  rho: number;
  selectionCriterion: string;
  assessmentCriterion: string;
  finalFit: string;
  finalExamScoring: string;
  sameHoldoutChampionGate: string;
}

/** Machine-readable statement fixed before V11 training or any V11 EPL read. */
export const V11_FROZEN_PROTOCOL: V11FrozenProtocol = {
  architecture: "V11 variance-aware risk model: TV disagreement switches between V8 and consensus-outcome safety predictions",
  trainingData: "non-EPL only",
  thresholdSelectionData: "2020 non-EPL rolling folds; each base fit uses earlier rows only",
  thresholdSelectionFoldCutoffs: V11_THRESHOLD_SELECTION_FOLD_CUTOFFS,
  thresholdAssessmentData: "2021-01-01 through 2021-05-31 non-EPL rows; one-time diagnostic assessment only, never a tuning or fallback set",
  expectedFoldFixtures: {
    innerTrain: V11_EXPECTED_INNER_TRAIN_FIXTURES,
    thresholdSelection: V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES,
    thresholdAssessment: V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES,
  },
  expectedSameHoldoutEligibleRows: V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS,
  varianceMetric: V11_VARIANCE_METRIC,
  varianceDefinition: "0.5 * sum_over_H_D_A(abs(V6_probability - ML_probability)) after normalization",
  safetyPolicy: "argmax_over_H_D_A(min(V6_probability, ML_probability)); modal ensemble-grid cell in that outcome",
  lowVariancePolicy: "existing V8 prediction unchanged",
  switchingRule: "use safety policy when variance > tau; otherwise use V8",
  thresholdCandidates: V11_THRESHOLD_CANDIDATES,
  fallbackThreshold: V11_FALLBACK_THRESHOLD,
  ensembleWeight: V11_ENSEMBLE_WEIGHT,
  exactNonInferiorityMarginPP: V11_EXACT_NON_INFERIORITY_MARGIN_PP,
  sameHoldoutMassiveMeanPoints: V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
  ridgeLambda: V11_RIDGE_LAMBDA,
  nbSize: V11_NB_SIZE,
  maxGoals: V11_MAX_GOALS,
  rho: V11_RHO,
  selectionCriterion: V11_SELECTION_CRITERION,
  assessmentCriterion: V11_ASSESSMENT_CRITERION,
  finalFit: "after threshold selection and the one-time non-EPL assessment, refit the NB base model on all eligible non-EPL rows; freeze the complete pipeline before any V11 EPL read",
  finalExamScoring: "V6, V8, and V11 on identical 2021-22/2022-23 rows; 20 exact / 10 outcome-only / 0 miss; same-holdout diagnostic only",
  sameHoldoutChampionGate: V11_SAME_HOLDOUT_CHAMPION_GATE,
};
