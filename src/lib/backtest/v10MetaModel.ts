// Causal context features and a small multinomial logistic point-value model.
// The reference class is miss (0); logits are learned for outcome-only (10)
// and exact (20). L2 regularization is fitted using meta-train rows only.

import type { V6Pick, V6Outcome } from "../v6-predictor";
import type { ConstitutionGuardedPick } from "./constitutionGuardedModel";
import { V10_PROTOCOL_VERSION } from "./v10Protocol";

// Keep the public feature list here as well as in the protocol documentation so
// serialized artifacts are self-describing.
export const V10_CONTEXT_FEATURE_NAMES = [
  "xg_gap_home_minus_away",
  "total_xg",
  "market_max_probability",
  "market_entropy_normalized",
  "v6_ml_outcome_agreement",
  "v6_ml_outcome_total_variation",
] as const;

export type V10ScoreClass = 0 | 1 | 2;

export interface V10MetaTrainingExample {
  context: readonly number[];
  /** One class per candidate weight: 0=miss, 1=outcome-only, 2=exact. */
  scoreClasses: readonly V10ScoreClass[];
}

export interface V10Scaler {
  mean: number[];
  scale: number[];
}

export interface V10MultinomialModel {
  /** Two rows: outcome-only and exact logits; miss is the reference class. */
  coefficients: number[][];
  l2Lambda: number;
  converged: boolean;
  iterations: number;
  objective: number;
}

export interface V10MetaModel {
  protocolVersion: string;
  featureNames: readonly string[];
  candidateWeights: readonly number[];
  scaler: V10Scaler;
  /** One multinomial model per candidate weight. */
  models: readonly V10MultinomialModel[];
  l2Lambda: number;
  trainingFixtures: number;
  converged: boolean;
  /** False means the complete policy must use the V8 fallback. */
  enabled: boolean;
}

export interface V10ScoreDistribution {
  weight: number;
  missProbability: number;
  outcomeOnlyProbability: number;
  exactProbability: number;
  expectedPoints: number;
}

export interface V10ContextInput {
  homeXg: number;
  awayXg: number;
  marketProbabilities: readonly number[];
  v6: V6Pick;
  ml: ConstitutionGuardedPick;
}

function finite(value: number): boolean {
  return Number.isFinite(value);
}

/** Build only pre-match, candidate-independent context features. */
export function extractV10Context(input: V10ContextInput): number[] | null {
  const { homeXg, awayXg, marketProbabilities, v6, ml } = input;
  if (!finite(homeXg) || !finite(awayXg) || homeXg < 0 || awayXg < 0 ||
      marketProbabilities.length !== 3 ||
      marketProbabilities.some((value) => !finite(value) || value <= 0)) return null;
  const totalMarket = marketProbabilities.reduce((sum, value) => sum + value, 0);
  if (!finite(totalMarket) || totalMarket <= 0) return null;
  const probabilities = marketProbabilities.map((value) => value / totalMarket);
  const maxProbability = Math.max(...probabilities);
  const entropy = -probabilities.reduce((sum, value) => sum + value * Math.log(value), 0) / Math.log(3);
  const agreement = v6.outcome === ml.outcome ? 1 : 0;
  const outcomes: readonly V6Outcome[] = ["H", "D", "A"];
  const totalVariation = 0.5 * outcomes.reduce((sum, outcome) =>
    sum + Math.abs(v6.blendedOutcomeProbabilities[outcome] - ml.blendedOutcomeProbabilities[outcome]), 0);
  const values = [
    homeXg - awayXg,
    homeXg + awayXg,
    maxProbability,
    entropy,
    agreement,
    totalVariation,
  ];
  return values.length === V10_CONTEXT_FEATURE_NAMES.length && values.every(finite) ? values : null;
}

export function fitV10Scaler(examples: readonly V10MetaTrainingExample[]): V10Scaler {
  if (examples.length === 0) throw new Error("V10 scaler requires meta-train examples.");
  const featureCount = V10_CONTEXT_FEATURE_NAMES.length;
  const mean = Array.from({ length: featureCount }, () => 0);
  for (const example of examples) {
    if (example.context.length !== featureCount || example.context.some((value) => !finite(value))) {
      throw new Error("V10 context has an invalid shape or value.");
    }
    example.context.forEach((value, index) => { mean[index] = (mean[index] ?? 0) + value; });
  }
  for (let index = 0; index < featureCount; index += 1) mean[index] = (mean[index] ?? 0) / examples.length;
  const scale = Array.from({ length: featureCount }, () => 1);
  for (let index = 0; index < featureCount; index += 1) {
    const sumSquares = examples.reduce((sum, example) =>
      sum + (example.context[index] - (mean[index] ?? 0)) ** 2, 0);
    const standardDeviation = Math.sqrt(sumSquares / Math.max(1, examples.length - 1));
    scale[index] = finite(standardDeviation) && standardDeviation > 1e-8 ? standardDeviation : 1;
  }
  return { mean, scale };
}

