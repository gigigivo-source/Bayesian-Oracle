// Pure paired replay for V10. Prediction and weight selection are completed
// before any actual result is read for scoring.

import { wilsonInterval } from "../engine/stats";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import type { V6Pick } from "../v6-predictor";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  exactMcNemarPValue,
  pairedComparison,
  type PairedComparison,
} from "./v5Replay";
import type { V9ReplayRow } from "./v9Replay";
import type { V8ArmSummary } from "./v8Replay";
import type { V9Pick } from "./v9Ensemble";
import {
  createV10PredictionBundle,
  selectV10Prediction,
  V10_CATEGORY,
  type V10Pick,
  type V10PredictionBundle,
  type V10Selection,
} from "./v10Ensemble";
import type { V10MetaModel } from "./v10MetaModel";

export type V10ReplayRow = V9ReplayRow;
export type V10ArmSummary = V8ArmSummary;

export interface V10ScoredRow {
  row: V10ReplayRow;
  v6: V6Pick;
  v8: V9Pick;
  v10: V10Pick;
  v6Prediction: Prediction;
  v8Prediction: Prediction;
  v10Prediction: Prediction;
  v6Points: number;
  v8Points: number;
  v10Points: number;
  v6OutcomeHit: boolean;
  v8OutcomeHit: boolean;
  v10OutcomeHit: boolean;
}

export interface V10BinaryPairedComparison {
  fixtures: number;
  v10OnlyCorrect: number;
  comparatorOnlyCorrect: number;
  differencePercentagePoints: number;
  ci95PercentagePoints: [number, number] | null;
  mcNemarPValue: number;
  pairedT: PairedComparison;
}

export interface V10PairedComparison {
  points: PairedComparison;
  exact: V10BinaryPairedComparison;
  outcome: V10BinaryPairedComparison;
}

export interface V10PairedReport {
  fixtures: number;
  fixtureIds: string[];
  v6: V10ArmSummary;
  v8: V10ArmSummary;
  v10: V10ArmSummary;
  v10VsV6: V10PairedComparison;
  v10VsV8: V10PairedComparison;
}

function outcomeOfActual(actual: Actual): "H" | "D" | "A" {
  return actual[0] > actual[1] ? "H" : actual[0] < actual[1] ? "A" : "D";
}

function pointsFor(prediction: Prediction, actual: Actual): number {
  return calculateScore([prediction], [actual])[0][0]?.Points ?? 0;
}

function predictionFor(row: V10ReplayRow, category: string, pick: { scoreline: string }): Prediction {
  return {
    Match: `${row.home} vs ${row.away}`,
    Category: category,
    Prediction: pick.scoreline,
    Target_Pts: 20,
  };
}

function rateInterval(hits: number, fixtures: number): [number, number] {
  if (fixtures === 0) return [0, 0];
  const interval = wilsonInterval(hits / fixtures, fixtures, 1.96);
  return [interval.lower * 100, interval.upper * 100];
}

function emptySummary(): V10ArmSummary {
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

function addResult(summary: V10ArmSummary, points: number, outcomeHit: boolean): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
}

function finishSummary(summary: V10ArmSummary): V10ArmSummary {
  summary.exactHitRate = summary.fixtures > 0 ? summary.exactHits / summary.fixtures * 100 : 0;
  summary.outcomeHitRate = summary.fixtures > 0 ? summary.correctOutcomes / summary.fixtures * 100 : 0;
  summary.exactHitRateCi95 = rateInterval(summary.exactHits, summary.fixtures);
  summary.outcomeHitRateCi95 = rateInterval(summary.correctOutcomes, summary.fixtures);
  return summary;
}

