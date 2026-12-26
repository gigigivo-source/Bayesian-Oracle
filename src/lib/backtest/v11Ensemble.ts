// V11 variance-aware risk policy.
//
// Prediction bundles are built exclusively from pre-match inputs. In particular,
// createV11PredictionBundle never reads row.actual. Actual results are read only
// by the replay module after a threshold has selected the branch.

import {
  dixonColesGrid,
  dixonColesTau,
} from "../data/dixonColes";
import { negBinomPmf } from "../engine/stats";
import type { V6Outcome } from "../v6-predictor";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  predictV8Ensemble,
  V8_CATEGORY,
  type V8Pick,
} from "./v8Ensemble";
import type { V9ReplayRow } from "./v9Replay";
import {
  V11_FALLBACK_THRESHOLD,
  V11_ENSEMBLE_WEIGHT,
} from "./v11Protocol";

export const V11_CATEGORY = "V11: VARIANCE-AWARE RISK MODEL";
export const V11_OUTCOMES: readonly V6Outcome[] = ["H", "D", "A"];

export type V11Distribution = Record<V6Outcome, number>;

export interface V11ScoreCell {
  homeGoals: number;
  awayGoals: number;
  probability: number;
}

export interface V11Consensus {
  outcome: V6Outcome;
  probabilities: V11Distribution;
}

export interface V11PredictionBundle {
  row: V9ReplayRow;
  /** The actual V8 pick, computed with the same fold-specific base model. */
  reference: V8Pick;
  /** Normalized 50/50 model-only scoreline grid used by V8. */
  ensembleGrid: readonly V11ScoreCell[];
  v6OutcomeProbabilities: V11Distribution;
  mlOutcomeProbabilities: V11Distribution;
  ensembleOutcomeProbabilities: V11Distribution;
  consensusOutcomeProbabilities: V11Distribution;
  consensusOutcome: V6Outcome;
  varianceScore: number;
  safetyPick: V8Pick;
}

export interface V11Pick extends V8Pick {
  varianceScore: number;
  threshold: number;
  usedSafety: boolean;
  usedFallback: boolean;
  fallbackReason: string | null;
  consensusOutcome: V6Outcome;
}

export interface V11Selection {
  pick: V11Pick;
  threshold: number;
  varianceScore: number;
  usedSafety: boolean;
  usedFallback: boolean;
  fallbackReason: string | null;
  consensusOutcome: V6Outcome;
}

function normalizeDistribution(input: V11Distribution): V11Distribution | null {
  const values = V11_OUTCOMES.map((outcome) => input[outcome]);
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  const normalized = Object.fromEntries(
    V11_OUTCOMES.map((outcome, index) => [outcome, (values[index] ?? 0) / total]),
  ) as unknown as V11Distribution;
  return normalized;
}

/** Half-L1 distance between two normalized H/D/A distributions. */
export function calculateV11Variance(
  v6: V11Distribution,
  ml: V11Distribution,
): number | null {
  const left = normalizeDistribution(v6);
  const right = normalizeDistribution(ml);
  if (!left || !right) return null;
  const variance = 0.5 * V11_OUTCOMES.reduce((sum, outcome) =>
    sum + Math.abs(left[outcome] - right[outcome]), 0);
  return Number.isFinite(variance) && variance >= 0 && variance <= 1 ? variance : null;
}

/** Conservative consensus outcome using the lower envelope of the two models. */
export function selectV11ConsensusOutcome(
  v6: V11Distribution,
  ml: V11Distribution,
): V11Consensus | null {
  const left = normalizeDistribution(v6);
  const right = normalizeDistribution(ml);
  if (!left || !right) return null;
  const probabilities = Object.fromEntries(
    V11_OUTCOMES.map((outcome) => [outcome, Math.min(left[outcome], right[outcome])]),
  ) as unknown as V11Distribution;
  const best = Math.max(...V11_OUTCOMES.map((outcome) => probabilities[outcome]));
  const outcome = V11_OUTCOMES.find((candidate) =>
    Math.abs(probabilities[candidate] - best) <= 1e-12);
  return outcome ? { outcome, probabilities } : null;
}

function outcomeOf(homeGoals: number, awayGoals: number): V6Outcome {
  return homeGoals > awayGoals ? "H" : homeGoals < awayGoals ? "A" : "D";
}