function designRow(context: readonly number[], scaler: V10Scaler): number[] | null {
  if (context.length !== V10_CONTEXT_FEATURE_NAMES.length ||
      scaler.mean.length !== context.length || scaler.scale.length !== context.length) return null;
  const standardized = context.map((value, index) => {
    const scale = scaler.scale[index] ?? 1;
    if (!finite(value) || !finite(scale) || scale === 0) return Number.NaN;
    return (value - (scaler.mean[index] ?? 0)) / scale;
  });
  if (standardized.some((value) => !finite(value))) return null;
  return [1, ...standardized];
}

function dot(left: readonly number[], right: readonly number[]): number {
  return left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0);
}

interface Evaluation {
  objective: number;
  gradient: number[];
  hessian: number[][];
}

/** Stable softmax negative log-likelihood, gradient, and Hessian. */
function evaluateMultinomial(
  coefficients: readonly (readonly number[])[],
  design: readonly (readonly number[])[],
  labels: readonly number[],
  l2Lambda: number,
  derivatives: boolean,
): Evaluation {
  const classCount = 2;
  const width = design[0]?.length ?? 0;
  const size = classCount * width;
  const gradient = Array.from({ length: size }, () => 0);
  const hessian = Array.from({ length: size }, () => Array.from({ length: size }, () => 0));
  let objective = 0;
  const interceptPenalty = 1e-6;

  for (let row = 0; row < design.length; row += 1) {
    const x = design[row]!;
    const logits = [0, dot(coefficients[0]!, x), dot(coefficients[1]!, x)];
    if (logits.some((value) => !finite(value))) return { objective: Number.POSITIVE_INFINITY, gradient, hessian };
    const maximum = Math.max(...logits);
    const exponentials = logits.map((value) => Math.exp(value - maximum));
    const sum = exponentials.reduce((total, value) => total + value, 0);
    if (!finite(sum) || sum <= 0) return { objective: Number.POSITIVE_INFINITY, gradient, hessian };
    const logSum = maximum + Math.log(sum);
    const label = labels[row]!;
    objective -= logits[label]! - logSum;
    if (!derivatives) continue;
    const probabilities = exponentials.map((value) => value / sum);
    for (let k = 0; k < classCount; k += 1) {
      const offsetK = k * width;
      const residual = probabilities[k + 1]! - (label === k + 1 ? 1 : 0);
      for (let a = 0; a < width; a += 1) gradient[offsetK + a] = (gradient[offsetK + a] ?? 0) + residual * x[a]!;
      for (let l = 0; l < classCount; l += 1) {
        const offsetL = l * width;
        const weight = (k === l ? probabilities[k + 1]! : 0) - probabilities[k + 1]! * probabilities[l + 1]!;
        for (let a = 0; a < width; a += 1) {
          for (let b = 0; b < width; b += 1) {
            hessian[offsetK + a]![offsetL + b] = (hessian[offsetK + a]![offsetL + b] ?? 0) + weight * x[a]! * x[b]!;
          }
        }
      }
    }
  }

  for (let k = 0; k < classCount; k += 1) {
    for (let a = 0; a < width; a += 1) {
      const index = k * width + a;
      const penalty = a === 0 ? interceptPenalty : l2Lambda;
      objective += 0.5 * penalty * coefficients[k]![a]! ** 2;
      gradient[index] = (gradient[index] ?? 0) + penalty * coefficients[k]![a]!;
      hessian[index]![index] = (hessian[index]![index] ?? 0) + penalty;
    }
  }
  return { objective, gradient, hessian };
}

/** Solve a small dense system with partial pivoting. */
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
    const pivotValue = augmented[column]![column]!;
    for (let row = column + 1; row < n; row += 1) {
      const factor = (augmented[row]![column] ?? 0) / pivotValue;
      if (factor === 0) continue;
      for (let k = column; k <= n; k += 1) {
        augmented[row]![k] = (augmented[row]![k] ?? 0) - factor * (augmented[column]![k] ?? 0);
      }
    }
  }
  const result = Array.from({ length: n }, () => 0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let value = augmented[row]![n] ?? 0;
    for (let column = row + 1; column < n; column += 1) value -= (augmented[row]![column] ?? 0) * result[column]!;
    const diagonal = augmented[row]![row] ?? 0;
    if (Math.abs(diagonal) < 1e-10) return null;
    result[row] = value / diagonal;
  }
  return result.every(finite) ? result : null;
}