function binaryComparison(
  scored: readonly V10ScoredRow[],
  hit: (row: V10ScoredRow, arm: "v10" | "comparator") => boolean,
): V10BinaryPairedComparison {
  const v10OnlyCorrect = scored.filter((row) => hit(row, "v10") && !hit(row, "comparator")).length;
  const comparatorOnlyCorrect = scored.filter((row) => !hit(row, "v10") && hit(row, "comparator")).length;
  const pairedT = pairedComparison(scored.map((row) =>
    (Number(hit(row, "v10")) - Number(hit(row, "comparator"))) * 100));
  return {
    fixtures: scored.length,
    v10OnlyCorrect,
    comparatorOnlyCorrect,
    differencePercentagePoints: pairedT.meanDifference,
    ci95PercentagePoints: pairedT.ci95,
    mcNemarPValue: exactMcNemarPValue(comparatorOnlyCorrect, v10OnlyCorrect),
    pairedT,
  };
}

function pointsComparison(scored: readonly V10ScoredRow[], comparator: "v6" | "v8"): PairedComparison {
  return pairedComparison(scored.map((row) =>
    comparator === "v6" ? row.v10Points - row.v6Points : row.v10Points - row.v8Points));
}

/** Score a selection only after its weight has been frozen by the meta-model. */
export function scoreV10Selection(
  bundle: V10PredictionBundle,
  selection: V10Selection,
): V10ScoredRow {
  const row = bundle.row;
  const v6 = bundle.reference.v6;
  const v8 = bundle.reference;
  const v10 = selection.pick;
  const v6Prediction = predictionFor(row, "V6: HYBRID MARKET", v6);
  const v8Prediction = predictionFor(row, "V8: NO-CHEAT ENSEMBLE", v8);
  const v10Prediction = predictionFor(row, V10_CATEGORY, v10);
  const actualOutcome = outcomeOfActual(row.actual);
  return {
    row,
    v6,
    v8,
    v10,
    v6Prediction,
    v8Prediction,
    v10Prediction,
    v6Points: pointsFor(v6Prediction, row.actual),
    v8Points: pointsFor(v8Prediction, row.actual),
    v10Points: pointsFor(v10Prediction, row.actual),
    v6OutcomeHit: v6.outcome === actualOutcome,
    v8OutcomeHit: v8.outcome === actualOutcome,
    v10OutcomeHit: v10.outcome === actualOutcome,
  };
}

/** Score precomputed bundles without recomputing any candidate predictions. */
export function scoreV10Bundles(
  bundles: readonly V10PredictionBundle[],
  metaModel: V10MetaModel,
): V10ScoredRow[] {
  return bundles.map((bundle) => {
    // This call is deliberately before scoreV10Selection reads row.actual.
    const selection = selectV10Prediction(bundle, metaModel);
    return scoreV10Selection(bundle, selection);
  });
}

/** Build candidates and select V10 weight without reading actual results. */
export function scoreV10Rows(
  rows: readonly V10ReplayRow[],
  baseModel: ConstitutionGuardedModel,
  metaModel: V10MetaModel,
): V10ScoredRow[] {
  const bundles = rows.map((row) => createV10PredictionBundle(row, baseModel));
  return scoreV10Bundles(bundles, metaModel);
}

export function compareV10Rows(scored: readonly V10ScoredRow[]): V10PairedReport {
  const v6 = emptySummary();
  const v8 = emptySummary();
  const v10 = emptySummary();
  for (const row of scored) {
    addResult(v6, row.v6Points, row.v6OutcomeHit);
    addResult(v8, row.v8Points, row.v8OutcomeHit);
    addResult(v10, row.v10Points, row.v10OutcomeHit);
  }
  finishSummary(v6);
  finishSummary(v8);
  finishSummary(v10);
  const comparison = (comparator: "v6" | "v8"): V10PairedComparison => ({
    points: pointsComparison(scored, comparator),
    exact: binaryComparison(scored, (row, arm) => {
      const points = arm === "v10" ? row.v10Points : comparator === "v6" ? row.v6Points : row.v8Points;
      return points === 20;
    }),
    outcome: binaryComparison(scored, (row, arm) => {
      if (arm === "v10") return row.v10OutcomeHit;
      return comparator === "v6" ? row.v6OutcomeHit : row.v8OutcomeHit;
    }),
  });
  return {
    fixtures: scored.length,
    fixtureIds: scored.map((row) => row.row.id),
    v6,
    v8,
    v10,
    v10VsV6: comparison("v6"),
    v10VsV8: comparison("v8"),
  };
}