function modalCompare(left: V11ScoreCell, right: V11ScoreCell): number {
  const probabilityDifference = right.probability - left.probability;
  if (Math.abs(probabilityDifference) > 1e-12) return probabilityDifference;
  const totalDifference = left.homeGoals + left.awayGoals - (right.homeGoals + right.awayGoals);
  if (totalDifference !== 0) return totalDifference;
  return left.homeGoals - right.homeGoals || left.awayGoals - right.awayGoals;
}

function nbGrid(
  homeMean: number,
  awayMean: number,
  homeSize: number,
  awaySize: number,
  rho: number,
  maxGoals: number,
): V11ScoreCell[] | null {
  const cells: V11ScoreCell[] = [];
  let normalizer = 0;
  for (let homeGoals = 0; homeGoals <= maxGoals; homeGoals += 1) {
    for (let awayGoals = 0; awayGoals <= maxGoals; awayGoals += 1) {
      const tau = dixonColesTau(homeGoals, awayGoals, homeMean, awayMean, rho);
      const raw = negBinomPmf(homeGoals, homeMean, homeSize) *
        negBinomPmf(awayGoals, awayMean, awaySize) * tau;
      if (!Number.isFinite(raw) || raw < 0) return null;
      normalizer += raw;
      cells.push({ homeGoals, awayGoals, probability: raw });
    }
  }
  if (!Number.isFinite(normalizer) || normalizer <= 0) return null;
  for (const cell of cells) cell.probability /= normalizer;
  return cells;
}

function cellKey(cell: V11ScoreCell): string {
  return `${cell.homeGoals}:${cell.awayGoals}`;
}

function normalizedEnsembleGrid(
  v6Grid: readonly V11ScoreCell[],
  mlGrid: readonly V11ScoreCell[],
): V11ScoreCell[] | null {
  const cells = new Map<string, V11ScoreCell>();
  for (const cell of v6Grid) cells.set(cellKey(cell), { ...cell });
  for (const cell of mlGrid) {
    const existing = cells.get(cellKey(cell));
    if (!existing) return null;
    existing.probability = V11_ENSEMBLE_WEIGHT * existing.probability +
      (1 - V11_ENSEMBLE_WEIGHT) * cell.probability;
  }
  const result = [...cells.values()];
  const total = result.reduce((sum, cell) => sum + cell.probability, 0);
  if (!Number.isFinite(total) || total <= 0 || result.length !== v6Grid.length) return null;
  for (const cell of result) cell.probability /= total;
  return result;
}

function blendedOutcome(
  v6: V11Distribution,
  ml: V11Distribution,
): V11Distribution {
  return Object.fromEntries(V11_OUTCOMES.map((outcome) => [outcome,
    V11_ENSEMBLE_WEIGHT * v6[outcome] + (1 - V11_ENSEMBLE_WEIGHT) * ml[outcome]])) as unknown as V11Distribution;
}

function modelOutcomeFromGrid(grid: readonly V11ScoreCell[]): V11Distribution {
  const result: V11Distribution = { H: 0, D: 0, A: 0 };
  for (const cell of grid) result[outcomeOf(cell.homeGoals, cell.awayGoals)] += cell.probability;
  return result;
}

function safetyPickFromCell(
  reference: V8Pick,
  cell: V11ScoreCell,
  outcome: V6Outcome,
  ensembleOutcome: V11Distribution,
  grid: readonly V11ScoreCell[],
): V8Pick {
  return {
    ...reference,
    scoreline: `${cell.homeGoals}-${cell.awayGoals}`,
    outcome,
    exactProbability: cell.probability,
    outcomeProbability: ensembleOutcome[outcome],
    expectedPoints: 10 * ensembleOutcome[outcome] + 10 * cell.probability,
    ensembleOutcomeProbabilities: { ...ensembleOutcome },
    modelEnsembleOutcomeProbabilities: modelOutcomeFromGrid(grid),
  };
}

/**
 * Build all V11 inputs without reading actual results. The reference is always
 * the real V8 prediction; the safety pick uses the same normalized V8 grid.
 */
