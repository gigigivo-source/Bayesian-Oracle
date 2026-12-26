// Frozen V8 experiment settings. Evaluation-specific changes require a new arm.

export const V8_PROTOCOL_VERSION = "v8-no-cheat-1";
export const V8_TRAINING_LEAGUE_RULE = "league_slug !== eng.1";
export const V8_HOLDOUT_LEAGUE_RULE = "league_slug === eng.1";
export const V8_INNER_TRAIN_CUTOFF = "2020-01-01T00:00:00.000Z";
export const V8_INNER_VALIDATION_CUTOFF = "2021-06-01T00:00:00.000Z";
export const V8_RIDGE_CANDIDATES = [1, 10, 100] as const;
export const V8_ENSEMBLE_WEIGHT = 0.5;
export const V8_NB_SIZE = 6;
export const V8_MAX_GOALS = 10;
export const V8_RHO = -0.1;
export const V8_BASELINE_POINTS = 4400;
export const V8_BASELINE_OHR_PERCENT = 50.42;

export interface V8FrozenProtocol {
  architecture: string;
  trainingData: "non-EPL only";
  tuningData: "non-EPL chronological train/validation only";
  finalExam: "completely fresh, unseen, later EPL archive";
  features: "existing causal point-in-time extractor; no result or closing odds";
  outcomeProbability: "50/50 average of V6 blended and NB blended 1X2 distributions; H/D/A lock";
  exactScoreProbability: "50/50 average of normalized model-only V6/NB scoreline grids; modal cell in locked outcome";
  correctScoreMarket: "absent; not inferred from 1X2";
  ridgeCandidates: readonly number[];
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

/** Machine-readable statement frozen before either training or holdout scoring. */
export const V8_FROZEN_PROTOCOL: V8FrozenProtocol = {
  architecture: "V8 50/50 ensemble: regularized NB2 goal-count model and V6 hybrid",
  trainingData: "non-EPL only",
  tuningData: "non-EPL chronological train/validation only",
  finalExam: "completely fresh, unseen, later EPL archive",
  features: "existing causal point-in-time extractor; no result or closing odds",
  outcomeProbability: "50/50 average of V6 blended and NB blended 1X2 distributions; H/D/A lock",
  exactScoreProbability: "50/50 average of normalized model-only V6/NB scoreline grids; modal cell in locked outcome",
  correctScoreMarket: "absent; not inferred from 1X2",
  ridgeCandidates: V8_RIDGE_CANDIDATES,
  innerTrainCutoff: V8_INNER_TRAIN_CUTOFF,
  innerValidationCutoff: V8_INNER_VALIDATION_CUTOFF,
  nbSize: V8_NB_SIZE,
  maxGoals: V8_MAX_GOALS,
  rho: V8_RHO,
  selectionCriterion: "maximum inner-validation paired points mean (V8 minus V6), then stronger ridge on exact tie",
  finalFit: "selected ridge on all non-EPL rows in the frozen inner train + validation window",
  finalExamScoring: "V6 and V8 on identical fresh EPL rows; 20 exact / 10 outcome-only / 0 miss",
  championGate: "fresh exam only; V8 total points > 4400, OHR > 50.42%, and positive paired V8-minus-V6 improvement; champion additionally requires a like-for-like 722-row comparison; no claim of statistical significance or overfitting resistance without uncertainty analysis",
};
