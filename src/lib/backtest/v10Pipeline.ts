// V10 non-EPL lambda selection and tamper-evident frozen-pipeline artifacts.

import { createHash } from "node:crypto";
import type { ConstitutionGuardedModel } from "./constitutionGuardedModel";
import {
  disabledV10MetaModel,
  fitV10MetaModel,
  fitV10Scaler,
  type V10MetaModel,
  type V10MetaTrainingExample,
  type V10Scaler,
} from "./v10MetaModel";
import type { V10PredictionBundle } from "./v10Ensemble";
import {
  compareV10Rows,
  scoreV10Bundles,
  type V10PairedReport,
} from "./v10Replay";
import {
  V10_EXACT_NON_INFERIORITY_MARGIN_PP,
  V10_FALLBACK_V6_WEIGHT,
  V10_FROZEN_PROTOCOL,
  V10_L2_CANDIDATES,
  V10_META_TRAIN_FOLD_CUTOFFS,
  V10_PROTOCOL_VERSION,
  V10_WEIGHT_CANDIDATES,
} from "./v10Protocol";

export interface V10LambdaCandidate {
  l2Lambda: number;
  converged: boolean;
  fixtures: number;
  v6Points: number;
  v8Points: number;
  v10Points: number;
  v10OutcomeHitRatePercent: number;
  v10ExactHitRatePercent: number;
  exactDifferencePP: number;
  exactNonInferior: boolean;
  beatsV8Points: boolean;
  eligible: boolean;
  fallbackCount: number;
  v10VsV8PointsMean: number;
  v10VsV8PointsCi95: [number, number] | null;
  v10VsV8PointsPValue: number | null;
  error?: string;
}

export interface V10LambdaSelection {
  selectedL2Lambda: number | null;
  dynamicApproved: boolean;
  metaModel: V10MetaModel;
  candidates: V10LambdaCandidate[];
  selectedValidationReport: V10PairedReport;
}

export interface V10FrozenPipeline {
  schemaVersion: 1;
  protocolVersion: string;
  protocolSha256: string;
  trainingArchiveSha256: string;
  pipelineSha256: string;
  baseModel: ConstitutionGuardedModel;
  metaModel: V10MetaModel;
  selectedL2Lambda: number | null;
  dynamicApproved: boolean;
  exactNonInferiorityMarginPP: number;
  fallbackV6Weight: number;
  training: {
    innerTrainFixtures: number;
    metaTrainFixtures: number;
    metaTrainFoldCutoffs: readonly string[];
    metaValidationFixtures: number;
    finalFitFixtures: number;
    causalObservationsChecked: number;
    skippedByReason: Record<string, number>;
  };
  selection: {
    criterion: string;
    candidates: V10LambdaCandidate[];
    selectedValidationReport: V10PairedReport;
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function v10ProtocolSha256(): string {
  return sha256(JSON.stringify(V10_FROZEN_PROTOCOL));
}

function pipelinePayload(artifact: V10FrozenPipeline): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...artifact };
  delete payload.pipelineSha256;
  return payload;
}

export function v10PipelineSha256(artifact: V10FrozenPipeline): string {
  return sha256(JSON.stringify(pipelinePayload(artifact)));
}

export function makeV10FrozenPipeline(
  input: Omit<V10FrozenPipeline, "schemaVersion" | "protocolVersion" | "protocolSha256" | "pipelineSha256">,
): V10FrozenPipeline {
  const artifact: V10FrozenPipeline = {
    schemaVersion: 1,
    protocolVersion: V10_PROTOCOL_VERSION,
    protocolSha256: v10ProtocolSha256(),
    ...input,
    pipelineSha256: "",
  };
  artifact.pipelineSha256 = v10PipelineSha256(artifact);
  return artifact;
}

