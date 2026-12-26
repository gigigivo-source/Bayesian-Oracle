// V9 — optimized smart ensemble with an explicitly supplied V6 weight.
//
// The weight is a protocol input, never a value inferred from a fixture result.
// As in V8, outcome probabilities and exact-score grids are separate objects:
//   1. Blend V6's blended 1X2 distribution and the NB model's blended 1X2
//      distribution, then lock H/D/A.
//   2. Blend only the model-only V6/NB scoreline grids, then choose the modal
//      cell inside the locked outcome.
// No Correct Score market is inferred from 1X2 odds.

import {
  dixonColesGrid,
  dixonColesTau,
} from "../data/dixonColes";
import { negBinomPmf } from "../engine/stats";
import {
  pickV6Hybrid,
  type V6MarketInput,
  type V6Outcome,
  type V6Pick,
} from "../v6-predictor";
import {
  predictConstitutionGuarded,
  type ConstitutionGuardedModel,
  type ConstitutionGuardedPick,
} from "./constitutionGuardedModel";

export const V9_CATEGORY = "V9: OPTIMIZED SMART ENSEMBLE";

export interface V9PredictionInput {
  homeXg: number;
  awayXg: number;
  features: readonly number[];
  market: V6MarketInput;
}

export interface V9Pick {
  scoreline: string;
  outcome: V6Outcome;
  /** Probability from the weighted model-only scoreline grids. */
  exactProbability: number;
  /** Probability from the weighted blended 1X2 distributions. */
  outcomeProbability: number;
  /** Model-estimated diagnostic, not realized replay points. */
  expectedPoints: number;
  /** Weight assigned to V6; the NB model receives 1 - v6Weight. */
  v6Weight: number;
  mlWeight: number;
  homeMean: number;
  awayMean: number;
  rho: number;
  v6: V6Pick;
  ml: ConstitutionGuardedPick;
  v6BlendedOutcomeProbabilities: Record<V6Outcome, number>;
  mlBlendedOutcomeProbabilities: Record<V6Outcome, number>;
  ensembleOutcomeProbabilities: Record<V6Outcome, number>;
  modelEnsembleOutcomeProbabilities: Record<V6Outcome, number>;
}

interface ScoreCell {
  homeGoals: number;
  awayGoals: number;
  probability: number;
}

function outcomeOf(homeGoals: number, awayGoals: number): V6Outcome {
  return homeGoals > awayGoals ? "H" : homeGoals < awayGoals ? "A" : "D";
}

function modalCompare(left: ScoreCell, right: ScoreCell): number {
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
): ScoreCell[] | null {
  const cells: ScoreCell[] = [];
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

function cellKey(cell: ScoreCell): string {
  return `${cell.homeGoals}:${cell.awayGoals}`;
}

function normalizedEnsembleGrid(
  v6Grid: readonly ScoreCell[],
  mlGrid: readonly ScoreCell[],
  v6Weight: number,
): ScoreCell[] | null {
  const cells = new Map<string, ScoreCell>();
  for (const cell of v6Grid) cells.set(cellKey(cell), { ...cell });
  for (const cell of mlGrid) {
    const existing = cells.get(cellKey(cell));
    if (!existing) return null;
    existing.probability =
      v6Weight * existing.probability + (1 - v6Weight) * cell.probability;
  }
  const result = [...cells.values()];
  const total = result.reduce((sum, cell) => sum + cell.probability, 0);
  if (!Number.isFinite(total) || total <= 0 || result.length !== v6Grid.length) return null;
  for (const cell of result) cell.probability /= total;
  return result;
}

/**
 * Predict V9 without receiving or reading an actual score. The caller supplies
 * the already-frozen V6 weight; invalid weights fail closed.
 */
export function predictV9Ensemble(
  model: ConstitutionGuardedModel,
  input: V9PredictionInput,
  v6Weight: number,
): V9Pick | null {
  if (!Number.isFinite(v6Weight) || v6Weight < 0 || v6Weight > 1) return null;
  const v6 = pickV6Hybrid(input.homeXg, input.awayXg, input.market, model.rho, model.maxGoals);
  const ml = predictConstitutionGuarded(model, input.features, input.market);
  if (!v6 || !ml) return null;

  const v6Grid: ScoreCell[] = dixonColesGrid(
    input.homeXg,
    input.awayXg,
    model.rho,
    model.maxGoals,
  ).cells.map((cell) => ({
    homeGoals: cell.homeGoals,
    awayGoals: cell.awayGoals,
    probability: cell.probability,
  }));
  const mlGrid = nbGrid(
    ml.homeMean,
    ml.awayMean,
    model.home.size,
    model.away.size,
    model.rho,
    model.maxGoals,
  );
  if (!mlGrid) return null;
  const ensembleGrid = normalizedEnsembleGrid(v6Grid, mlGrid, v6Weight);
  if (!ensembleGrid) return null;

  const ensembleOutcome: Record<V6Outcome, number> = {
    H: v6Weight * v6.blendedOutcomeProbabilities.H + (1 - v6Weight) * ml.blendedOutcomeProbabilities.H,
    D: v6Weight * v6.blendedOutcomeProbabilities.D + (1 - v6Weight) * ml.blendedOutcomeProbabilities.D,
    A: v6Weight * v6.blendedOutcomeProbabilities.A + (1 - v6Weight) * ml.blendedOutcomeProbabilities.A,
  };
  const modelEnsembleOutcome: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
  for (const cell of ensembleGrid) {
    modelEnsembleOutcome[outcomeOf(cell.homeGoals, cell.awayGoals)] += cell.probability;
  }

  const order: readonly V6Outcome[] = ["H", "D", "A"];
  const best = Math.max(...order.map((outcome) => ensembleOutcome[outcome]));
  const outcome = order.find((candidate) => Math.abs(ensembleOutcome[candidate] - best) <= 1e-12);
  if (!outcome) return null;
  const modal = ensembleGrid
    .filter((cell) => outcomeOf(cell.homeGoals, cell.awayGoals) === outcome)
    .sort(modalCompare)[0];
  if (!modal) return null;

  return {
    scoreline: `${modal.homeGoals}-${modal.awayGoals}`,
    outcome,
    exactProbability: modal.probability,
    outcomeProbability: ensembleOutcome[outcome],
    expectedPoints: 10 * ensembleOutcome[outcome] + 10 * modal.probability,
    v6Weight,
    mlWeight: 1 - v6Weight,
    homeMean: ml.homeMean,
    awayMean: ml.awayMean,
    rho: model.rho,
    v6,
    ml,
    v6BlendedOutcomeProbabilities: { ...v6.blendedOutcomeProbabilities },
    mlBlendedOutcomeProbabilities: { ...ml.blendedOutcomeProbabilities },
    ensembleOutcomeProbabilities: { ...ensembleOutcome },
    modelEnsembleOutcomeProbabilities: { ...modelEnsembleOutcome },
  };
}
