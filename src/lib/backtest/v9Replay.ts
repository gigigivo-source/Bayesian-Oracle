// Pure paired replay for the experimental V9 optimized smart ensemble.
// V6 and V8 are scored by the existing V8 replay path; V9 uses the same rows,
// model, and actual results only after prediction.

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
import {
  scoreV8Rows,
  type V8ArmSummary,
  type V8ReplayRow,
} from "./v8Replay";
import type { V8Pick } from "./v8Ensemble";
import {
  predictV9Ensemble,
  V9_CATEGORY,
  type V9Pick,
} from "./v9Ensemble";

export type V9ReplayRow = V8ReplayRow;
export type V9ArmSummary = V8ArmSummary;

export interface V9ScoredRow {
  row: V9ReplayRow;
  v6: V6Pick;
  v8: V8Pick;
  v9: V9Pick;
  v6Prediction: Prediction;
  v8Prediction: Prediction;
  v9Prediction: Prediction;
  v6Points: number;
  v8Points: number;
  v9Points: number;
  v6OutcomeHit: boolean;
  v8OutcomeHit: boolean;
  v9OutcomeHit: boolean;
}

export interface V9BinaryPairedComparison {
  fixtures: number;
  v9OnlyCorrect: number;
  comparatorOnlyCorrect: number;
  /** V9 minus comparator, in percentage points. */
  differencePercentagePoints: number;
  ci95PercentagePoints: [number, number] | null;
  mcNemarPValue: number;
  pairedT: PairedComparison;
}

export interface V9PairedComparison {
  points: PairedComparison;
  exact: V9BinaryPairedComparison;
  outcome: V9BinaryPairedComparison;
}

export interface V9PairedReport {
  fixtures: number;
  fixtureIds: string[];
  v6: V9ArmSummary;
  v8: V9ArmSummary;
  v9: V9ArmSummary;
  v9VsV6: V9PairedComparison;
  v9VsV8: V9PairedComparison;
}

function outcomeOfActual(actual: Actual): "H" | "D" | "A" {
  return actual[0] > actual[1] ? "H" : actual[0] < actual[1] ? "A" : "D";
}

function outcomeOfPrediction(prediction: Prediction): "H" | "D" | "A" {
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

function emptySummary(): V9ArmSummary {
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

function addResult(summary: V9ArmSummary, points: number, outcomeHit: boolean): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
}

function finishSummary(summary: V9ArmSummary): V9ArmSummary {
  summary.exactHitRate = summary.fixtures > 0 ? summary.exactHits / summary.fixtures * 100 : 0;
  summary.outcomeHitRate = summary.fixtures > 0 ? summary.correctOutcomes / summary.fixtures * 100 : 0;
  summary.exactHitRateCi95 = rateInterval(summary.exactHits, summary.fixtures);
  summary.outcomeHitRateCi95 = rateInterval(summary.correctOutcomes, summary.fixtures);
  return summary;
}

function binaryComparison(
  scored: readonly V9ScoredRow[],
  hit: (row: V9ScoredRow, arm: "v9" | "comparator") => boolean,
): V9BinaryPairedComparison {
  const v9OnlyCorrect = scored.filter((row) => hit(row, "v9") && !hit(row, "comparator")).length;
  const comparatorOnlyCorrect = scored.filter((row) => !hit(row, "v9") && hit(row, "comparator")).length;
  const pairedT = pairedComparison(scored.map((row) =>
    (Number(hit(row, "v9")) - Number(hit(row, "comparator"))) * 100));
  return {
    fixtures: scored.length,
    v9OnlyCorrect,
    comparatorOnlyCorrect,
    differencePercentagePoints: pairedT.meanDifference,
    ci95PercentagePoints: pairedT.ci95,
    mcNemarPValue: exactMcNemarPValue(comparatorOnlyCorrect, v9OnlyCorrect),
    pairedT,
  };
}

function pointsComparison(scored: readonly V9ScoredRow[], comparator: "v6" | "v8"): PairedComparison {
  return pairedComparison(scored.map((row) =>
    comparator === "v6" ? row.v9Points - row.v6Points : row.v9Points - row.v8Points));
}

/** Score V6, V8, and V9 on identical prepared rows with one fitted model. */
export function scoreV9Rows(
  rows: readonly V9ReplayRow[],
  model: ConstitutionGuardedModel,
  v6Weight: number,
): V9ScoredRow[] {
  // Reuse the frozen V8 path for the comparator, rather than maintaining a
  // second implementation of V6/V8 scoring.
  const v8Scored = scoreV8Rows(rows, model);
  return v8Scored.map((scored) => {
    const row = scored.row;
    const v9 = predictV9Ensemble(model, {
      homeXg: row.homeXg,
      awayXg: row.awayXg,
      features: row.features.values,
      market: row.market.odds,
    }, v6Weight);
    if (!v9) throw new Error(`V9 prediction unavailable for ${row.id} at V6 weight ${v6Weight}.`);
    const v9Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: V9_CATEGORY,
      Prediction: v9.scoreline,
      Target_Pts: 20,
    };
    const v9Points = pointsFor(v9Prediction, row.actual);
    return {
      row,
      v6: scored.v6,
      v8: scored.v8,
      v9,
      v6Prediction: scored.v6Prediction,
      v8Prediction: scored.v8Prediction,
      v9Prediction,
      v6Points: scored.v6Points,
      v8Points: scored.v8Points,
      v9Points,
      v6OutcomeHit: scored.v6OutcomeHit,
      v8OutcomeHit: scored.v8OutcomeHit,
      v9OutcomeHit: outcomeOfPrediction(v9Prediction) === outcomeOfActual(row.actual),
    };
  });
}

/** Compare V9 with both V6 and the frozen 50/50 V8 arm on the same rows. */
export function compareV9Rows(scored: readonly V9ScoredRow[]): V9PairedReport {
  const v6 = emptySummary();
  const v8 = emptySummary();
  const v9 = emptySummary();
  for (const row of scored) {
    addResult(v6, row.v6Points, row.v6OutcomeHit);
    addResult(v8, row.v8Points, row.v8OutcomeHit);
    addResult(v9, row.v9Points, row.v9OutcomeHit);
  }
  finishSummary(v6);
  finishSummary(v8);
  finishSummary(v9);
  const comparison = (comparator: "v6" | "v8"): V9PairedComparison => ({
    points: pointsComparison(scored, comparator),
    exact: binaryComparison(scored, (row, arm) => {
      const points = arm === "v9" ? row.v9Points : comparator === "v6" ? row.v6Points : row.v8Points;
      return points === 20;
    }),
    outcome: binaryComparison(scored, (row, arm) => {
      if (arm === "v9") return row.v9OutcomeHit;
      return comparator === "v6" ? row.v6OutcomeHit : row.v8OutcomeHit;
    }),
  });
  return {
    fixtures: scored.length,
    fixtureIds: scored.map((row) => row.row.id),
    v6,
    v8,
    v9,
    v9VsV6: comparison("v6"),
    v9VsV8: comparison("v8"),
  };
}