export function createV11PredictionBundle(
  row: V9ReplayRow,
  baseModel: ConstitutionGuardedModel,
): V11PredictionBundle {
  const input = {
    homeXg: row.homeXg,
    awayXg: row.awayXg,
    features: row.features.values,
    market: row.market.odds,
  };
  const reference = predictV8Ensemble(baseModel, input);
  if (!reference) throw new Error(`V8 reference prediction unavailable for ${row.id}.`);
  const v6 = normalizeDistribution(reference.v6.blendedOutcomeProbabilities);
  const ml = normalizeDistribution(reference.ml.blendedOutcomeProbabilities);
  const varianceScore = v6 && ml ? calculateV11Variance(v6, ml) : null;
  const consensus = v6 && ml ? selectV11ConsensusOutcome(v6, ml) : null;
  if (!v6 || !ml || varianceScore === null || !consensus) {
    throw new Error(`V11 causal distributions unavailable for ${row.id}.`);
  }

  const v6Grid = dixonColesGrid(
    row.homeXg,
    row.awayXg,
    baseModel.rho,
    baseModel.maxGoals,
  ).cells.map((cell) => ({
    homeGoals: cell.homeGoals,
    awayGoals: cell.awayGoals,
    probability: cell.probability,
  }));
  const mlGrid = nbGrid(
    reference.ml.homeMean,
    reference.ml.awayMean,
    baseModel.home.size,
    baseModel.away.size,
    baseModel.rho,
    baseModel.maxGoals,
  );
  if (!mlGrid) throw new Error(`V11 ML scoreline grid unavailable for ${row.id}.`);
  const ensembleGrid = normalizedEnsembleGrid(v6Grid, mlGrid);
  if (!ensembleGrid) throw new Error(`V11 ensemble scoreline grid unavailable for ${row.id}.`);
  const ensembleOutcome = blendedOutcome(v6, ml);
  const safetyCell = ensembleGrid
    .filter((cell) => outcomeOf(cell.homeGoals, cell.awayGoals) === consensus.outcome)
    .sort(modalCompare)[0];
  if (!safetyCell) throw new Error(`V11 safety cell unavailable for ${row.id}.`);
  const safetyPick = safetyPickFromCell(
    reference, safetyCell, consensus.outcome, ensembleOutcome, ensembleGrid,
  );
  return {
    row,
    reference,
    ensembleGrid,
    v6OutcomeProbabilities: v6,
    mlOutcomeProbabilities: ml,
    ensembleOutcomeProbabilities: ensembleOutcome,
    consensusOutcomeProbabilities: consensus.probabilities,
    consensusOutcome: consensus.outcome,
    varianceScore,
    safetyPick,
  };
}

function withMetadata(
  pick: V8Pick,
  bundle: V11PredictionBundle,
  threshold: number,
  usedSafety: boolean,
  usedFallback: boolean,
  fallbackReason: string | null,
): V11Pick {
  return {
    ...pick,
    varianceScore: bundle.varianceScore,
    threshold,
    usedSafety,
    usedFallback,
    fallbackReason,
    consensusOutcome: bundle.consensusOutcome,
  };
}

function fallback(
  bundle: V11PredictionBundle,
  reason: string,
): V11Selection {
  return {
    pick: withMetadata(
      bundle.reference, bundle, V11_FALLBACK_THRESHOLD, false, true, reason,
    ),
    threshold: V11_FALLBACK_THRESHOLD,
    varianceScore: bundle.varianceScore,
    usedSafety: false,
    usedFallback: true,
    fallbackReason: reason,
    consensusOutcome: bundle.consensusOutcome,
  };
}

/** Select a branch using only the frozen threshold and pre-match bundle fields. */
export function selectV11Prediction(
  bundle: V11PredictionBundle,
  threshold: number,
  dynamicApproved = true,
): V11Selection {
  // Tau=1 is the pre-registered V8 fallback, not merely another branch cut:
  // even a variance above one cannot activate the safety branch at tau=1.
  if (!dynamicApproved || threshold === V11_FALLBACK_THRESHOLD) {
    return fallback(bundle, dynamicApproved ? "tau_1_v8_fallback" : "v8_fallback");
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`Invalid V11 threshold: ${threshold}.`);
  }
  if (!Number.isFinite(bundle.varianceScore) || bundle.varianceScore < 0 || bundle.varianceScore > 1) {
    throw new Error(`Invalid V11 variance for ${bundle.row.id}: ${bundle.varianceScore}.`);
  }
  const usedSafety = bundle.varianceScore > threshold;
  const pick = usedSafety ? bundle.safetyPick : bundle.reference;
  return {
    pick: withMetadata(pick, bundle, threshold, usedSafety, false, null),
    threshold,
    varianceScore: bundle.varianceScore,
    usedSafety,
    usedFallback: false,
    fallbackReason: null,
    consensusOutcome: bundle.consensusOutcome,
  };
}

/** Category is exported for replay code that constructs V8-compatible rows. */
export { V8_CATEGORY };
