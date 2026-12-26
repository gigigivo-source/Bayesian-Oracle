// Experimental Constitution-Guarded count model.
//
// Two small NB2 log-link regressions estimate home and away goals. The only
// learned parameters are an intercept and thirteen ridge-penalised coefficients
// on training-set-standardised features. The dispersion and Dixon-Coles rho are
// fixed experimental settings, not values estimated from the holdout. The
// selector intentionally mirrors V6's 50/50 market lock and within-outcome modal
// scoreline rule, while replacing its Poisson/xG component with this count model.

import {
  DEFAULT_RHO,
  dixonColesTau,
} from "../data/dixonColes";
import { logGamma, negBinomPmf } from "../engine/stats";
import { v6MarketProbabilities, type V6MarketInput, type V6Outcome } from "../v6-predictor";
import { CONSTITUTION_FEATURE_NAMES } from "./constitutionGuardedFeatures";

export const CONSTITUTION_NB_SIZE = 6;
export const CONSTITUTION_MAX_GOALS = 10;
export const CONSTITUTION_RIDGE_LAMBDA = 10;
export const CONSTITUTION_CATEGORY = "CONSTITUTION-GUARDED ML (EXPERIMENTAL)";

export interface ConstitutionTrainingRow {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
}

export interface FeatureScaler {
  mean: number[];
  scale: number[];
}

export interface NbRegression {
  /** Intercept followed by coefficients in CONSTITUTION_FEATURE_NAMES order. */
  coefficients: number[];
  size: number;
  ridgeLambda: number;
  iterations: number;
  converged: boolean;
  objective: number;
}

export interface ConstitutionGuardedModel {
  home: NbRegression;
  away: NbRegression;
  scaler: FeatureScaler;
  featureNames: readonly string[];
  rho: number;
  maxGoals: number;
  trainingFixtures: number;
}

export interface ConstitutionGuardedPick {
  scoreline: string;
  outcome: V6Outcome;
  exactProbability: number;
  homeMean: number;
  awayMean: number;
  modelOutcomeProbability: number;
  marketProbability: number;
  blendedProbability: number;
  modelOutcomeProbabilities: Record<V6Outcome, number>;
  marketOutcomeProbabilities: Record<V6Outcome, number>;
  blendedOutcomeProbabilities: Record<V6Outcome, number>;
  expectedPoints: number;
  rho: number;
  tailProbability: number;
}

export interface ConstitutionModelOptions {
  ridgeLambda?: number;
  nbSize?: number;
  rho?: number;
  maxGoals?: number;
}

