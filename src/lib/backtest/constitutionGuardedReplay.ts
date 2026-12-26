// Pure paired replay for the experimental Constitution-Guarded ML arm.
//
// V6 and the ML arm are scored on exactly the rows passed to this module. The
// prediction callback receives only the row's pre-match features and market;
// actual scores are used exclusively by the scoring functions below.

import { DEFAULT_RHO } from "../data/dixonColes";
import { wilsonInterval } from "../engine/stats";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import {
  pickV6Hybrid,
  V6_CATEGORY,
  type V6Pick,
  type V6Outcome,
} from "../v6-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import {
  pairedComparison,
  exactMcNemarPValue,
  type PairedComparison,
} from "./v5Replay";
import {
  CONSTITUTION_CATEGORY,
  type ConstitutionGuardedPick,
} from "./constitutionGuardedModel";
import type { ConstitutionFeatureSet } from "./constitutionGuardedFeatures";

export type ConstitutionSplit = "development_train" | "development_validation" | "untouched_holdout";

export interface ConstitutionGuardedReplayRow {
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
  split: ConstitutionSplit;
}

export interface ConstitutionGuardedScoredRow {
  row: ConstitutionGuardedReplayRow;
  v6: V6Pick;
  v6Prediction: Prediction;
  ml: ConstitutionGuardedPick;
  mlPrediction: Prediction;
  v6Points: number;
  mlPoints: number;
  v6OutcomeHit: boolean;
  mlOutcomeHit: boolean;
}

export interface ConstitutionArmSummary {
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

export interface ConstitutionBinaryPairedComparison {
  fixtures: number;
  mlOnlyCorrect: number;
  v6OnlyCorrect: number;
  /** ML minus V6, in percentage points. */
  differencePercentagePoints: number;
  ci95PercentagePoints: [number, number] | null;
  /** Exact two-sided McNemar test on discordant fixtures. */
  mcNemarPValue: number;
  /** Paired t interval/p-value for the binary difference, as a secondary view. */
  pairedT: PairedComparison;
}

export interface ConstitutionPairedReport {
  fixtures: number;
  fixtureIds: string[];
  v6: ConstitutionArmSummary;
  ml: ConstitutionArmSummary;
  /** ML minus V6 points. */
  points: PairedComparison;
  exact: ConstitutionBinaryPairedComparison;
  outcome: ConstitutionBinaryPairedComparison;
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

function emptySummary(): ConstitutionArmSummary {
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

function addResult(
  summary: ConstitutionArmSummary,
  points: number,
  outcomeHit: boolean,
): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
}

function finishSummary(summary: ConstitutionArmSummary): ConstitutionArmSummary {
  summary.exactHitRate = summary.fixtures > 0 ? summary.exactHits / summary.fixtures * 100 : 0;
  summary.outcomeHitRate = summary.fixtures > 0 ? summary.correctOutcomes / summary.fixtures * 100 : 0;
  summary.exactHitRateCi95 = rateInterval(summary.exactHits, summary.fixtures);
  summary.outcomeHitRateCi95 = rateInterval(summary.correctOutcomes, summary.fixtures);
  return summary;
}

function binaryComparison(
  scored: readonly ConstitutionGuardedScoredRow[],
  hit: (row: ConstitutionGuardedScoredRow, arm: "ml" | "v6") => boolean,
): ConstitutionBinaryPairedComparison {
  const mlOnlyCorrect = scored.filter((row) => hit(row, "ml") && !hit(row, "v6")).length;
  const v6OnlyCorrect = scored.filter((row) => !hit(row, "ml") && hit(row, "v6")).length;
  const differences = scored.map((row) =>
    (Number(hit(row, "ml")) - Number(hit(row, "v6"))) * 100);
  const pairedT = pairedComparison(differences);
  return {
    fixtures: scored.length,
    mlOnlyCorrect,
    v6OnlyCorrect,
    differencePercentagePoints: pairedT.meanDifference,
    ci95PercentagePoints: pairedT.ci95,
    mcNemarPValue: exactMcNemarPValue(v6OnlyCorrect, mlOnlyCorrect),
    pairedT,
  };
}

/** Compare two arms on the identical scored-row intersection. */
export function compareConstitutionGuardedRows(
  scored: readonly ConstitutionGuardedScoredRow[],
): ConstitutionPairedReport {
  const v6 = emptySummary();
  const ml = emptySummary();
  for (const row of scored) {
    addResult(v6, row.v6Points, row.v6OutcomeHit);
    addResult(ml, row.mlPoints, row.mlOutcomeHit);
  }
  finishSummary(v6);
  finishSummary(ml);
  return {
    fixtures: scored.length,
    fixtureIds: scored.map((row) => row.row.id),
    v6,
    ml,
    points: pairedComparison(scored.map((row) => row.mlPoints - row.v6Points)),
    exact: binaryComparison(scored, (row, arm) =>
      (arm === "ml" ? row.mlPoints : row.v6Points) === 20),
    outcome: binaryComparison(scored, (row, arm) =>
      arm === "ml" ? row.mlOutcomeHit : row.v6OutcomeHit),
  };
}

/**
 * Score a valid prepared row set. Missing model/market inputs are errors rather
 * than silent substitutions; the CLI performs eligibility filtering first.
 */
export function scoreConstitutionGuardedRows(
  rows: readonly ConstitutionGuardedReplayRow[],
  predict: (row: ConstitutionGuardedReplayRow) => ConstitutionGuardedPick | null,
  options: { rho?: number; maxGoals?: number } = {},
): ConstitutionGuardedScoredRow[] {
  const rho = options.rho ?? DEFAULT_RHO;
  const maxGoals = options.maxGoals ?? 10;
  return rows.map((row) => {
    const v6 = pickV6Hybrid(row.homeXg, row.awayXg, row.market.odds, rho, maxGoals);
    const ml = predict(row);
    if (!v6) throw new Error(`V6 prediction unavailable for ${row.id}.`);
    if (!ml) throw new Error(`Constitution-Guarded prediction unavailable for ${row.id}.`);
    const v6Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: V6_CATEGORY,
      Prediction: v6.scoreline,
      Target_Pts: 20,
    };
    const mlPrediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: CONSTITUTION_CATEGORY,
      Prediction: ml.scoreline,
      Target_Pts: 20,
    };
    const v6Points = pointsFor(v6Prediction, row.actual);
    const mlPoints = pointsFor(mlPrediction, row.actual);
    return {
      row,
      v6,
      v6Prediction,
      ml,
      mlPrediction,
      v6Points,
      mlPoints,
      v6OutcomeHit: outcomeOfPrediction(v6Prediction) === outcomeOfActual(row.actual),
      mlOutcomeHit: outcomeOfPrediction(mlPrediction) === outcomeOfActual(row.actual),
    };
  });
}

/** V6-only summary for the full archive population, without manufacturing ML rows. */
export function summarizeV6Rows(rows: readonly ConstitutionGuardedReplayRow[]): ConstitutionArmSummary {
  const summary = emptySummary();
  for (const row of rows) {
    const pick = pickV6Hybrid(row.homeXg, row.awayXg, row.market.odds);
    if (!pick) throw new Error(`V6 prediction unavailable for ${row.id}.`);
    const prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: V6_CATEGORY,
      Prediction: pick.scoreline,
      Target_Pts: 20,
    };
    const points = pointsFor(prediction, row.actual);
    addResult(summary, points, outcomeOfPrediction(prediction) === outcomeOfActual(row.actual));
  }
  return finishSummary(summary);
}
