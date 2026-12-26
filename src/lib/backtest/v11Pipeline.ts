// V11 non-EPL threshold selection and tamper-evident frozen-pipeline artifacts.

import { createHash } from "node:crypto";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import type { V11PredictionBundle } from "./v11Ensemble";
import {
  compareV11Rows,
  scoreV11Bundles,
  type V11PairedReport,
  type V11ScoredRow,
} from "./v11Replay";
import {
  V11_ASSESSMENT_CRITERION,
  V11_ENSEMBLE_WEIGHT,
  V11_EXACT_NON_INFERIORITY_MARGIN_PP,
  V11_FALLBACK_THRESHOLD,
  V11_FROZEN_PROTOCOL,
  V11_PROTOCOL_VERSION,
  V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
  V11_SELECTION_CRITERION,
  V11_THRESHOLD_CANDIDATES,
  V11_THRESHOLD_SELECTION_FOLD_CUTOFFS,
  V11_VARIANCE_METRIC,
} from "./v11Protocol";

export interface V11ThresholdCandidate {
  threshold: number;
  fixtures: number;
  v6Points: number;
  v8Points: number;
  v11Points: number;
  v11OutcomeHitRatePercent: number;
  v11ExactHitRatePercent: number;
  exactDifferencePP: number;
  exactNonInferior: boolean;
  beatsV8Points: boolean;
  validPredictions: boolean;
  eligible: boolean;
  safetyCount: number;
  pickChangeCount: number;
  fallbackCount: number;
  v11VsV8PointsMean: number;
  v11VsV8PointsCi95: [number, number] | null;
  v11VsV8PointsPValue: number | null;
  error?: string;
}

export interface V11ThresholdSelection {
  selectedThreshold: number;
  dynamicApproved: boolean;
  selectedCandidate: V11ThresholdCandidate | null;
  candidates: V11ThresholdCandidate[];
  selectionReport: V11PairedReport;
  assessmentReport: V11PairedReport;
  /** Descriptive only; this value never participates in threshold selection. */
  assessmentGatePassed: boolean;
  fallbackReason: string | null;
}

export interface V11FrozenPipeline {
  schemaVersion: 1;
  protocolVersion: string;
  protocolSha256: string;
  trainingArchiveSha256: string;
  pipelineSha256: string;
  baseModel: ConstitutionGuardedModel;
  selectedThreshold: number;
  dynamicApproved: boolean;
  varianceMetric: typeof V11_VARIANCE_METRIC;
  thresholdGrid: readonly number[];
  fallbackThreshold: number;
  ensembleWeight: number;
  exactNonInferiorityMarginPP: number;
  sameHoldoutMassiveMeanPoints: number;
  training: {
    innerTrainFixtures: number;
    thresholdSelectionFixtures: number;
    thresholdSelectionFoldCutoffs: readonly string[];
    thresholdAssessmentFixtures: number;
    finalFitFixtures: number;
    causalObservationsChecked: number;
    skippedByReason: Record<string, number>;
  };
  selection: {
    criterion: string;
    assessmentCriterion: string;
    selectedCandidate: V11ThresholdCandidate | null;
    candidates: V11ThresholdCandidate[];
    selectionReport: V11PairedReport;
    assessmentReport: V11PairedReport;
    assessmentGatePassed: boolean;
    fallbackReason: string | null;
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function v11ProtocolSha256(): string {
  return sha256(JSON.stringify(V11_FROZEN_PROTOCOL));
}

function pipelinePayload(artifact: V11FrozenPipeline): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...artifact };
  delete payload.pipelineSha256;
  return payload;
}

export function v11PipelineSha256(artifact: V11FrozenPipeline): string {
  return sha256(JSON.stringify(pipelinePayload(artifact)));
}

export function makeV11FrozenPipeline(
  input: Omit<V11FrozenPipeline, "schemaVersion" | "protocolVersion" | "protocolSha256" | "pipelineSha256">,
): V11FrozenPipeline {
  const artifact: V11FrozenPipeline = {
    schemaVersion: 1,
    protocolVersion: V11_PROTOCOL_VERSION,
    protocolSha256: v11ProtocolSha256(),
    ...input,
    pipelineSha256: "",
  };
  artifact.pipelineSha256 = v11PipelineSha256(artifact);
  return artifact;
}