function validGoals(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function makeScaler(rows: readonly ConstitutionTrainingRow[]): FeatureScaler {
  const featureCount = CONSTITUTION_FEATURE_NAMES.length;
  if (rows.length === 0) throw new Error("Constitution-Guarded training requires at least one fixture.");
  const mean = Array.from({ length: featureCount }, () => 0);
  for (const row of rows) {
    if (row.features.length !== featureCount || row.features.some((value) => !Number.isFinite(value))) {
      throw new Error("Constitution-Guarded training features have an invalid shape or value.");
    }
    row.features.forEach((value, index) => { mean[index] = (mean[index] ?? 0) + value; });
  }
  for (let index = 0; index < featureCount; index += 1) mean[index] = (mean[index] ?? 0) / rows.length;
  const scale = Array.from({ length: featureCount }, () => 1);
  for (let index = 0; index < featureCount; index += 1) {
    const sumSquares = rows.reduce((sum, row) => sum + (row.features[index] - (mean[index] ?? 0)) ** 2, 0);
    const standardDeviation = Math.sqrt(sumSquares / Math.max(1, rows.length - 1));
    scale[index] = Number.isFinite(standardDeviation) && standardDeviation > 1e-8 ? standardDeviation : 1;
  }
  return { mean, scale };
}

function standardize(features: readonly number[], scaler: FeatureScaler): number[] {
  return features.map((value, index) => (value - (scaler.mean[index] ?? 0)) / (scaler.scale[index] ?? 1));
}

function logNbPmf(goals: number, mean: number, size: number): number {
  if (!Number.isFinite(mean) || mean <= 0 || !finitePositive(size)) return Number.NEGATIVE_INFINITY;
  return logGamma(goals + size) - logGamma(size) - logGamma(goals + 1) +
    size * (Math.log(size) - Math.log(size + mean)) +
    goals * (Math.log(mean) - Math.log(size + mean));
}

function objective(
  coefficients: readonly number[],
  design: readonly (readonly number[])[],
  goals: readonly number[],
  size: number,
  ridgeLambda: number,
): number {
  let value = 0;
  for (let row = 0; row < design.length; row += 1) {
    const x = design[row]!;
    // The intercept is coefficients[0], while x contains only features.
    const linear = coefficients[0]! + x.reduce((sum, feature, index) => sum + feature * (coefficients[index + 1] ?? 0), 0);
    const mean = Math.exp(linear);
    if (!Number.isFinite(mean) || mean <= 0) return Number.POSITIVE_INFINITY;
    value -= logNbPmf(goals[row]!, mean, size);
  }
  for (let index = 1; index < coefficients.length; index += 1) {
    value += 0.5 * ridgeLambda * (coefficients[index] ?? 0) ** 2;
  }
  return value;
}

/** Solve a small dense system with partial pivoting; no external BLAS is needed. */
function solveLinearSystem(matrix: readonly (readonly number[])[], vector: readonly number[]): number[] | null {
  const n = vector.length;
  const augmented = matrix.map((row, index) => [...row, vector[index] ?? 0]);
  for (let column = 0; column < n; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < n; row += 1) {
      if (Math.abs(augmented[row]?.[column] ?? 0) > Math.abs(augmented[pivot]?.[column] ?? 0)) pivot = row;
    }
    if (Math.abs(augmented[pivot]?.[column] ?? 0) < 1e-10) return null;
    [augmented[column], augmented[pivot]] = [augmented[pivot]!, augmented[column]!];
    const pivotValue = augmented[column]?.[column] ?? 0;
    for (let row = column + 1; row < n; row += 1) {
      const factor = (augmented[row]?.[column] ?? 0) / pivotValue;
      if (factor === 0) continue;
      for (let k = column; k <= n; k += 1) {
        augmented[row]![k] = (augmented[row]?.[k] ?? 0) - factor * (augmented[column]?.[k] ?? 0);
      }
    }
  }
  const result = Array.from({ length: n }, () => 0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let value = augmented[row]?.[n] ?? 0;
    for (let column = row + 1; column < n; column += 1) value -= (augmented[row]?.[column] ?? 0) * (result[column] ?? 0);
    const diagonal = augmented[row]?.[row] ?? 0;
    if (Math.abs(diagonal) < 1e-10) return null;
    result[row] = value / diagonal;
  }
  return result.every((value) => Number.isFinite(value)) ? result : null;
}

/**
 * Fit one NB2 regression by damped Newton/IRLS updates. The ridge penalty is
 * applied to standardized slopes, never to the intercept. All scaling and all
 * likelihood contributions come from the supplied training rows only.
 */
