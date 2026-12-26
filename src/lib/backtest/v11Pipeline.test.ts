import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES, type ConstitutionFeatureSet } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import type { ArchivedDecisionMarket } from "./v6Archive";
import type { V6Outcome } from "../v6-predictor";
import {
  calculateV11Variance,
  createV11PredictionBundle,
  selectV11ConsensusOutcome,
  selectV11Prediction,
  type V11PredictionBundle,
} from "./v11Ensemble";
import {
  makeV11FrozenPipeline,
  selectV11Threshold,
  validateV11FrozenPipeline,
} from "./v11Pipeline";
import {
  V11_ASSESSMENT_CRITERION,
  V11_ENSEMBLE_WEIGHT,
  V11_EXACT_NON_INFERIORITY_MARGIN_PP,
  V11_FALLBACK_THRESHOLD,
  V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
  V11_SELECTION_CRITERION,
  V11_THRESHOLD_CANDIDATES,
  V11_THRESHOLD_SELECTION_FOLD_CUTOFFS,
  V11_VARIANCE_METRIC,
} from "./v11Protocol";
import {
  compareV11Rows,
  scoreV11Rows,
  serializeV11DiagnosticRows,
  V11_DIAGNOSTIC_ROW_SPLIT,
  verifyV11Baseline,
  type V11ReplayRow,
} from "./v11Replay";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });

function replayRow(id: string, predictionAt: string, actual: [number, number] = [0, 0]): V11ReplayRow {
  const odds = { home: 2.2, draw: 3.4, away: 3.1 };
  const market: ArchivedDecisionMarket = {
    fixtureId: id,
    bookmaker: "book",
    odds,
    probabilities: [0.45, 0.3, 0.25],
    overround: 1.07,
    observedAt: predictionAt,
    timestampBasis: "source-reported",
    source: "test",
  };
  const features: ConstitutionFeatureSet = {
    values: [...syntheticRows(1)[0]!.features],
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    observationAudit: [],
  };
  return {
    id,
    home: "Home",
    away: "Away",
    kickoffAt: new Date(Date.parse(predictionAt) + 2 * 60 * 60 * 1000).toISOString(),
    predictionAt,
    actual,
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    features,
    split: "non_epl_validation",
  };
}

function outcomeOfScoreline(scoreline: string): V6Outcome {
  const [home, away] = scoreline.split("-").map(Number);
  return home! > away! ? "H" : home! < away! ? "A" : "D";
}

function actualOfScoreline(scoreline: string): [number, number] {
  const [home, away] = scoreline.split("-").map(Number);
  return [home!, away!];
}

function bundleWithSafety(row: V11ReplayRow, safetyScoreline?: string): V11PredictionBundle {
  const bundle = createV11PredictionBundle(row, model);
  bundle.varianceScore = 0.5;
  if (safetyScoreline) {
    bundle.safetyPick = {
      ...bundle.reference,
      scoreline: safetyScoreline,
      outcome: outcomeOfScoreline(safetyScoreline),
    };
  }
  return bundle;
}

function differentScoreline(reference: string, preferred: string): string {
  return reference === preferred ? "2-0" : preferred;
}

describe("V11 variance and deterministic safety policy", () => {
  it("uses total variation after normalization and strict V > tau switching", () => {
    expect(calculateV11Variance(
      { H: 2, D: 1, A: 1 },
      { H: 1, D: 1, A: 2 },
    )).toBeCloseTo(0.25, 12);
    expect(calculateV11Variance(
      { H: 0.5, D: 0.3, A: 0.2 },
      { H: 0.2, D: 0.3, A: 0.5 },
    )).toBeCloseTo(0.3, 12);
    expect(calculateV11Variance({ H: Number.NaN, D: 0, A: 1 }, { H: 1, D: 0, A: 0 })).toBeNull();

    const row = replayRow("branch", "2020-01-02T18:00:00.000Z");
    const bundle = bundleWithSafety(row, "0-0");
    const atBoundary = selectV11Prediction(bundle, 0.5);
    expect(atBoundary.usedSafety).toBe(false);
    expect(atBoundary.pick.scoreline).toBe(bundle.reference.scoreline);
    const aboveBoundary = selectV11Prediction(bundle, 0.45);
    expect(aboveBoundary.usedSafety).toBe(true);
    expect(aboveBoundary.pick.scoreline).toBe("0-0");
    const fallback = selectV11Prediction(bundle, V11_FALLBACK_THRESHOLD);
    expect(fallback.usedFallback).toBe(true);
    expect(fallback.pick.scoreline).toBe(bundle.reference.scoreline);
    expect(() => selectV11Prediction(bundle, Number.NaN)).toThrow(/Invalid V11 threshold/);
  });

  it("uses argmax of the lower envelope and a deterministic H/D/A tie-break", () => {
    const consensus = selectV11ConsensusOutcome(
      { H: 0.6, D: 0.3, A: 0.1 },
      { H: 0.2, D: 0.4, A: 0.4 },
    );
    expect(consensus?.outcome).toBe("D");
    expect(consensus?.probabilities.H).toBeCloseTo(0.2, 12);
    expect(consensus?.probabilities.D).toBeCloseTo(0.3, 12);
    expect(consensus?.probabilities.A).toBeCloseTo(0.1, 12);
    const tied = selectV11ConsensusOutcome(
      { H: 0.5, D: 0.5, A: 0 },
      { H: 0.5, D: 0.5, A: 0 },
    );
    expect(tied?.outcome).toBe("H");
  });
});

