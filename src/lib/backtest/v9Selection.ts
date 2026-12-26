// Non-EPL-only V9 weight selection. No holdout row or holdout result is an
// input to this module; the caller is responsible for supplying validation rows.

import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  V9_SELECTION_CRITERION,
  V9_WEIGHT_CANDIDATES,
} from "./v9Protocol";
import {
  compareV9Rows,
  scoreV9Rows,
  type V9PairedReport,
  type V9ReplayRow,
} from "./v9Replay";

export interface V9WeightCandidateSummary {
  v6Weight: number;
  mlWeight: number;
  fixtures: number;
  v6Points: number;
  v8Points: number;
  v9Points: number;
  v9OutcomeHitRatePercent: number;
  v9VsV8PointsMean: number;
  v9VsV8PointsCi95: [number, number] | null;
  v9VsV8PointsPValue: number | null;
}

export interface V9WeightSelection {
  selectedV6Weight: number;
  selectedMlWeight: number;
  selectionCriterion: string;
  candidates: V9WeightCandidateSummary[];
  selectedValidationReport: V9PairedReport;
}

function candidateSummary(report: V9PairedReport, v6Weight: number): V9WeightCandidateSummary {
  return {
    v6Weight,
    mlWeight: 1 - v6Weight,
    fixtures: report.fixtures,
    v6Points: report.v6.totalPoints,
    v8Points: report.v8.totalPoints,
    v9Points: report.v9.totalPoints,
    v9OutcomeHitRatePercent: report.v9.outcomeHitRate,
    v9VsV8PointsMean: report.v9VsV8.points.meanDifference,
    v9VsV8PointsCi95: report.v9VsV8.points.ci95,
    v9VsV8PointsPValue: report.v9VsV8.points.pValue,
  };
}

function isBetter(
  candidate: V9WeightCandidateSummary,
  selected: V9WeightCandidateSummary | null,
): boolean {
  if (!selected) return true;
  // Validation fixtures are identical across candidates, so maximizing total
  // realized points is equivalent to maximizing mean points per fixture.
  if (candidate.v9Points > selected.v9Points + 1e-12) return true;
  if (Math.abs(candidate.v9Points - selected.v9Points) > 1e-12) return false;
  const candidateDistance = Math.abs(candidate.v6Weight - 0.5);
  const selectedDistance = Math.abs(selected.v6Weight - 0.5);
  if (Math.abs(candidateDistance - selectedDistance) > 1e-12) {
    return candidateDistance < selectedDistance;
  }
  return candidate.v6Weight < selected.v6Weight;
}

/**
 * Evaluate the frozen grid against non-EPL validation only. The returned
 * selected report is a development diagnostic, not an out-of-sample estimate.
 */
export function selectV9Weight(
  validationRows: readonly V9ReplayRow[],
  trainModel: ConstitutionGuardedModel,
): V9WeightSelection {
  if (validationRows.length === 0) throw new Error("V9 weight selection requires non-empty validation rows.");
  const candidates: V9WeightCandidateSummary[] = [];
  let selected: V9WeightCandidateSummary | null = null;
  let selectedValidationReport: V9PairedReport | null = null;
  for (const v6Weight of V9_WEIGHT_CANDIDATES) {
    const report = compareV9Rows(scoreV9Rows(validationRows, trainModel, v6Weight));
    const candidate = candidateSummary(report, v6Weight);
    candidates.push(candidate);
    if (isBetter(candidate, selected)) {
      selected = candidate;
      selectedValidationReport = report;
    }
  }
  if (!selected || !selectedValidationReport) throw new Error("V9 weight grid produced no selection.");
  return {
    selectedV6Weight: selected.v6Weight,
    selectedMlWeight: selected.mlWeight,
    selectionCriterion: V9_SELECTION_CRITERION,
    candidates,
    selectedValidationReport,
  };
}
