// Pure paired replay for V11. Branch selection is completed before actual
// results are read. The V6/V8 comparator uses the existing V8 replay path.

import { wilsonInterval } from "../engine/stats";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import type { V6Outcome, V6Pick } from "../v6-predictor";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  exactMcNemarPValue,
  pairedComparison,
  type PairedComparison,
} from "./v5Replay";
import {
  compareV8Rows,
  scoreV8Rows,
  type V8ArmSummary,
  type V8ReplayRow,
  type V8ScoredRow,
} from "./v8Replay";
import { V8_CATEGORY } from "./v8Ensemble";
import {
  createV11PredictionBundle,
  selectV11Prediction,
  V11_CATEGORY,
  type V11PredictionBundle,
  type V11Pick,
  type V11Selection,
} from "./v11Ensemble";

export type V11ReplayRow = V8ReplayRow;
export type V11ArmSummary = V8ArmSummary;

/** Report-only label: the supplied 2021-22/2022-23 archive is not fresh for V11. */
export const V11_DIAGNOSTIC_ROW_SPLIT = "same_holdout_diagnostic" as const;

/**
 * Serialize diagnostic rows without changing the internal V8 replay objects.
 * The internal V8 enum predates V11 and must not be allowed to relabel this
 * already-used archive as a fresh exam in the public report.
 */
export function serializeV11DiagnosticRows(
  scored: readonly V11ScoredRow[],
): Record<string, unknown>[] {
  return scored.map((row) => ({
    ...row,
    row: { ...row.row, split: V11_DIAGNOSTIC_ROW_SPLIT },
  }));
}

export interface V11ScoredRow extends V8ScoredRow {
  v11: V11Pick;
  v11Prediction: Prediction;
  v11Points: number;
  v11OutcomeHit: boolean;
  selection: V11Selection;
}

export interface V11BinaryPairedComparison {
  fixtures: number;
  v11OnlyCorrect: number;
  comparatorOnlyCorrect: number;
  differencePercentagePoints: number;
  ci95PercentagePoints: [number, number] | null;
  mcNemarPValue: number;
  pairedT: PairedComparison;
}

export interface V11PairedComparison {
  points: PairedComparison;
  exact: V11BinaryPairedComparison;
  outcome: V11BinaryPairedComparison;
}

export interface V11PairedReport {
  fixtures: number;
  fixtureIds: string[];
  v6: V11ArmSummary;
  v8: V11ArmSummary;
  v11: V11ArmSummary;
  v11VsV6: V11PairedComparison;
  v11VsV8: V11PairedComparison;
}