function fitMultinomial(
  contexts: ReadonlyArray<ReadonlyArray<number>>,
  labels: readonly number[],
  l2Lambda: number,
  scaler: V10Scaler,
): V10MultinomialModel {
  const design = contexts.map((context) => designRow(context, scaler));
  if (design.some((row) => row === null) || design.length === 0 || labels.length !== design.length ||
      labels.some((label) => label !== 0 && label !== 1 && label !== 2) || !finite(l2Lambda) || l2Lambda <= 0) {
    throw new Error("Invalid multinomial logistic training input.");
  }
  const rows = design as number[][];
  const width = rows[0]!.length;
  const counts = [0, 0, 0];
  for (const label of labels) counts[label] = (counts[label] ?? 0) + 1;
  const coefficients = Array.from({ length: 2 }, (_, k) => {
    const row = Array.from({ length: width }, () => 0);
    row[0] = Math.log((counts[k + 1]! + 0.5) / (counts[0]! + 0.5));
    return row;
  });
  let current = evaluateMultinomial(coefficients, rows, labels, l2Lambda, true);
  let converged = false;
  let iterations = 0;

  for (let iteration = 0; iteration < 80; iteration += 1) {
    iterations = iteration + 1;
    if (!finite(current.objective)) break;
    const gradientMagnitude = Math.max(...current.gradient.map((value) => Math.abs(value)));
    if (gradientMagnitude < 1e-6) {
      converged = true;
      break;
    }
    const step = solveLinearSystem(current.hessian, current.gradient);
    if (!step) break;
    if (Math.max(...step.map((value) => Math.abs(value))) < 1e-7) {
      converged = true;
      break;
    }
    let accepted = false;
    let fraction = 1;
    for (let lineSearch = 0; lineSearch < 40; lineSearch += 1) {
      const candidate = coefficients.map((row, k) => row.map((value, a) =>
        value - fraction * step[k * width + a]!));
      const next = evaluateMultinomial(candidate, rows, labels, l2Lambda, false);
      if (finite(next.objective) && next.objective <= current.objective - 1e-12) {
        const movement = Math.max(...candidate.flatMap((row, k) => row.map((value, a) =>
          Math.abs(value - coefficients[k]![a]!))));
        coefficients.splice(0, coefficients.length, ...candidate);
        current = evaluateMultinomial(coefficients, rows, labels, l2Lambda, true);
        accepted = true;
        converged = movement < 1e-7;
        break;
      }
      fraction *= 0.5;
    }
    if (!accepted) {
      if (gradientMagnitude < 1e-5) converged = true;
      break;
    }
    if (converged) break;
  }
  return { coefficients, l2Lambda, converged, iterations, objective: current.objective };
}

export function fitV10MetaModel(
  examples: readonly V10MetaTrainingExample[],
  candidateWeights: readonly number[],
  l2Lambda: number,
  scaler?: V10Scaler,
): V10MetaModel {
  if (examples.length === 0 || candidateWeights.length === 0 ||
      examples.some((example) => example.scoreClasses.length !== candidateWeights.length)) {
    throw new Error("V10 meta-model training requires aligned examples and candidate weights.");
  }
  const fittedScaler = scaler ?? fitV10Scaler(examples);
  const contexts = examples.map((example) => example.context);
  const models = candidateWeights.map((_, index) =>
    fitMultinomial(contexts, examples.map((example) => example.scoreClasses[index]!), l2Lambda, fittedScaler));
  return {
    protocolVersion: V10_PROTOCOL_VERSION,
    featureNames: V10_CONTEXT_FEATURE_NAMES,
    candidateWeights: [...candidateWeights],
    scaler: fittedScaler,
    models,
    l2Lambda,
    trainingFixtures: examples.length,
    converged: models.every((model) => model.converged),
    enabled: true,
  };
}

/** Predict 0/10/20 probabilities for every candidate weight. */
export function predictV10ScoreDistributions(
  model: V10MetaModel,
  context: readonly number[],
): V10ScoreDistribution[] | null {
  const row = designRow(context, model.scaler);
  if (!row || model.models.length !== model.candidateWeights.length) return null;
  const distributions: V10ScoreDistribution[] = [];
  for (let index = 0; index < model.models.length; index += 1) {
    const coefficients = model.models[index]!;
    if (coefficients.coefficients.length !== 2 ||
        coefficients.coefficients.some((coefficient) => coefficient.length !== row.length)) return null;
    const logits = [0, dot(coefficients.coefficients[0]!, row), dot(coefficients.coefficients[1]!, row)];
    if (logits.some((value) => !finite(value))) return null;
    const maximum = Math.max(...logits);
    const exponentials = logits.map((value) => Math.exp(value - maximum));
    const sum = exponentials.reduce((total, value) => total + value, 0);
    if (!finite(sum) || sum <= 0) return null;
    const probabilities = exponentials.map((value) => value / sum);
    const missProbability = probabilities[0]!;
    const outcomeOnlyProbability = probabilities[1]!;
    const exactProbability = probabilities[2]!;
    const expectedPoints = 10 * outcomeOnlyProbability + 20 * exactProbability;
    if (![missProbability, outcomeOnlyProbability, exactProbability, expectedPoints].every(finite) ||
        missProbability < 0 || outcomeOnlyProbability < 0 || exactProbability < 0) return null;
    distributions.push({
      weight: model.candidateWeights[index]!,
      missProbability,
      outcomeOnlyProbability,
      exactProbability,
      expectedPoints,
    });
  }
  return distributions;
}

export function disabledV10MetaModel(
  candidateWeights: readonly number[],
  scaler: V10Scaler,
  l2Lambda: number,
): V10MetaModel {
  return {
    protocolVersion: V10_PROTOCOL_VERSION,
    featureNames: V10_CONTEXT_FEATURE_NAMES,
    candidateWeights: [...candidateWeights],
    scaler,
    models: [],
    l2Lambda,
    trainingFixtures: 0,
    converged: false,
    enabled: false,
  };
}
