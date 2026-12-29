// Pure paired replay for the experimental V8 No-Cheat ensemble.
// Actual scores are used only after prediction, never by the ensemble input.

import { wilsonInterval } from "../engine/stats";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import type { V6Outcome, V6Pick } from "../v6-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import {
  exactMcNemarPValue,
  pairedComparison,
  type PairedComparison,
} from "./v5Replay";
import type { ConstitutionFeatureSet } from "./constitutionGuardedFeatures";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  predictV8Ensemble,
  V8_CATEGORY,
  type V8Pick,
  type V8PredictionInput,
} from "./v8Ensemble";

export type V8Split = "non_epl_train" | "non_epl_validation" | "fresh_epl_holdout";

export interface V8ReplayRow {
  id: string;
  home: string;
  away: string;
  kickoffAt: string;
  predictionAt: string;
  actual: Actual;
  homeXg: number;
  awayXg: number;
  market: ArchivedDecisionMarket;
  features: ConstitutionFeatureSet;
  split: V8Split;
}

export interface V8ScoredRow {
  row: V8ReplayRow;
  v6: V6Pick;
  v8: V8Pick;
  v6Prediction: Prediction;
  v8Prediction: Prediction;
  v6Points: number;
  v8Points: number;
  v6OutcomeHit: boolean;
  v8OutcomeHit: boolean;
}

export interface V8ArmSummary {
  fixtures: number;
  totalPoints: number;
  exactHits: number;
  outcomeOnlyHits: number;
  misses: number;
  correctOutcomes: number;
  exactHitRate: number;
  exactHitRateCi95: [number, number];
  outcomeHitRate: number;
  outcomeHitRateCi95: [number, number];
}

export interface V8BinaryPairedComparison {
  fixtures: number;
  v8OnlyCorrect: number;
  v6OnlyCorrect: number;
  /** V8 minus V6, in percentage points. */
  differencePercentagePoints: number;
  ci95PercentagePoints: [number, number] | null;
  mcNemarPValue: number;
  pairedT: PairedComparison;
}

export interface V8PairedReport {
  fixtures: number;
  fixtureIds: string[];
  v6: V8ArmSummary;
  v8: V8ArmSummary;
  /** V8 minus V6 points. */
  points: PairedComparison;
  exact: V8BinaryPairedComparison;
  outcome: V8BinaryPairedComparison;
}

function outcomeOfActual(actual: Actual): V6Outcome {
  return actual[0] > actual[1] ? "H" : actual[0] < actual[1] ? "A" : "D";
}

function outcomeOfPrediction(prediction: Prediction): V6Outcome {
  const [home, away] = prediction.Prediction.split("-").map(Number);
  return home > away ? "H" : home < away ? "A" : "D";
}

function pointsFor(prediction: Prediction, actual: Actual): number {
  return calculateScore([prediction], [actual])[0][0]?.Points ?? 0;
}

function rateInterval(hits: number, fixtures: number): [number, number] {
  if (fixtures === 0) return [0, 0];
  const interval = wilsonInterval(hits / fixtures, fixtures, 1.96);
  return [interval.lower * 100, interval.upper * 100];
}

function emptySummary(): V8ArmSummary {
  return {
    fixtures: 0,
    totalPoints: 0,
    exactHits: 0,
    outcomeOnlyHits: 0,
    misses: 0,
    correctOutcomes: 0,
    exactHitRate: 0,
    exactHitRateCi95: [0, 0],
    outcomeHitRate: 0,
    outcomeHitRateCi95: [0, 0],
  };
}

function addResult(summary: V8ArmSummary, points: number, outcomeHit: boolean): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
}

function finishSummary(summary: V8ArmSummary): V8ArmSummary {
  summary.exactHitRate = summary.fixtures > 0 ? summary.exactHits / summary.fixtures * 100 : 0;
  summary.outcomeHitRate = summary.fixtures > 0 ? summary.correctOutcomes / summary.fixtures * 100 : 0;
  summary.exactHitRateCi95 = rateInterval(summary.exactHits, summary.fixtures);
  summary.outcomeHitRateCi95 = rateInterval(summary.correctOutcomes, summary.fixtures);
  return summary;
}

function binaryComparison(
  scored: readonly V8ScoredRow[],
  hit: (row: V8ScoredRow, arm: "v8" | "v6") => boolean,
): V8BinaryPairedComparison {
  const v8OnlyCorrect = scored.filter((row) => hit(row, "v8") && !hit(row, "v6")).length;
  const v6OnlyCorrect = scored.filter((row) => !hit(row, "v8") && hit(row, "v6")).length;
  const pairedT = pairedComparison(scored.map((row) =>
    (Number(hit(row, "v8")) - Number(hit(row, "v6"))) * 100));
  return {
    fixtures: scored.length,
    v8OnlyCorrect,
    v6OnlyCorrect,
    differencePercentagePoints: pairedT.meanDifference,
    ci95PercentagePoints: pairedT.ci95,
    mcNemarPValue: exactMcNemarPValue(v6OnlyCorrect, v8OnlyCorrect),
    pairedT,
  };
}