describe("V11 paired replay and threshold selection", () => {
  it("scores identical V6/V8 comparator rows and preserves causal predictions", () => {
    const rows = [
      replayRow("one", "2020-01-02T18:00:00.000Z", [2, 0]),
      replayRow("two", "2020-01-03T18:00:00.000Z", [0, 0]),
    ];
    const scored = scoreV11Rows(rows, model, 1, false);
    const report = compareV11Rows(scored);
    expect(report.fixtures).toBe(2);
    expect(report.v11.totalPoints).toBe(report.v8.totalPoints);
    expect(scored.every((row) => row.v11.scoreline === row.v8.scoreline)).toBe(true);
    expect(verifyV11Baseline(rows, model, scored)).toEqual({
      byteIdentical: true,
      reportByteIdentical: true,
      rowByteIdentical: true,
      comparedRows: 2,
    });
    const diagnosticRows = serializeV11DiagnosticRows(scored);
    expect(diagnosticRows.every((row) => (row.row as { split: string }).split === V11_DIAGNOSTIC_ROW_SPLIT)).toBe(true);
    expect(scored.every((row, index) => row.row.split === rows[index]!.split)).toBe(true);

    const first = scoreV11Rows([rows[0]!], model, 0)[0]!;
    const changedActual = { ...rows[0]!, actual: [0, 2] as [number, number] };
    const second = scoreV11Rows([changedActual], model, 0)[0]!;
    expect(second.v11.scoreline).toBe(first.v11.scoreline);
    expect(second.v11.outcome).toBe(first.v11.outcome);
  });

  it("does not use the later assessment fold to reject or retune a selected threshold", () => {
    const selectionRow = replayRow("selection", "2020-01-02T18:00:00.000Z");
    const assessmentRow = replayRow("assessment", "2021-01-02T18:00:00.000Z");
    const selection = bundleWithSafety(selectionRow);
    const assessment = bundleWithSafety(assessmentRow);
    const selectionSafety = differentScoreline(selection.reference.scoreline, "0-0");
    const assessmentSafety = differentScoreline(assessment.reference.scoreline, "1-1");
    selection.safetyPick = {
      ...selection.reference,
      scoreline: selectionSafety,
      outcome: outcomeOfScoreline(selectionSafety),
    };
    assessment.safetyPick = {
      ...assessment.reference,
      scoreline: assessmentSafety,
      outcome: outcomeOfScoreline(assessmentSafety),
    };
    // On the selection fold the safety pick is exact, so thresholds below 0.50
    // qualify. On the later fold V8 is exact while the safety pick is not.
    selectionRow.actual = actualOfScoreline(selectionSafety);
    assessmentRow.actual = actualOfScoreline(assessment.reference.scoreline);

    const result = selectV11Threshold([selection], [assessment]);
    expect(result.candidates).toHaveLength(21);
    expect(result.selectedThreshold).toBe(0.45);
    expect(result.dynamicApproved).toBe(true);
    expect(result.assessmentGatePassed).toBe(false);
    expect(result.fallbackReason).toBeNull();
    expect(result.assessmentReport.v11.totalPoints).toBeLessThan(result.assessmentReport.v8.totalPoints);
  });

  it("falls back to tau=1 only when no selection-fold threshold qualifies", () => {
    const selectionRow = replayRow("fallback-selection", "2020-01-02T18:00:00.000Z", [2, 0]);
    const assessmentRow = replayRow("fallback-assessment", "2021-01-02T18:00:00.000Z", [0, 0]);
    const selection = bundleWithSafety(selectionRow);
    const assessment = bundleWithSafety(assessmentRow);
    selection.safetyPick = selection.reference;
    assessment.safetyPick = assessment.reference;

    const result = selectV11Threshold([selection], [assessment]);
    expect(result.selectedThreshold).toBe(1);
    expect(result.dynamicApproved).toBe(false);
    expect(result.selectedCandidate).toBeNull();
    expect(result.fallbackReason).toBe("no_selection_fold_threshold_qualified");
    expect(result.candidates.every((candidate) => !candidate.eligible)).toBe(true);
    expect(result.selectionReport.v11.totalPoints).toBe(result.selectionReport.v8.totalPoints);

    const artifact = makeV11FrozenPipeline({
      trainingArchiveSha256: "training-hash",
      baseModel: model,
      selectedThreshold: result.selectedThreshold,
      dynamicApproved: result.dynamicApproved,
      varianceMetric: V11_VARIANCE_METRIC,
      thresholdGrid: [...V11_THRESHOLD_CANDIDATES],
      fallbackThreshold: V11_FALLBACK_THRESHOLD,
      ensembleWeight: V11_ENSEMBLE_WEIGHT,
      exactNonInferiorityMarginPP: V11_EXACT_NON_INFERIORITY_MARGIN_PP,
      sameHoldoutMassiveMeanPoints: V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
      training: {
        innerTrainFixtures: 1,
        thresholdSelectionFixtures: 1,
        thresholdSelectionFoldCutoffs: [...V11_THRESHOLD_SELECTION_FOLD_CUTOFFS],
        thresholdAssessmentFixtures: 1,
        finalFitFixtures: model.trainingFixtures,
        causalObservationsChecked: 0,
        skippedByReason: {},
      },
      selection: {
        criterion: V11_SELECTION_CRITERION,
        assessmentCriterion: V11_ASSESSMENT_CRITERION,
        selectedCandidate: result.selectedCandidate,
        candidates: result.candidates,
        selectionReport: result.selectionReport,
        assessmentReport: result.assessmentReport,
        assessmentGatePassed: result.assessmentGatePassed,
        fallbackReason: result.fallbackReason,
      },
    });
    expect(() => validateV11FrozenPipeline(artifact, "training-hash")).not.toThrow();
    expect(() => validateV11FrozenPipeline({ ...artifact, selectedThreshold: 0 }, "training-hash")).toThrow(/integrity|invalid/);
  });
});