export function fitRegularizedNegativeBinomial(
  features: readonly (readonly number[])[],
  goals: readonly number[],
  scaler: FeatureScaler,
  options: { ridgeLambda?: number; size?: number; maxIterations?: number } = {},
): NbRegression {
  const ridgeLambda = options.ridgeLambda ?? CONSTITUTION_RIDGE_LAMBDA;
  const size = options.size ?? CONSTITUTION_NB_SIZE;
  const maxIterations = options.maxIterations ?? 100;
  if (features.length !== goals.length || features.length === 0 ||
      !finitePositive(ridgeLambda) || !finitePositive(size) ||
      goals.some((goal) => !validGoals(goal)) ||
      features.some((row) => row.length !== CONSTITUTION_FEATURE_NAMES.length)) {
    throw new Error("Invalid negative-binomial training input.");
  }
  const design = features.map((row) => standardize(row, scaler));
  const p = design[0]!.length + 1;
  const meanGoal = goals.reduce((sum, goal) => sum + goal, 0) / goals.length;
  const coefficients = Array.from({ length: p }, (_, index) => index === 0 ? Math.log(Math.max(meanGoal, 0.05)) : 0);
  let currentObjective = objective(coefficients, design, goals, size, ridgeLambda);
  let converged = false;
  let iterations = 0;

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    iterations = iteration + 1;
    const gradient = Array.from({ length: p }, () => 0);
    const hessian = Array.from({ length: p }, () => Array.from({ length: p }, () => 0));
    for (let row = 0; row < design.length; row += 1) {
      const x = design[row]!;
      const linear = coefficients[0]! + x.reduce((sum, feature, index) => sum + feature * (coefficients[index + 1] ?? 0), 0);
      if (!Number.isFinite(linear) || linear < -30 || linear > 30) {
        currentObjective = Number.POSITIVE_INFINITY;
        break;
      }
      const mean = Math.exp(linear);
      const y = goals[row]!;
      const score = size * (y - mean) / (size + mean);
      const weight = (y + size) * size * mean / (size + mean) ** 2;
      const fullX = [1, ...x];
      for (let j = 0; j < p; j += 1) {
        gradient[j] = (gradient[j] ?? 0) - score * (fullX[j] ?? 0);
        for (let k = 0; k < p; k += 1) {
          hessian[j]![k] = (hessian[j]?.[k] ?? 0) + weight * (fullX[j] ?? 0) * (fullX[k] ?? 0);
        }
      }
    }
    if (!Number.isFinite(currentObjective)) break;
    for (let j = 1; j < p; j += 1) {
      gradient[j] = (gradient[j] ?? 0) + ridgeLambda * (coefficients[j] ?? 0);
      hessian[j]![j] = (hessian[j]?.[j] ?? 0) + ridgeLambda;
    }
    const step = solveLinearSystem(hessian, gradient);
    if (!step) break;
    const stepMagnitude = Math.max(...step.map((value) => Math.abs(value)));
    if (stepMagnitude < 1e-7) {
      converged = true;
      break;
    }
    let accepted = false;
    let fraction = 1;
    for (let lineSearch = 0; lineSearch < 40; lineSearch += 1) {
      const candidate = coefficients.map((coefficient, index) => coefficient - fraction * (step[index] ?? 0));
      const candidateObjective = objective(candidate, design, goals, size, ridgeLambda);
      if (Number.isFinite(candidateObjective) && candidateObjective <= currentObjective - 1e-12) {
        const movement = Math.max(...candidate.map((value, index) => Math.abs(value - (coefficients[index] ?? 0))));
        coefficients.splice(0, coefficients.length, ...candidate);
        currentObjective = candidateObjective;
        accepted = true;
        converged = movement < 1e-7;
        break;
      }
      fraction *= 0.5;
    }
    if (!accepted) {
      const gradientMagnitude = Math.max(...gradient.map((value) => Math.abs(value)));
      if (gradientMagnitude < 1e-6) converged = true;
      break;
    }
    if (converged) break;
  }
  if (!Number.isFinite(currentObjective) || coefficients.some((value) => !Number.isFinite(value))) {
    throw new Error("Negative-binomial fitting produced a non-finite model.");
  }
  return { coefficients, size, ridgeLambda, iterations, converged, objective: currentObjective };
}

/** Fit both goal-count regressions using one training-only feature scaler. */
export function fitConstitutionGuardedModel(
  rows: readonly ConstitutionTrainingRow[],
  options: ConstitutionModelOptions = {},
): ConstitutionGuardedModel {
  if (rows.length < 2) throw new Error("Constitution-Guarded training requires at least two fixtures.");
  const scaler = makeScaler(rows);
  const ridgeLambda = options.ridgeLambda ?? CONSTITUTION_RIDGE_LAMBDA;
  const size = options.nbSize ?? CONSTITUTION_NB_SIZE;
  const rho = options.rho ?? DEFAULT_RHO;
  const maxGoals = options.maxGoals ?? CONSTITUTION_MAX_GOALS;
  if (!Number.isFinite(rho) || !Number.isInteger(maxGoals) || maxGoals < 1) {
    throw new Error("Invalid Constitution-Guarded grid settings.");
  }
  const features = rows.map((row) => row.features);
  const home = fitRegularizedNegativeBinomial(features, rows.map((row) => row.homeGoals), scaler, {
    ridgeLambda,
    size,
  });
  const away = fitRegularizedNegativeBinomial(features, rows.map((row) => row.awayGoals), scaler, {
    ridgeLambda,
    size,
  });
  return {
    home,
    away,
    scaler,
    featureNames: CONSTITUTION_FEATURE_NAMES,
    rho,
    maxGoals,
    trainingFixtures: rows.length,
  };
}

function meanFor(regression: NbRegression, features: readonly number[], scaler: FeatureScaler): number {
  const x = standardize(features, scaler);
  const linear = regression.coefficients[0]! + x.reduce((sum, feature, index) =>
    sum + feature * (regression.coefficients[index + 1] ?? 0), 0);
  if (!Number.isFinite(linear)) return Number.NaN;
  // This guard is only numerical: ordinary archived fixtures are far inside
  // these bounds. It prevents an overflowed exp from creating invalid odds.
  return Math.exp(Math.max(-12, Math.min(5, linear)));
}