export function compareV8Rows(scored: readonly V8ScoredRow[]): V8PairedReport {
  const v6 = emptySummary();
  const v8 = emptySummary();
  for (const row of scored) {
    addResult(v6, row.v6Points, row.v6OutcomeHit);
    addResult(v8, row.v8Points, row.v8OutcomeHit);
  }
  finishSummary(v6);
  finishSummary(v8);
  return {
    fixtures: scored.length,
    fixtureIds: scored.map((row) => row.row.id),
    v6,
    v8,
    points: pairedComparison(scored.map((row) => row.v8Points - row.v6Points)),
    exact: binaryComparison(scored, (row, arm) =>
      (arm === "v8" ? row.v8Points : row.v6Points) === 20),
    outcome: binaryComparison(scored, (row, arm) =>
      arm === "v8" ? row.v8OutcomeHit : row.v6OutcomeHit),
  };
}

function sameArchivedMarket(
  left: ArchivedDecisionMarket,
  right: ArchivedDecisionMarket,
): boolean {
  if (!left || !right || !left.odds || !right.odds ||
      !Array.isArray(left.probabilities) || !Array.isArray(right.probabilities) ||
      left.probabilities.length !== 3 || right.probabilities.length !== 3) return false;
  return left.fixtureId === right.fixtureId &&
    left.bookmaker === right.bookmaker &&
    left.observedAt === right.observedAt &&
    left.timestampBasis === right.timestampBasis &&
    left.source === right.source && left.sourceColumn === right.sourceColumn &&
    left.overround === right.overround &&
    left.odds.home === right.odds.home && left.odds.draw === right.odds.draw &&
    left.odds.away === right.odds.away &&
    left.probabilities.every((probability, index) => probability === right.probabilities[index]);
}

/**
 * Build one canonical V8 input from a prepared replay row. `V8ReplayRow` retains
 * convenient row-level copies for reporting, but those copies must not become a
 * second, unchecked source of xG or market evidence. Archive preparation puts
 * all three fields on the same `ConstitutionFeatureSet`; fail closed if a caller
 * later changes only one of them.
 */
export function v8PredictionInputFromReplayRow(row: V8ReplayRow): V8PredictionInput {
  const features = row?.features;
  const market = row?.market;
  const featureMarket = features?.market;
  if (!features || !market || !featureMarket ||
      row.id !== market.fixtureId || row.id !== featureMarket.fixtureId ||
      row.homeXg !== features.homeXg || row.awayXg !== features.awayXg ||
      !Number.isFinite(features.homeXg) || features.homeXg < 0 ||
      !Number.isFinite(features.awayXg) || features.awayXg < 0 ||
      !Array.isArray(features.values) || features.values.length !== 13 ||
      !features.values.every((value) => Number.isFinite(value)) ||
      !Array.isArray(features.observationAudit) || !sameArchivedMarket(market, featureMarket)) {
    throw new Error(`V8 replay input mismatch for ${row?.id ?? "unknown"}.`);
  }
  const predictionMs = Date.parse(row.predictionAt);
  const kickoffMs = Date.parse(row.kickoffAt);
  const marketMs = Date.parse(featureMarket.observedAt);
  const observationsAreCausal = features.observationAudit.every((observation) => {
    const observedMs = Date.parse(observation.timestamp);
    return Number.isFinite(observedMs) && observedMs <= predictionMs && observedMs < kickoffMs;
  });
  if (!Number.isFinite(predictionMs) || !Number.isFinite(kickoffMs) ||
      !Number.isFinite(marketMs) || predictionMs >= kickoffMs ||
      marketMs > predictionMs || marketMs >= kickoffMs || !observationsAreCausal) {
    throw new Error(`V8 replay input mismatch for ${row.id}.`);
  }
  return {
    homeXg: features.homeXg,
    awayXg: features.awayXg,
    features: features.values,
    market: featureMarket.odds,
  };
}

/** Score a prepared set with one already-fitted non-EPL model. */
export function scoreV8Rows(
  rows: readonly V8ReplayRow[],
  model: ConstitutionGuardedModel,
): V8ScoredRow[] {
  return rows.map((row) => {
    const v8 = predictV8Ensemble(model, v8PredictionInputFromReplayRow(row));
    if (!v8) throw new Error(`V8 prediction unavailable for ${row.id}.`);
    const v6 = v8.v6;
    const v6Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: "V6: HYBRID MARKET",
      Prediction: v6.scoreline,
      Target_Pts: 20,
    };
    const v8Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: V8_CATEGORY,
      Prediction: v8.scoreline,
      Target_Pts: 20,
    };
    const v6Points = pointsFor(v6Prediction, row.actual);
    const v8Points = pointsFor(v8Prediction, row.actual);
    return {
      row,
      v6,
      v8,
      v6Prediction,
      v8Prediction,
      v6Points,
      v8Points,
      v6OutcomeHit: outcomeOfPrediction(v6Prediction) === outcomeOfActual(row.actual),
      v8OutcomeHit: outcomeOfPrediction(v8Prediction) === outcomeOfActual(row.actual),
    };
  });
}
