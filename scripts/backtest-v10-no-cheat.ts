#!/usr/bin/env node
/**
 * V10 dynamic context-aware ensemble with a frozen two-phase protocol.
 *
 * Training-only phase (never supply a holdout):
 *   npx tsx scripts/backtest-v10-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --pipeline-out=/tmp/v10-frozen-pipeline.json \
 *     --json-out=/tmp/v10-training-report.json
 *
 * Exam phase (the artifact is loaded and verified before the holdout is read):
 *   npx tsx scripts/backtest-v10-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --frozen-pipeline=/tmp/v10-frozen-pipeline.json \
 *     --holdout-archive=/tmp/v10-epl-2324.json.gz \
 *     --exam-type=independent --json-out=/tmp/v10-report.json
 *
 * Use --exam-type=same-holdout only for the already-used 2021-22/2022-23
 * archive. That mode applies the pre-registered massive-margin exception.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  fitConstitutionGuardedModel,
  type ConstitutionGuardedModel,
} from "../src/lib/backtest/constitutionGuardedModel";
import {
  assertV8HoldoutIsolation,
  assertV8InnerIsolation,
  parseV8Archive,
  prepareV8Rows,
} from "../src/lib/backtest/v8Archive";
import {
  createV10PredictionBundle,
  type V10PredictionBundle,
} from "../src/lib/backtest/v10Ensemble";
import {
  makeV10MetaTrainingExamples,
  labelV10Bundle,
} from "../src/lib/backtest/v10Training";
import type { V10MetaTrainingExample } from "../src/lib/backtest/v10MetaModel";
import {
  compareV10Rows,
  scoreV10Rows,
  type V10PairedReport,
  type V10ReplayRow,
  type V10ScoredRow,
} from "../src/lib/backtest/v10Replay";
import {
  makeV10FrozenPipeline,
  selectV10Lambda,
  validateV10FrozenPipeline,
  type V10FrozenPipeline,
} from "../src/lib/backtest/v10Pipeline";
import {
  V10_EXACT_NON_INFERIORITY_MARGIN_PP,
  V10_FALLBACK_V6_WEIGHT,
  V10_FROZEN_PROTOCOL,
  V10_INNER_TRAIN_CUTOFF,
  V10_META_TRAIN_END,
  V10_META_TRAIN_FOLD_CUTOFFS,
  V10_META_TRAIN_START,
  V10_META_VALIDATION_END,
  V10_META_VALIDATION_START,
  V10_MAX_GOALS,
  V10_NB_SIZE,
  V10_PROTOCOL_VERSION,
  V10_RHO,
  V10_RIDGE_LAMBDA,
  V10_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
  V10_SELECTION_CRITERION,
} from "../src/lib/backtest/v10Protocol";

type ExamType = "independent" | "same-holdout";

interface Arguments {
  trainingArchive: string;
  holdoutArchive: string | null;
  frozenPipeline: string | null;
  pipelineOut: string | null;
  jsonOut: string | null;
  examType: ExamType | null;
  requireImprovement: boolean;
  help: boolean;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  const allowed = new Set(["--help", "-h", "--require-improvement"]);
  const prefixes = [
    "--training-archive=", "--holdout-archive=", "--frozen-pipeline=",
    "--pipeline-out=", "--json-out=", "--exam-type=",
  ];
  for (const arg of argv) {
    if (!allowed.has(arg) && !prefixes.some((prefix) => arg.startsWith(prefix))) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const rawExamType = optionValue(argv, "exam-type");
  if (rawExamType !== undefined && rawExamType !== "independent" && rawExamType !== "same-holdout") {
    throw new Error("--exam-type must be independent or same-holdout.");
  }
  const holdoutArchive = optionValue(argv, "holdout-archive") ?? null;
  const frozenPipeline = optionValue(argv, "frozen-pipeline") ?? null;
  const pipelineOut = optionValue(argv, "pipeline-out") ?? null;
  const examType = rawExamType ?? null;
  if (holdoutArchive && (!frozenPipeline || !examType)) {
    throw new Error("An exam requires --frozen-pipeline and --exam-type.");
  }
  if (!holdoutArchive && !pipelineOut) {
    throw new Error("The training-only phase requires --pipeline-out so the pipeline is frozen.");
  }
  if (frozenPipeline && pipelineOut) {
    throw new Error("--pipeline-out cannot be combined with --frozen-pipeline.");
  }
  if (examType && !holdoutArchive) throw new Error("--exam-type requires --holdout-archive.");
  return {
    trainingArchive: optionValue(argv, "training-archive") ?? "data/historical/phase10/merged-historical-xg.json.gz",
    holdoutArchive,
    frozenPipeline,
    pipelineOut,
    jsonOut: optionValue(argv, "json-out") ?? null,
    examType,
    requireImprovement: argv.includes("--require-improvement"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function innerSplit(predictionAt: string): "non_epl_train" | "non_epl_validation" {
  if (Date.parse(predictionAt) < Date.parse(V10_INNER_TRAIN_CUTOFF)) return "non_epl_train";
  if (Date.parse(predictionAt) < Date.parse(V10_META_VALIDATION_END)) return "non_epl_validation";
  throw new Error(`Non-EPL row is after the frozen development window: ${predictionAt}`);
}

function trainingRow(row: V10ReplayRow): {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
} {
  return { features: row.features.values, homeGoals: row.actual[0], awayGoals: row.actual[1] };
}

function byTime(left: V10ReplayRow, right: V10ReplayRow): number {
  return Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id);
}

function modelOptions(): {
  ridgeLambda: number;
  nbSize: number;
  maxGoals: number;
  rho: number;
} {
  return {
    ridgeLambda: V10_RIDGE_LAMBDA,
    nbSize: V10_NB_SIZE,
    maxGoals: V10_MAX_GOALS,
    rho: V10_RHO,
  };
}

function printComparison(label: string, report: V10PairedReport): void {
  const ci = report.v10VsV8.points.ci95;
  console.log(
    `${label}: V6 ${report.v6.totalPoints} points / ${report.v6.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V8 ${report.v8.totalPoints} points / ${report.v8.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V10 ${report.v10.totalPoints} points / ${report.v10.outcomeHitRate.toFixed(2)}% OHR; ` +
    `paired V10-V8 mean=${report.v10VsV8.points.meanDifference.toFixed(4)}; ` +
    `95% CI=${ci ? `[${ci[0].toFixed(4)}, ${ci[1].toFixed(4)}]` : "unavailable"}; ` +
    `p=${report.v10VsV8.points.pValue ?? "unavailable"}`,
  );
}

interface PreparedDevelopment {
  innerTrain: V10ReplayRow[];
  metaTrain: V10ReplayRow[];
  metaValidation: V10ReplayRow[];
  all: V10ReplayRow[];
  prepared: ReturnType<typeof prepareV8Rows>;
  excludedFixtures: number;
}

function prepareDevelopment(trainingBytes: Buffer): PreparedDevelopment {
  const archive = parseV8Archive(trainingBytes, "training");
  const prepared = prepareV8Rows(archive.dataset, "training", innerSplit);
  const innerTrain = prepared.rows.filter((row) => row.split === "non_epl_train").sort(byTime);
  const metaTrain = prepared.rows.filter((row) =>
    Date.parse(row.predictionAt) >= Date.parse(V10_META_TRAIN_START) &&
    Date.parse(row.predictionAt) < Date.parse(V10_META_TRAIN_END)).sort(byTime);
  const metaValidation = prepared.rows.filter((row) =>
    Date.parse(row.predictionAt) >= Date.parse(V10_META_VALIDATION_START) &&
    Date.parse(row.predictionAt) < Date.parse(V10_META_VALIDATION_END)).sort(byTime);
  const all = [...innerTrain, ...metaTrain, ...metaValidation];
  if (all.length !== prepared.rows.length || innerTrain.length === 0 ||
      metaTrain.length === 0 || metaValidation.length === 0) {
    throw new Error("V10 development folds do not cover every eligible non-EPL row or are empty.");
  }
  assertV8InnerIsolation(innerTrain, [...metaTrain, ...metaValidation]);
  assertV8InnerIsolation(metaTrain, metaValidation);
  return { innerTrain, metaTrain, metaValidation, all, prepared, excludedFixtures: archive.excludedFixtures };
}

function assertDevelopmentMatchesArtifact(development: PreparedDevelopment, artifact: V10FrozenPipeline): void {
  const expected = artifact.training;
  if (development.innerTrain.length !== expected.innerTrainFixtures ||
      development.metaTrain.length !== expected.metaTrainFixtures ||
      development.metaValidation.length !== expected.metaValidationFixtures ||
      development.all.length !== expected.finalFitFixtures ||
      artifact.baseModel.trainingFixtures !== development.all.length) {
    throw new Error("V10 frozen pipeline training counts do not match the non-EPL archive.");
  }
}

function assertExamWindow(
  fixtures: readonly { prediction_at: string }[],
  examType: ExamType,
): void {
  const start = examType === "independent" ? "2023-08-01T00:00:00.000Z" : "2021-08-01T00:00:00.000Z";
  const end = examType === "independent" ? "2024-06-01T00:00:00.000Z" : "2023-06-01T00:00:00.000Z";
  if (fixtures.length === 0 || fixtures.some((fixture) =>
    Date.parse(fixture.prediction_at) < Date.parse(start) || Date.parse(fixture.prediction_at) >= Date.parse(end))) {
    throw new Error(`Holdout archive does not match the declared ${examType} exam window.`);
  }
}

async function runTraining(args: Arguments, trainingBytes: Buffer): Promise<void> {
  const development = prepareDevelopment(trainingBytes);
  const foldRows: V10ReplayRow[][] = [];
  let foldStart = V10_META_TRAIN_START;
  for (let fold = 0; fold <= V10_META_TRAIN_FOLD_CUTOFFS.length; fold += 1) {
    const foldEnd = fold < V10_META_TRAIN_FOLD_CUTOFFS.length
      ? V10_META_TRAIN_FOLD_CUTOFFS[fold]!
      : V10_META_TRAIN_END;
    const rows = development.metaTrain.filter((row) =>
      Date.parse(row.predictionAt) >= Date.parse(foldStart) &&
      Date.parse(row.predictionAt) < Date.parse(foldEnd));
    if (rows.length === 0) throw new Error(`V10 meta-train fold ${fold} is empty.`);
    foldRows.push(rows);
    foldStart = foldEnd;
  }
  for (let fold = 0; fold < foldRows.length - 1; fold += 1) {
    assertV8InnerIsolation(foldRows[fold]!, foldRows[fold + 1]!);
  }
  assertV8InnerIsolation(foldRows[foldRows.length - 1]!, development.metaValidation);

  // Each meta-train fold receives predictions from a base model fitted only on
  // inner-train plus earlier folds. Labels are constructed after candidate
  // predictions, never before them.
  const metaTrainExamples: V10MetaTrainingExample[] = [];
  for (let fold = 0; fold < foldRows.length; fold += 1) {
    const foldLowerBound = fold === 0
      ? V10_META_TRAIN_START
      : V10_META_TRAIN_FOLD_CUTOFFS[fold - 1]!;
    const priorRows = development.metaTrain.filter((row) =>
      Date.parse(row.predictionAt) < Date.parse(foldLowerBound));
    const baseModel = fitConstitutionGuardedModel(
      [...development.innerTrain, ...priorRows].map(trainingRow), modelOptions(),
    );
    const bundles: V10PredictionBundle[] = foldRows[fold]!.map((row) =>
      createV10PredictionBundle(row, baseModel));
    metaTrainExamples.push(...makeV10MetaTrainingExamples(bundles.map(labelV10Bundle)));
  }
  const metaValidationBaseModel = fitConstitutionGuardedModel(
    [...development.innerTrain, ...development.metaTrain].map(trainingRow), modelOptions(),
  );
  // Meta-validation bundles are prediction-only until each lambda policy selects
  // a weight; scoreV10Bundles reads actual results after that selection.
  const metaValidationBundles = development.metaValidation.map((row) =>
    createV10PredictionBundle(row, metaValidationBaseModel));
  const selection = selectV10Lambda(metaTrainExamples, metaValidationBundles);

  // This is a post-selection non-EPL refit. The selected meta-model and scaler
  // are not changed; the complete pipeline is frozen immediately afterward.
  const finalBaseModel = fitConstitutionGuardedModel(development.all.map(trainingRow), modelOptions());
  const artifact = makeV10FrozenPipeline({
    trainingArchiveSha256: sha256Bytes(trainingBytes),
    baseModel: finalBaseModel,
    metaModel: selection.metaModel,
    selectedL2Lambda: selection.selectedL2Lambda,
    dynamicApproved: selection.dynamicApproved,
    exactNonInferiorityMarginPP: V10_EXACT_NON_INFERIORITY_MARGIN_PP,
    fallbackV6Weight: V10_FALLBACK_V6_WEIGHT,
    training: {
      innerTrainFixtures: development.innerTrain.length,
      metaTrainFixtures: development.metaTrain.length,
      metaTrainFoldCutoffs: [...V10_META_TRAIN_FOLD_CUTOFFS],
      metaValidationFixtures: development.metaValidation.length,
      finalFitFixtures: finalBaseModel.trainingFixtures,
      causalObservationsChecked: development.prepared.observationCount,
      skippedByReason: development.prepared.skippedByReason,
    },
    selection: {
      criterion: V10_SELECTION_CRITERION,
      candidates: selection.candidates,
      selectedValidationReport: selection.selectedValidationReport,
    },
  });
  validateV10FrozenPipeline(artifact, sha256Bytes(trainingBytes));
  if (!args.pipelineOut) throw new Error("Training pipeline output path is required.");
  await writeFile(args.pipelineOut, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");

  const report: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V10_PROTOCOL_VERSION,
    frozenProtocol: V10_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    v8Modified: false,
    v9Modified: false,
    status: "training_complete_fresh_exam_pending",
    pipelineArtifact: args.pipelineOut,
    pipelineSha256: artifact.pipelineSha256,
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: development.excludedFixtures,
      eligibleNonEplFixtures: development.prepared.rows.length,
      innerTrainFixtures: development.innerTrain.length,
      metaTrainFixtures: development.metaTrain.length,
      metaTrainFoldCutoffs: [...V10_META_TRAIN_FOLD_CUTOFFS],
      metaValidationFixtures: development.metaValidation.length,
      finalFitFixtures: finalBaseModel.trainingFixtures,
      skippedByReason: development.prepared.skippedByReason,
      causalObservationsChecked: development.prepared.observationCount,
      eplRowsInTrainingDataset: 0,
      trainingArchiveSha256: sha256Bytes(trainingBytes),
      innerTrainCutoff: V10_INNER_TRAIN_CUTOFF,
      metaTrainEnd: V10_META_TRAIN_END,
      metaValidationEnd: V10_META_VALIDATION_END,
      holdoutReadDuringTraining: false,
    },
    metaModelSelection: {
      data: "non-EPL meta-train fit; later non-EPL meta-validation scored",
      selectedL2Lambda: selection.selectedL2Lambda,
      dynamicApproved: selection.dynamicApproved,
      selectionCriterion: V10_SELECTION_CRITERION,
      candidates: selection.candidates,
      selectedValidationReport: selection.selectedValidationReport,
      evaluationBasis: "rolling-origin meta-validation; final base refit includes meta-validation rows and is not an out-of-sample estimate",
    },
    finalModel: {
      baseModel: finalBaseModel,
      metaModel: selection.metaModel,
      ridgeLambda: V10_RIDGE_LAMBDA,
      nbSize: V10_NB_SIZE,
      maxGoals: V10_MAX_GOALS,
      rho: V10_RHO,
      trainingFixtures: finalBaseModel.trainingFixtures,
      finalModelConverged: finalBaseModel.home.converged && finalBaseModel.away.converged,
    },
    guardrails: {
      exactNonInferiorityMarginPP: V10_EXACT_NON_INFERIORITY_MARGIN_PP,
      fallbackV6Weight: V10_FALLBACK_V6_WEIGHT,
      fallbackConditions: ["meta model disabled", "invalid context", "invalid meta probabilities", "exact guardrail failure"],
    },
    finalExam: {
      status: "unavailable",
      reason: "No EPL archive was read during V10 training or pipeline freezing.",
      eligibleFixtures: 0,
      champion: false,
    },
  };
  if (args.jsonOut) await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`[v10] selected L2=${selection.selectedL2Lambda ?? "disabled"}; dynamicApproved=${selection.dynamicApproved}; final base rows=${finalBaseModel.trainingFixtures}`);
  console.log(`[v10] folds inner=${development.innerTrain.length} meta-train=${development.metaTrain.length} meta-validation=${development.metaValidation.length}; holdout=unread`);
  console.log(`Wrote frozen V10 pipeline ${args.pipelineOut}`);
  if (args.jsonOut) console.log(`Wrote ${args.jsonOut}`);
}

async function runExam(args: Arguments, trainingBytes: Buffer): Promise<void> {
  if (!args.frozenPipeline || !args.holdoutArchive || !args.examType) {
    throw new Error("Exam arguments are incomplete.");
  }
  const artifact = JSON.parse(await readFile(args.frozenPipeline, "utf8")) as V10FrozenPipeline;
  const trainingHash = sha256Bytes(trainingBytes);
  validateV10FrozenPipeline(artifact, trainingHash);
  const development = prepareDevelopment(trainingBytes);
  assertDevelopmentMatchesArtifact(development, artifact);

  // No holdout bytes have been read before this point. The frozen artifact is
  // used directly; there is no exam-phase fitting or hyperparameter selection.
  const holdoutArchive = parseV8Archive(await readFile(args.holdoutArchive), "holdout");
  assertExamWindow(holdoutArchive.dataset.fixtures, args.examType);
  const holdoutPrepared = prepareV8Rows(
    holdoutArchive.dataset,
    "holdout",
    () => "fresh_epl_holdout",
  );
  assertV8HoldoutIsolation(development.all, holdoutPrepared.rows);
  const scored: V10ScoredRow[] = scoreV10Rows(
    holdoutPrepared.rows,
    artifact.baseModel,
    artifact.metaModel,
  );
  const report = compareV10Rows(scored);
  printComparison(args.examType === "independent" ? "Independent 2023-24 V10 exam" : "Same-holdout V10 diagnostic", report);

  const exactDifferencePP = report.v10.exactHitRate - report.v8.exactHitRate;
  const exactNonInferior = exactDifferencePP >= -V10_EXACT_NON_INFERIORITY_MARGIN_PP;
  const numericalImprovement = report.v10.totalPoints > report.v8.totalPoints &&
    report.v10.totalPoints > report.v6.totalPoints &&
    report.v10.outcomeHitRate > report.v8.outcomeHitRate &&
    report.v10.outcomeHitRate > report.v6.outcomeHitRate;
  const pairedSignificance = report.v10VsV8.points.significantImprovement &&
    report.v10VsV6.points.significantImprovement;
  const massiveMargin = args.examType === "same-holdout"
    ? report.v10VsV8.points.meanDifference >= V10_SAME_HOLDOUT_MASSIVE_MEAN_POINTS
    : true;
  const champion = numericalImprovement && pairedSignificance && exactNonInferior && massiveMargin;
  const fallbackCount = scored.filter((row) => row.v10.usedFallback).length;
  const weightCounts: Record<string, number> = {};
  for (const row of scored) {
    const key = row.v10.dynamicWeight.toFixed(2);
    weightCounts[key] = (weightCounts[key] ?? 0) + 1;
  }
  const status = args.examType === "independent"
    ? "independent_exam_completed_experimental_only"
    : "same_holdout_diagnostic_completed_experimental_only";
  const output: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V10_PROTOCOL_VERSION,
    frozenProtocol: V10_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    v8Modified: false,
    v9Modified: false,
    status,
    examType: args.examType,
    independentExam: args.examType === "independent",
    pipelineArtifact: args.frozenPipeline,
    pipelineSha256: artifact.pipelineSha256,
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: development.excludedFixtures,
      eligibleNonEplFixtures: development.prepared.rows.length,
      innerTrainFixtures: development.innerTrain.length,
      metaTrainFixtures: development.metaTrain.length,
      metaTrainFoldCutoffs: [...V10_META_TRAIN_FOLD_CUTOFFS],
      metaValidationFixtures: development.metaValidation.length,
      finalFitFixtures: artifact.baseModel.trainingFixtures,
      trainingArchiveSha256: trainingHash,
      holdoutExcludedOppositeLeagueFixtures: holdoutArchive.excludedFixtures,
      holdoutEligibleFixtures: holdoutPrepared.rows.length,
      holdoutSkippedByReason: holdoutPrepared.skippedByReason,
      holdoutCausalObservationsChecked: holdoutPrepared.observationCount,
      frozenPipelineVerified: true,
      holdoutReadAfterFreeze: true,
      eplRowsInTrainingDataset: 0,
    },
    metaModelSelection: {
      selectedL2Lambda: artifact.selectedL2Lambda,
      dynamicApproved: artifact.dynamicApproved,
      selectionCriterion: artifact.selection.criterion,
      candidates: artifact.selection.candidates,
      selectedValidationReport: artifact.selection.selectedValidationReport,
      metaModelTrainingFixtures: artifact.metaModel.trainingFixtures,
    },
    finalModel: {
      baseModel: artifact.baseModel,
      metaModel: artifact.metaModel,
      ridgeLambda: V10_RIDGE_LAMBDA,
      trainingFixtures: artifact.baseModel.trainingFixtures,
      finalModelConverged: artifact.baseModel.home.converged && artifact.baseModel.away.converged,
    },
    finalExam: {
      status: "completed",
      examType: args.examType,
      independentExam: args.examType === "independent",
      archive: args.holdoutArchive,
      eligibleFixtures: report.fixtures,
      skippedByReason: holdoutPrepared.skippedByReason,
      causalObservationsChecked: holdoutPrepared.observationCount,
      comparison: {
        v6: report.v6,
        v8: report.v8,
        v10: report.v10,
        v10VsV6: report.v10VsV6,
        v10VsV8: report.v10VsV8,
        sameRows: true,
      },
      acceptanceGate: {
        requirement: args.examType === "independent"
          ? V10_FROZEN_PROTOCOL.independentChampionGate
          : V10_FROZEN_PROTOCOL.sameHoldoutChampionGate,
        numericalImprovement,
        pairedSignificance,
        exactDifferencePP,
        exactNonInferior,
        massiveMarginRequired: args.examType === "same-holdout" ? V10_SAME_HOLDOUT_MASSIVE_MEAN_POINTS : null,
        massiveMarginPassed: massiveMargin,
        passed: champion,
      },
      champion,
      fallbackCount,
      dynamicWeightCounts: weightCounts,
      scored,
      overfittingResistanceEstablished: false,
      statisticalSignificanceEstablished: pairedSignificance,
      interpretation: args.examType === "independent"
        ? "Independent exam result; retain paired uncertainty and do not infer production readiness."
        : "Same-holdout diagnostic only unless the pre-registered massive-margin exception passes; not an independent freshness claim.",
    },
  };
  if (args.jsonOut) await writeFile(args.jsonOut, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`[v10] exam=${args.examType}; eligible=${report.fixtures}; fallback=${fallbackCount}; champion=${champion ? "yes" : "no"}`);
  console.log("[v10] V6, V8, and V9 were not modified; no post-exam tuning is permitted.");
  if (args.jsonOut) console.log(`Wrote ${args.jsonOut}`);
  if (args.requireImprovement && !champion) {
    console.error("[v10] acceptance gate failed or is unavailable: V10 is not champion-qualified");
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/backtest-v10-no-cheat.ts --training-archive=PATH (--pipeline-out=PATH | --frozen-pipeline=PATH --holdout-archive=PATH --exam-type=independent|same-holdout) [--json-out=PATH] [--require-improvement]");
    return;
  }
  console.log(`[v10] frozen protocol=${V10_PROTOCOL_VERSION}; architecture=${V10_FROZEN_PROTOCOL.architecture}`);
  const trainingBytes = await readFile(args.trainingArchive);
  if (args.holdoutArchive) await runExam(args, trainingBytes);
  else await runTraining(args, trainingBytes);
}

void main().catch((error: unknown) => {
  console.error("[v10] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