function outcomeOf(homeGoals: number, awayGoals: number): V6Outcome {
  return homeGoals > awayGoals ? "H" : homeGoals < awayGoals ? "A" : "D";
}

function modalCompare(
  left: { homeGoals: number; awayGoals: number; probability: number },
  right: { homeGoals: number; awayGoals: number; probability: number },
): number {
  const probabilityDifference = right.probability - left.probability;
  if (Math.abs(probabilityDifference) > 1e-12) return probabilityDifference;
  const totalDifference = left.homeGoals + left.awayGoals - (right.homeGoals + right.awayGoals);
  if (totalDifference !== 0) return totalDifference;
  return left.homeGoals - right.homeGoals || left.awayGoals - right.awayGoals;
}

/** Predict one scoreline without consulting the fixture's actual result. */
export function predictConstitutionGuarded(
  model: ConstitutionGuardedModel,
  features: readonly number[],
  market: V6MarketInput,
): ConstitutionGuardedPick | null {
  if (features.length !== CONSTITUTION_FEATURE_NAMES.length ||
      features.some((value) => !Number.isFinite(value))) return null;
  const marketProbabilities = v6MarketProbabilities(market);
  if (!marketProbabilities) return null;
  const homeMean = meanFor(model.home, features, model.scaler);
  const awayMean = meanFor(model.away, features, model.scaler);
  if (!Number.isFinite(homeMean) || !Number.isFinite(awayMean) || homeMean <= 0 || awayMean <= 0) return null;

  interface Cell {
    homeGoals: number;
    awayGoals: number;
    probability: number;
    rawProbability: number;
  }
  const cells: Cell[] = [];
  let normalizer = 0;
  for (let homeGoals = 0; homeGoals <= model.maxGoals; homeGoals += 1) {
    for (let awayGoals = 0; awayGoals <= model.maxGoals; awayGoals += 1) {
      const tau = dixonColesTau(homeGoals, awayGoals, homeMean, awayMean, model.rho);
      const rawProbability = negBinomPmf(homeGoals, homeMean, model.home.size) *
        negBinomPmf(awayGoals, awayMean, model.away.size) * tau;
      if (!Number.isFinite(rawProbability) || rawProbability < 0) return null;
      normalizer += rawProbability;
      cells.push({ homeGoals, awayGoals, probability: 0, rawProbability });
    }
  }
  if (!Number.isFinite(normalizer) || normalizer <= 0) return null;
  const modelOutcome: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
  for (const cell of cells) {
    cell.probability = cell.rawProbability / normalizer;
    modelOutcome[outcomeOf(cell.homeGoals, cell.awayGoals)] += cell.probability;
  }
  const blended: Record<V6Outcome, number> = {
    H: 0.5 * modelOutcome.H + 0.5 * marketProbabilities.H,
    D: 0.5 * modelOutcome.D + 0.5 * marketProbabilities.D,
    A: 0.5 * modelOutcome.A + 0.5 * marketProbabilities.A,
  };
  const order: readonly V6Outcome[] = ["H", "D", "A"];
  const best = Math.max(...order.map((outcome) => blended[outcome]));
  const outcome = order.find((candidate) => Math.abs(blended[candidate] - best) <= 1e-12);
  if (!outcome) return null;
  const modal = cells
    .filter((cell) => outcomeOf(cell.homeGoals, cell.awayGoals) === outcome)
    .sort(modalCompare)[0];
  if (!modal) return null;
  return {
    scoreline: `${modal.homeGoals}-${modal.awayGoals}`,
    outcome,
    exactProbability: modal.probability,
    homeMean,
    awayMean,
    modelOutcomeProbability: modelOutcome[outcome],
    marketProbability: marketProbabilities[outcome],
    blendedProbability: blended[outcome],
    modelOutcomeProbabilities: { ...modelOutcome },
    marketOutcomeProbabilities: { ...marketProbabilities },
    blendedOutcomeProbabilities: { ...blended },
    expectedPoints: 10 * blended[outcome] + 10 * modal.probability,
    rho: model.rho,
    tailProbability: Math.max(0, 1 - normalizer),
  };
}