function assertFiniteDeep(value: unknown, path: string): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Non-finite V11 pipeline value at ${path}.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertFiniteDeep(entry, `${path}[${index}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) assertFiniteDeep(entry, `${path}.${key}`);
  }
}

function sameArray(left: readonly unknown[], right: readonly unknown[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function validateV11FrozenPipeline(
  artifact: V11FrozenPipeline,
  trainingArchiveSha256: string,
): void {
  if (artifact.schemaVersion !== 1 || artifact.protocolVersion !== V11_PROTOCOL_VERSION ||
      artifact.protocolSha256 !== v11ProtocolSha256() ||
      artifact.trainingArchiveSha256 !== trainingArchiveSha256 ||
      artifact.varianceMetric !== V11_VARIANCE_METRIC ||
      artifact.fallbackThreshold !== V11_FALLBACK_THRESHOLD ||
      artifact.ensembleWeight !== V11_ENSEMBLE_WEIGHT ||
      artifact.exactNonInferiorityMarginPP !== V11_EXACT_NON_INFERIORITY_MARGIN_PP ||
      artifact.sameHoldoutMassiveMeanPoints !== V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS ||
      !sameArray(artifact.thresholdGrid, V11_THRESHOLD_CANDIDATES) ||
      !sameArray(artifact.training.thresholdSelectionFoldCutoffs, V11_THRESHOLD_SELECTION_FOLD_CUTOFFS) ||
      artifact.selection.criterion !== V11_SELECTION_CRITERION ||
      artifact.selection.assessmentCriterion !== V11_ASSESSMENT_CRITERION ||
      typeof artifact.selection.assessmentGatePassed !== "boolean" ||
      artifact.pipelineSha256 !== v11PipelineSha256(artifact)) {
    throw new Error("V11 frozen pipeline failed protocol, training-hash, or integrity verification.");
  }
  if (!Number.isFinite(artifact.selectedThreshold) ||
      !V11_THRESHOLD_CANDIDATES.includes(artifact.selectedThreshold) ||
      !artifact.baseModel || artifact.baseModel.trainingFixtures <= 0 ||
      artifact.selection.candidates.length !== V11_THRESHOLD_CANDIDATES.length ||
      !sameArray(artifact.selection.candidates.map((candidate) => candidate.threshold), V11_THRESHOLD_CANDIDATES) ||
      (artifact.dynamicApproved && artifact.selectedThreshold === V11_FALLBACK_THRESHOLD) ||
      (!artifact.dynamicApproved && artifact.selectedThreshold !== V11_FALLBACK_THRESHOLD)) {
    throw new Error("V11 frozen pipeline has an invalid threshold or approval state.");
  }
  assertFiniteDeep(artifact.baseModel, "baseModel");
  assertFiniteDeep(artifact.selection, "selection");
}

function validScoreline(scoreline: string): boolean {
  if (!/^\d+-\d+$/.test(scoreline)) return false;
  return scoreline.split("-").every((part) => Number.isSafeInteger(Number(part)));
}

function candidateFromReport(
  threshold: number,
  report: V11PairedReport,
  scored: readonly V11ScoredRow[],
): V11ThresholdCandidate {
  const exactDifferencePP = report.v11.exactHitRate - report.v8.exactHitRate;
  const exactNonInferior = exactDifferencePP >= -V11_EXACT_NON_INFERIORITY_MARGIN_PP;
  const beatsV8Points = report.v11.totalPoints > report.v8.totalPoints;
  const validPredictions = scored.length > 0 && report.fixtures === scored.length && scored.every((row) =>
    validScoreline(row.v6Prediction.Prediction) &&
    validScoreline(row.v8Prediction.Prediction) &&
    validScoreline(row.v11Prediction.Prediction) &&
    [row.v6Points, row.v8Points, row.v11Points].every((points) => points === 0 || points === 10 || points === 20));
  return {
    threshold,
    fixtures: report.fixtures,
    v6Points: report.v6.totalPoints,
    v8Points: report.v8.totalPoints,
    v11Points: report.v11.totalPoints,
    v11OutcomeHitRatePercent: report.v11.outcomeHitRate,
    v11ExactHitRatePercent: report.v11.exactHitRate,
    exactDifferencePP,
    exactNonInferior,
    beatsV8Points,
    validPredictions,
    eligible: validPredictions && exactNonInferior && beatsV8Points,
    safetyCount: scored.filter((row) => row.selection.usedSafety).length,
    pickChangeCount: scored.filter((row) =>
      row.v11.scoreline !== row.v8.scoreline || row.v11.outcome !== row.v8.outcome).length,
    fallbackCount: scored.filter((row) => row.selection.usedFallback).length,
    v11VsV8PointsMean: report.v11VsV8.points.meanDifference,
    v11VsV8PointsCi95: report.v11VsV8.points.ci95,
    v11VsV8PointsPValue: report.v11VsV8.points.pValue,
  };
}

function errorCandidate(threshold: number, error: unknown): V11ThresholdCandidate {
  return {
    threshold,
    fixtures: 0,
    v6Points: 0,
    v8Points: 0,
    v11Points: 0,
    v11OutcomeHitRatePercent: 0,
    v11ExactHitRatePercent: 0,
    exactDifferencePP: 0,
    exactNonInferior: false,
    beatsV8Points: false,
    validPredictions: false,
    eligible: false,
    safetyCount: 0,
    pickChangeCount: 0,
    fallbackCount: 0,
    v11VsV8PointsMean: 0,
    v11VsV8PointsCi95: null,
    v11VsV8PointsPValue: null,
    error: error instanceof Error ? error.message : String(error),
  };
}

function evaluate(
  bundles: readonly V11PredictionBundle[],
  threshold: number,
  dynamicApproved = true,
): { report: V11PairedReport; scored: V11ScoredRow[] } {
  const scored = scoreV11Bundles(bundles, threshold, dynamicApproved);
  return { report: compareV11Rows(scored), scored };
}

function betterCandidate(
  candidate: V11ThresholdCandidate,
  selected: { candidate: V11ThresholdCandidate; report: V11PairedReport },
): boolean {
  if (candidate.v11Points > selected.report.v11.totalPoints + 1e-12) return true;
  if (Math.abs(candidate.v11Points - selected.report.v11.totalPoints) > 1e-12) return false;
  if (candidate.v11OutcomeHitRatePercent > selected.report.v11.outcomeHitRate + 1e-12) return true;
  if (Math.abs(candidate.v11OutcomeHitRatePercent - selected.report.v11.outcomeHitRate) > 1e-12) return false;
  if (candidate.safetyCount < selected.candidate.safetyCount) return true;
  if (candidate.safetyCount !== selected.candidate.safetyCount) return false;
  // Final deterministic tie-break: prefer the more conservative V8-like policy.
  return candidate.threshold > selected.candidate.threshold;
}

function assertFoldSeparation(
  selectionBundles: readonly V11PredictionBundle[],
  assessmentBundles: readonly V11PredictionBundle[],
): void {
  if (selectionBundles.length === 0 || assessmentBundles.length === 0) {
    throw new Error("V11 threshold selection requires non-empty selection and assessment folds.");
  }
  const assessmentIds = new Set(assessmentBundles.map((bundle) => bundle.row.id));
  if (selectionBundles.some((bundle) => assessmentIds.has(bundle.row.id))) {
    throw new Error("V11 threshold selection and assessment folds overlap.");
  }
  const latestSelection = Math.max(...selectionBundles.map((bundle) => Date.parse(bundle.row.predictionAt)));
  const earliestAssessment = Math.min(...assessmentBundles.map((bundle) => Date.parse(bundle.row.predictionAt)));
  if (latestSelection >= earliestAssessment) {
    throw new Error("V11 threshold selection and assessment folds are not chronological.");
  }
}

function fallbackSelection(
  selectionBundles: readonly V11PredictionBundle[],
  assessmentBundles: readonly V11PredictionBundle[],
  candidates: V11ThresholdCandidate[],
): V11ThresholdSelection {
  // Only the selection fold determines fallback. The later fold is scored with
  // this already-frozen fallback and cannot change that decision.
  const selection = evaluate(selectionBundles, V11_FALLBACK_THRESHOLD, false);
  const assessment = evaluate(assessmentBundles, V11_FALLBACK_THRESHOLD, false);
  return {
    selectedThreshold: V11_FALLBACK_THRESHOLD,
    dynamicApproved: false,
    selectedCandidate: null,
    candidates,
    selectionReport: selection.report,
    assessmentReport: assessment.report,
    assessmentGatePassed: false,
    fallbackReason: "no_selection_fold_threshold_qualified",
  };
}

/**
 * Select tau on the selection fold, then assess only the selected policy on the
 * later fold. Assessment never chooses a different threshold or a fallback.
 */
export function selectV11Threshold(
  selectionBundles: readonly V11PredictionBundle[],
  assessmentBundles: readonly V11PredictionBundle[],
): V11ThresholdSelection {
  assertFoldSeparation(selectionBundles, assessmentBundles);
  const candidates: V11ThresholdCandidate[] = [];
  let selected: { candidate: V11ThresholdCandidate; report: V11PairedReport } | null = null;
  for (const threshold of V11_THRESHOLD_CANDIDATES) {
    try {
      const evaluated = evaluate(selectionBundles, threshold);
      const candidate = candidateFromReport(threshold, evaluated.report, evaluated.scored);
      candidates.push(candidate);
      if (candidate.eligible && (!selected || betterCandidate(candidate, selected))) {
        selected = { candidate, report: evaluated.report };
      }
    } catch (error) {
      candidates.push(errorCandidate(threshold, error));
    }
  }
  if (!selected) return fallbackSelection(selectionBundles, assessmentBundles, candidates);

  // An assessment error is fatal: silently reverting to V8 after seeing this
  // fold would make the assessment fold part of tuning.
  const assessment = evaluate(assessmentBundles, selected.candidate.threshold);
  const exactDifferencePP = assessment.report.v11.exactHitRate - assessment.report.v8.exactHitRate;
  const assessmentGatePassed = exactDifferencePP >= -V11_EXACT_NON_INFERIORITY_MARGIN_PP &&
    assessment.report.v11.totalPoints > assessment.report.v8.totalPoints;
  return {
    selectedThreshold: selected.candidate.threshold,
    dynamicApproved: true,
    selectedCandidate: selected.candidate,
    candidates,
    selectionReport: selected.report,
    assessmentReport: assessment.report,
    assessmentGatePassed,
    fallbackReason: null,
  };
}
