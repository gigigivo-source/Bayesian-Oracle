// V10 dynamic ensemble policy. Candidate predictions are produced without
// actual results; only after the meta-model selects a weight does replay read
// the fixture result for scoring.

import type { V9ReplayRow } from "./v9Replay";
import {
  predictV9Ensemble,
  type V9Pick,
} from "./v9Ensemble";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  extractV10Context,
  predictV10ScoreDistributions,
  type V10MetaModel,
  type V10ScoreDistribution,
} from "./v10MetaModel";
import {
  V10_EXACT_NON_INFERIORITY_MARGIN_PP,
  V10_FALLBACK_V6_WEIGHT,
  V10_WEIGHT_CANDIDATES,
} from "./v10Protocol";

export const V10_CATEGORY = "V10: DYNAMIC CONTEXT-AWARE ENSEMBLE";

export interface V10CandidatePrediction {
  weight: number;
  pick: V9Pick;
}

export interface V10PredictionBundle {
  row: V9ReplayRow;
  /** Null means the dynamic policy must use its V8 fallback. */
  context: readonly number[] | null;
  /** The frozen V8 0.5 prediction, also used for exact-score reference. */
  reference: V9Pick;
  candidates: readonly V10CandidatePrediction[];
}

export interface V10Pick extends V9Pick {
  dynamicWeight: number;
  usedFallback: boolean;
  fallbackReason: string | null;
  contextFeatures: readonly number[];
  /** Meta-model estimate for the selected candidate, not realized points. */
  metaExpectedPoints: number | null;
  metaExactProbability: number | null;
  candidateDistributions: readonly V10ScoreDistribution[];
}

export interface V10Selection {
  pick: V10Pick;
  weight: number;
  usedFallback: boolean;
  fallbackReason: string | null;
}

function withMetadata(
  pick: V9Pick,
  context: readonly number[],
  distributions: readonly V10ScoreDistribution[],
  selected?: V10ScoreDistribution,
  usedFallback = false,
  fallbackReason: string | null = null,
): V10Pick {
  return {
    ...pick,
    dynamicWeight: pick.v6Weight,
    usedFallback,
    fallbackReason,
    contextFeatures: [...context],
    metaExpectedPoints: selected?.expectedPoints ?? null,
    metaExactProbability: selected?.exactProbability ?? null,
    candidateDistributions: distributions.map((distribution) => ({ ...distribution })),
  };
}

function fallback(
  bundle: V10PredictionBundle,
  reason: string,
  distributions: readonly V10ScoreDistribution[] = [],
): V10Selection {
  const context = bundle.context ?? [];
  return {
    pick: withMetadata(bundle.reference, context, distributions, undefined, true, reason),
    weight: V10_FALLBACK_V6_WEIGHT,
    usedFallback: true,
    fallbackReason: reason,
  };
}

function betterCandidate(
  candidate: { weight: number; distribution: V10ScoreDistribution },
  selected: { weight: number; distribution: V10ScoreDistribution } | null,
): boolean {
  if (!selected) return true;
  if (candidate.distribution.expectedPoints > selected.distribution.expectedPoints + 1e-12) return true;
  if (Math.abs(candidate.distribution.expectedPoints - selected.distribution.expectedPoints) > 1e-12) return false;
  const candidateDistance = Math.abs(candidate.weight - 0.5);
  const selectedDistance = Math.abs(selected.weight - 0.5);
  if (Math.abs(candidateDistance - selectedDistance) > 1e-12) return candidateDistance < selectedDistance;
  return candidate.weight < selected.weight;
}

/**
 * Build all candidate predictions using only pre-match inputs. In particular,
 * this function never reads row.actual.
 */
export function createV10PredictionBundle(
  row: V9ReplayRow,
  baseModel: ConstitutionGuardedModel,
): V10PredictionBundle {
  const input = {
    homeXg: row.homeXg,
    awayXg: row.awayXg,
    features: row.features.values,
    market: row.market.odds,
  };
  const reference = predictV9Ensemble(baseModel, input, V10_FALLBACK_V6_WEIGHT);
  if (!reference) throw new Error(`V8 fallback prediction unavailable for ${row.id}.`);
  const context = extractV10Context({
    homeXg: row.homeXg,
    awayXg: row.awayXg,
    marketProbabilities: row.market.probabilities,
    v6: reference.v6,
    ml: reference.ml,
  });
  const candidates: V10CandidatePrediction[] = [];
  for (const weight of V10_WEIGHT_CANDIDATES) {
    const pick = weight === V10_FALLBACK_V6_WEIGHT
      ? reference
      : predictV9Ensemble(baseModel, input, weight);
    if (!pick) throw new Error(`V10 candidate prediction unavailable for ${row.id} at weight ${weight}.`);
    candidates.push({ weight, pick });
  }
  return { row, context, reference, candidates };
}

/**
 * Select a dynamic weight using only context and frozen meta-model outputs.
 * Exact-score non-inferiority is evaluated against the V8 pick's pre-match
 * exact-cell probability. A guardrail failure falls back to V8.
 */
export function selectV10Prediction(
  bundle: V10PredictionBundle,
  metaModel: V10MetaModel,
): V10Selection {
  if (!metaModel.enabled) return fallback(bundle, "meta_model_disabled");
  if (!bundle.context) return fallback(bundle, "invalid_context");
  const distributions = predictV10ScoreDistributions(metaModel, bundle.context);
  if (!distributions) return fallback(bundle, "invalid_meta_probabilities");
  const byWeight = new Map(distributions.map((distribution) => [distribution.weight, distribution]));
  const referenceExact = bundle.reference.exactProbability;
  if (!Number.isFinite(referenceExact) || referenceExact < 0 || referenceExact > 1) {
    return fallback(bundle, "invalid_reference_exact_probability", distributions);
  }
  const marginProbability = V10_EXACT_NON_INFERIORITY_MARGIN_PP / 100;
  let selected: { candidate: V10CandidatePrediction; distribution: V10ScoreDistribution } | null = null;
  for (const candidate of bundle.candidates) {
    const distribution = byWeight.get(candidate.weight);
    if (!distribution || !Number.isFinite(distribution.expectedPoints)) continue;
    // The static reference is always eligible; dynamic candidates must satisfy
    // the frozen exact-score non-inferiority constraint.
    const eligible = candidate.weight === V10_FALLBACK_V6_WEIGHT ||
      distribution.exactProbability + 1e-12 >= referenceExact - marginProbability;
    if (!eligible) continue;
    const contender = { weight: candidate.weight, distribution };
    if (betterCandidate(contender, selected ? { weight: selected.candidate.weight, distribution: selected.distribution } : null)) {
      selected = { candidate, distribution };
    }
  }
  if (!selected) return fallback(bundle, "exact_guardrail", distributions);
  const pick = withMetadata(
    selected.candidate.pick,
    bundle.context,
    distributions,
    selected.distribution,
    false,
    null,
  );
  return { pick, weight: selected.candidate.weight, usedFallback: false, fallbackReason: null };
}