function assertFiniteDeep(value: unknown, path: string): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Non-finite V10 pipeline value at ${path}.`);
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

export function validateV10FrozenPipeline(
  artifact: V10FrozenPipeline,
  trainingArchiveSha256: string,
): void {
  if (artifact.schemaVersion !== 1 || artifact.protocolVersion !== V10_PROTOCOL_VERSION ||
      artifact.protocolSha256 !== v10ProtocolSha256() ||
      artifact.trainingArchiveSha256 !== trainingArchiveSha256 ||
      artifact.exactNonInferiorityMarginPP !== V10_EXACT_NON_INFERIORITY_MARGIN_PP ||
      artifact.fallbackV6Weight !== V10_FALLBACK_V6_WEIGHT ||
      JSON.stringify(artifact.training.metaTrainFoldCutoffs) !== JSON.stringify(V10_META_TRAIN_FOLD_CUTOFFS) ||
      artifact.pipelineSha256 !== v10PipelineSha256(artifact)) {
    throw new Error("V10 frozen pipeline failed protocol, training-hash, or integrity verification.");
  }
  if (!artifact.baseModel || artifact.baseModel.trainingFixtures <= 0 ||
      !artifact.metaModel || artifact.metaModel.protocolVersion !== V10_PROTOCOL_VERSION ||
      artifact.metaModel.enabled !== artifact.dynamicApproved ||
      artifact.metaModel.candidateWeights.length !== V10_WEIGHT_CANDIDATES.length ||
      (artifact.dynamicApproved && artifact.metaModel.models.length !== V10_WEIGHT_CANDIDATES.length) ||
      (!artifact.dynamicApproved && artifact.selectedL2Lambda !== null)) {
    throw new Error("V10 frozen pipeline has an invalid model or dynamic-approval state.");
  }
  assertFiniteDeep(artifact.baseModel, "baseModel");
  assertFiniteDeep(artifact.metaModel, "metaModel");
}

function candidateFromReport(
  l2Lambda: number,
  model: V10MetaModel,
  report: V10PairedReport,
  fallbackCount: number,
): V10LambdaCandidate {
  const exactDifferencePP = report.v10.exactHitRate - report.v8.exactHitRate;
  const exactNonInferior = exactDifferencePP >= -V10_EXACT_NON_INFERIORITY_MARGIN_PP;
  const beatsV8Points = report.v10.totalPoints > report.v8.totalPoints;
  return {
    l2Lambda,
    converged: model.converged,
    fixtures: report.fixtures,
    v6Points: report.v6.totalPoints,
    v8Points: report.v8.totalPoints,
    v10Points: report.v10.totalPoints,
    v10OutcomeHitRatePercent: report.v10.outcomeHitRate,
    v10ExactHitRatePercent: report.v10.exactHitRate,
    exactDifferencePP,
    exactNonInferior,
    beatsV8Points,
    eligible: model.converged && exactNonInferior && beatsV8Points,
    fallbackCount,
    v10VsV8PointsMean: report.v10VsV8.points.meanDifference,
    v10VsV8PointsCi95: report.v10VsV8.points.ci95,
    v10VsV8PointsPValue: report.v10VsV8.points.pValue,
  };
}

/** Select L2 using meta-validation only; no holdout bundle is accepted here. */
export function selectV10Lambda(
  metaTrainExamples: readonly V10MetaTrainingExample[],
  metaValidationBundles: readonly V10PredictionBundle[],
): V10LambdaSelection {
  if (metaTrainExamples.length === 0 || metaValidationBundles.length === 0) {
    throw new Error("V10 lambda selection requires non-empty meta-train and meta-validation data.");
  }
  const scaler: V10Scaler = fitV10Scaler(metaTrainExamples);
  const candidates: V10LambdaCandidate[] = [];
  let selected: { lambda: number; model: V10MetaModel; report: V10PairedReport } | null = null;
  for (const l2Lambda of V10_L2_CANDIDATES) {
    try {
      const model = fitV10MetaModel(metaTrainExamples, V10_WEIGHT_CANDIDATES, l2Lambda, scaler);
      const scored = scoreV10Bundles(metaValidationBundles, model);
      const report = compareV10Rows(scored);
      const candidate = candidateFromReport(
        l2Lambda,
        model,
        report,
        scored.filter((row) => row.v10.usedFallback).length,
      );
      candidates.push(candidate);
      if (candidate.eligible && (!selected ||
          candidate.v10Points > selected.report.v10.totalPoints + 1e-12 ||
          (Math.abs(candidate.v10Points - selected.report.v10.totalPoints) <= 1e-12 && l2Lambda > selected.lambda))) {
        selected = { lambda: l2Lambda, model, report };
      }
    } catch (error) {
      candidates.push({
        l2Lambda,
        converged: false,
        fixtures: 0,
        v6Points: 0,
        v8Points: 0,
        v10Points: 0,
        v10OutcomeHitRatePercent: 0,
        v10ExactHitRatePercent: 0,
        exactDifferencePP: 0,
        exactNonInferior: false,
        beatsV8Points: false,
        eligible: false,
        fallbackCount: 0,
        v10VsV8PointsMean: 0,
        v10VsV8PointsCi95: null,
        v10VsV8PointsPValue: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (selected) {
    return {
      selectedL2Lambda: selected.lambda,
      dynamicApproved: true,
      metaModel: selected.model,
      candidates,
      selectedValidationReport: selected.report,
    };
  }
  const disabled = disabledV10MetaModel(V10_WEIGHT_CANDIDATES, scaler, V10_L2_CANDIDATES[0] ?? 1);
  const fallbackReport = compareV10Rows(scoreV10Bundles(metaValidationBundles, disabled));
  return {
    selectedL2Lambda: null,
    dynamicApproved: false,
    metaModel: disabled,
    candidates,
    selectedValidationReport: fallbackReport,
  };
}