export interface V11BaselineVerification {
  byteIdentical: boolean;
  reportByteIdentical: boolean;
  rowByteIdentical: boolean;
  comparedRows: number;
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

function predictionFor(row: V11ReplayRow, category: string, scoreline: string): Prediction {
  return {
    Match: `${row.home} vs ${row.away}`,
    Category: category,
    Prediction: scoreline,
    Target_Pts: 20,
  };
}

function rateInterval(hits: number, fixtures: number): [number, number] {
  if (fixtures === 0) return [0, 0];
  const interval = wilsonInterval(hits / fixtures, fixtures, 1.96);
  return [interval.lower * 100, interval.upper * 100];
}

function emptySummary(): V11ArmSummary {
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

function addResult(summary: V11ArmSummary, points: number, outcomeHit: boolean): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
}

function finishSummary(summary: V11ArmSummary): V11ArmSummary {
  summary.exactHitRate = summary.fixtures > 0 ? summary.exactHits / summary.fixtures * 100 : 0;
  summary.outcomeHitRate = summary.fixtures > 0 ? summary.correctOutcomes / summary.fixtures * 100 : 0;
  summary.exactHitRateCi95 = rateInterval(summary.exactHits, summary.fixtures);
  summary.outcomeHitRateCi95 = rateInterval(summary.correctOutcomes, summary.fixtures);
  return summary;
}

/** Recreate the V8 row from a bundle's reference pick for development folds. */
function scoreReferenceBundle(bundle: V11PredictionBundle): V8ScoredRow {
  const row = bundle.row;
  const v8 = bundle.reference;
  const v6 = v8.v6;
  const v6Prediction = predictionFor(row, "V6: HYBRID MARKET", v6.scoreline);
  const v8Prediction = predictionFor(row, V8_CATEGORY, v8.scoreline);
  const actualOutcome = outcomeOfActual(row.actual);
  return {
    row,
    v6,
    v8,
    v6Prediction,
    v8Prediction,
    v6Points: pointsFor(v6Prediction, row.actual),
    v8Points: pointsFor(v8Prediction, row.actual),
    v6OutcomeHit: outcomeOfPrediction(v6Prediction) === actualOutcome,
    v8OutcomeHit: outcomeOfPrediction(v8Prediction) === actualOutcome,
  };
}

function combineSelection(
  bundle: V11PredictionBundle,
  selection: V11Selection,
  baseline: V8ScoredRow,
): V11ScoredRow {
  if (baseline.row.id !== bundle.row.id) {
    throw new Error(`V11 baseline row mismatch for ${bundle.row.id}.`);
  }
  const v11Prediction = predictionFor(bundle.row, V11_CATEGORY, selection.pick.scoreline);
  return {
    ...baseline,
    v11: selection.pick,
    v11Prediction,
    v11Points: pointsFor(v11Prediction, bundle.row.actual),
    v11OutcomeHit: outcomeOfPrediction(v11Prediction) === outcomeOfActual(bundle.row.actual),
    selection,
  };
}

function combineSelections(
  bundles: readonly V11PredictionBundle[],
  selections: readonly V11Selection[],
  baseline?: readonly V8ScoredRow[],
): V11ScoredRow[] {
  if (bundles.length !== selections.length || (baseline && baseline.length !== bundles.length)) {
    throw new Error("V11 prediction, selection, and baseline row counts differ.");
  }
  return bundles.map((bundle, index) => {
    const selection = selections[index];
    if (!selection) throw new Error(`V11 selection unavailable for ${bundle.row.id}.`);
    const base = baseline?.[index] ?? scoreReferenceBundle(bundle);
    return combineSelection(bundle, selection, base);
  });
}

/** Score precomputed development bundles after all branch selections exist. */
export function scoreV11Bundles(
  bundles: readonly V11PredictionBundle[],
  threshold: number,
  dynamicApproved = true,
): V11ScoredRow[] {
  const selections = bundles.map((bundle) => selectV11Prediction(bundle, threshold, dynamicApproved));
  return combineSelections(bundles, selections);
}

/** Score rows with the actual V8 replay path as the byte-identical comparator. */
export function scoreV11Rows(
  rows: readonly V11ReplayRow[],
  baseModel: ConstitutionGuardedModel,
  threshold: number,
  dynamicApproved = true,
): V11ScoredRow[] {
  const bundles = rows.map((row) => createV11PredictionBundle(row, baseModel));
  // Selection is deliberately completed before scoreV8Rows reads actuals.
  const selections = bundles.map((bundle) => selectV11Prediction(bundle, threshold, dynamicApproved));
  const baseline = scoreV8Rows(rows, baseModel);
  return combineSelections(bundles, selections, baseline);
}

function binaryComparison(
  scored: readonly V11ScoredRow[],
  hit: (row: V11ScoredRow, arm: "v11" | "comparator") => boolean,
): V11BinaryPairedComparison {
  const v11OnlyCorrect = scored.filter((row) => hit(row, "v11") && !hit(row, "comparator")).length;
  const comparatorOnlyCorrect = scored.filter((row) => !hit(row, "v11") && hit(row, "comparator")).length;
  const pairedT = pairedComparison(scored.map((row) =>
    (Number(hit(row, "v11")) - Number(hit(row, "comparator"))) * 100));
  return {
    fixtures: scored.length,
    v11OnlyCorrect,
    comparatorOnlyCorrect,
    differencePercentagePoints: pairedT.meanDifference,
    ci95PercentagePoints: pairedT.ci95,
    mcNemarPValue: exactMcNemarPValue(comparatorOnlyCorrect, v11OnlyCorrect),
    pairedT,
  };
}

function pointsComparison(
  scored: readonly V11ScoredRow[],
  comparator: "v6" | "v8",
): PairedComparison {
  return pairedComparison(scored.map((row) =>
    comparator === "v6" ? row.v11Points - row.v6Points : row.v11Points - row.v8Points));
}

export function compareV11Rows(scored: readonly V11ScoredRow[]): V11PairedReport {
  // Reuse V8's own summary implementation for an exact comparator check.
  const baseline = compareV8Rows(scored);
  const v11 = emptySummary();
  for (const row of scored) addResult(v11, row.v11Points, row.v11OutcomeHit);
  finishSummary(v11);
  const comparison = (comparator: "v6" | "v8"): V11PairedComparison => ({
    points: pointsComparison(scored, comparator),
    exact: binaryComparison(scored, (row, arm) => {
      const points = arm === "v11" ? row.v11Points : comparator === "v6" ? row.v6Points : row.v8Points;
      return points === 20;
    }),
    outcome: binaryComparison(scored, (row, arm) => {
      if (arm === "v11") return row.v11OutcomeHit;
      return comparator === "v6" ? row.v6OutcomeHit : row.v8OutcomeHit;
    }),
  });
  return {
    fixtures: scored.length,
    fixtureIds: scored.map((row) => row.row.id),
    v6: baseline.v6,
    v8: baseline.v8,
    v11,
    v11VsV6: comparison("v6"),
    v11VsV8: comparison("v8"),
  };
}

function baselineRowPayload(row: V8ScoredRow): Record<string, unknown> {
  return {
    row: row.row,
    v6: row.v6,
    v8: row.v8,
    v6Prediction: row.v6Prediction,
    v8Prediction: row.v8Prediction,
    v6Points: row.v6Points,
    v8Points: row.v8Points,
    v6OutcomeHit: row.v6OutcomeHit,
    v8OutcomeHit: row.v8OutcomeHit,
  };
}

/** Fail closed unless the V6/V8 report and every comparator row are identical. */
export function verifyV11Baseline(
  rows: readonly V11ReplayRow[],
  baseModel: ConstitutionGuardedModel,
  scored: readonly V11ScoredRow[],
): V11BaselineVerification {
  const baseline = scoreV8Rows(rows, baseModel);
  const baselineReport = compareV8Rows(baseline);
  const v11BaselineReport = compareV8Rows(scored);
  const reportByteIdentical = JSON.stringify(baselineReport) === JSON.stringify(v11BaselineReport);
  const rowByteIdentical = baseline.length === scored.length && scored.every((row, index) => {
    const base = baseline[index];
    return base && JSON.stringify(baselineRowPayload(row)) === JSON.stringify(baselineRowPayload(base));
  });
  const byteIdentical = reportByteIdentical && rowByteIdentical;
  if (!byteIdentical) {
    throw new Error(`V11 V6/V8 baseline is not byte-identical (report=${reportByteIdentical}, rows=${rowByteIdentical}).`);
  }
  return { byteIdentical, reportByteIdentical, rowByteIdentical, comparedRows: scored.length };
}
