#!/usr/bin/env node
/**
 * V11 variance-aware risk model with a frozen two-phase protocol.
 *
 * Training-only phase (never supply a holdout):
 *   npx tsx scripts/backtest-v11-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --pipeline-out=/tmp/v11-frozen-pipeline.json \
 *     --json-out=/tmp/v11-training-report.json
 *
 * Same-holdout diagnostic (the artifact is verified before the holdout is read):
 *   npx tsx scripts/backtest-v11-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --frozen-pipeline=/tmp/v11-frozen-pipeline.json \
 *     --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
 *     --exam-type=same-holdout --json-out=/tmp/v11-report.json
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
  createV11PredictionBundle,
  type V11PredictionBundle,
} from "../src/lib/backtest/v11Ensemble";
import {
  compareV11Rows,
  scoreV11Rows,
  serializeV11DiagnosticRows,
  V11_DIAGNOSTIC_ROW_SPLIT,
  verifyV11Baseline,
  type V11PairedReport,
  type V11ReplayRow,
  type V11ScoredRow,
} from "../src/lib/backtest/v11Replay";
import {
  makeV11FrozenPipeline,
  selectV11Threshold,
  validateV11FrozenPipeline,
  type V11FrozenPipeline,
} from "../src/lib/backtest/v11Pipeline";
import {
  V11_ASSESSMENT_CRITERION,
  V11_ENSEMBLE_WEIGHT,
  V11_EXACT_NON_INFERIORITY_MARGIN_PP,
  V11_FALLBACK_THRESHOLD,
  V11_FROZEN_PROTOCOL,
  V11_EXPECTED_INNER_TRAIN_FIXTURES,
  V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES,
  V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES,
  V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS,
  V11_INNER_TRAIN_CUTOFF,
  V11_MAX_GOALS,
  V11_NB_SIZE,
  V11_PROTOCOL_VERSION,
  V11_RHO,
  V11_RIDGE_LAMBDA,
  V11_SAME_HOLDOUT_CHAMPION_GATE,
  V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
  V11_SELECTION_CRITERION,
  V11_THRESHOLD_ASSESSMENT_END,
  V11_THRESHOLD_ASSESSMENT_START,
  V11_THRESHOLD_CANDIDATES,
  V11_THRESHOLD_SELECTION_END,
  V11_THRESHOLD_SELECTION_FOLD_CUTOFFS,
  V11_THRESHOLD_SELECTION_START,
  V11_VARIANCE_METRIC,
} from "../src/lib/backtest/v11Protocol";

type ExamType = "same-holdout";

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
  if (rawExamType !== undefined && rawExamType !== "same-holdout") {
    throw new Error("V11 currently permits only --exam-type=same-holdout.");
  }
  const holdoutArchive = optionValue(argv, "holdout-archive") ?? null;
  const frozenPipeline = optionValue(argv, "frozen-pipeline") ?? null;
  const pipelineOut = optionValue(argv, "pipeline-out") ?? null;
  const examType = rawExamType ?? null;
  if (holdoutArchive && (!frozenPipeline || !examType)) {
    throw new Error("An exam requires --frozen-pipeline and --exam-type=same-holdout.");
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
  if (Date.parse(predictionAt) < Date.parse(V11_INNER_TRAIN_CUTOFF)) return "non_epl_train";
  if (Date.parse(predictionAt) < Date.parse(V11_THRESHOLD_ASSESSMENT_END)) return "non_epl_validation";
  throw new Error(`Non-EPL row is after the frozen development window: ${predictionAt}`);
}

// V8's split enum predates V11. Adapt only at that legacy boundary; the runtime
// value remains an explicit same-holdout diagnostic label, never a fresh claim.
const diagnosticHoldoutSplit = V11_DIAGNOSTIC_ROW_SPLIT as unknown as V11ReplayRow["split"];

function trainingRow(row: V11ReplayRow): {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
} {
  return { features: row.features.values, homeGoals: row.actual[0], awayGoals: row.actual[1] };
}

function byTime(left: V11ReplayRow, right: V11ReplayRow): number {
  return Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id);
}

function modelOptions(): {
  ridgeLambda: number;
  nbSize: number;
  maxGoals: number;
  rho: number;
} {
  return {
    ridgeLambda: V11_RIDGE_LAMBDA,
    nbSize: V11_NB_SIZE,
    maxGoals: V11_MAX_GOALS,
    rho: V11_RHO,
  };
}

function printComparison(report: V11PairedReport): void {
  const ci = report.v11VsV8.points.ci95;
  console.log(
    `Same-holdout V11 diagnostic: V6 ${report.v6.totalPoints} points / ${report.v6.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V8 ${report.v8.totalPoints} points / ${report.v8.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V11 ${report.v11.totalPoints} points / ${report.v11.outcomeHitRate.toFixed(2)}% OHR; ` +
    `paired V11-V8 mean=${report.v11VsV8.points.meanDifference.toFixed(4)}; ` +
    `95% CI=${ci ? `[${ci[0].toFixed(4)}, ${ci[1].toFixed(4)}]` : "unavailable"}; ` +
    `p=${report.v11VsV8.points.pValue ?? "unavailable"}`,
  );
}

interface PreparedDevelopment {
  innerTrain: V11ReplayRow[];
  thresholdSelection: V11ReplayRow[];
  thresholdAssessment: V11ReplayRow[];
  all: V11ReplayRow[];
  prepared: ReturnType<typeof prepareV8Rows>;
  excludedFixtures: number;
}

function prepareDevelopment(trainingBytes: Buffer): PreparedDevelopment {
  const archive = parseV8Archive(trainingBytes, "training");
  const prepared = prepareV8Rows(archive.dataset, "training", innerSplit);
  const innerTrain = prepared.rows.filter((row) => row.split === "non_epl_train").sort(byTime);
  const thresholdSelection = prepared.rows.filter((row) =>
    Date.parse(row.predictionAt) >= Date.parse(V11_THRESHOLD_SELECTION_START) &&
    Date.parse(row.predictionAt) < Date.parse(V11_THRESHOLD_SELECTION_END)).sort(byTime);
  const thresholdAssessment = prepared.rows.filter((row) =>
    Date.parse(row.predictionAt) >= Date.parse(V11_THRESHOLD_ASSESSMENT_START) &&
    Date.parse(row.predictionAt) < Date.parse(V11_THRESHOLD_ASSESSMENT_END)).sort(byTime);
  const all = [...innerTrain, ...thresholdSelection, ...thresholdAssessment];
  if (all.length !== prepared.rows.length || innerTrain.length === 0 ||
      thresholdSelection.length === 0 || thresholdAssessment.length === 0) {
    throw new Error("V11 development folds do not cover every eligible non-EPL row or are empty.");
  }
  if (innerTrain.length !== V11_EXPECTED_INNER_TRAIN_FIXTURES ||
      thresholdSelection.length !== V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES ||
      thresholdAssessment.length !== V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES) {
    throw new Error(
      `V11 fold counts differ from the pre-registered archive: ${innerTrain.length}/${thresholdSelection.length}/${thresholdAssessment.length}; expected ${V11_EXPECTED_INNER_TRAIN_FIXTURES}/${V11_EXPECTED_THRESHOLD_SELECTION_FIXTURES}/${V11_EXPECTED_THRESHOLD_ASSESSMENT_FIXTURES}.`,
    );
  }
  assertV8InnerIsolation(innerTrain, [...thresholdSelection, ...thresholdAssessment]);
  assertV8InnerIsolation(thresholdSelection, thresholdAssessment);
  return {
    innerTrain,
    thresholdSelection,
    thresholdAssessment,
    all,
    prepared,
    excludedFixtures: archive.excludedFixtures,
  };
}

function assertDevelopmentMatchesArtifact(
  development: PreparedDevelopment,
  artifact: V11FrozenPipeline,
): void {
  const expected = artifact.training;
  if (development.innerTrain.length !== expected.innerTrainFixtures ||
      development.thresholdSelection.length !== expected.thresholdSelectionFixtures ||
      development.thresholdAssessment.length !== expected.thresholdAssessmentFixtures ||
      development.all.length !== expected.finalFitFixtures ||
      artifact.baseModel.trainingFixtures !== development.all.length) {
    throw new Error("V11 frozen pipeline training counts do not match the non-EPL archive.");
  }
}

function assertExamWindow(fixtures: readonly { prediction_at: string }[]): void {
  const start = "2021-08-01T00:00:00.000Z";
  const end = "2023-06-01T00:00:00.000Z";
  if (fixtures.length === 0 || fixtures.some((fixture) =>
    Date.parse(fixture.prediction_at) < Date.parse(start) ||
    Date.parse(fixture.prediction_at) >= Date.parse(end))) {
    throw new Error("Holdout archive does not match the declared 2021-22/2022-23 same-holdout window.");
  }
}

interface DevelopmentBundles {
  selection: V11PredictionBundle[];
  assessment: V11PredictionBundle[];
}

function buildDevelopmentBundles(development: PreparedDevelopment): DevelopmentBundles {
  const selection: V11PredictionBundle[] = [];
  let foldStart = V11_THRESHOLD_SELECTION_START;
  for (let fold = 0; fold <= V11_THRESHOLD_SELECTION_FOLD_CUTOFFS.length; fold += 1) {
    const foldEnd = fold < V11_THRESHOLD_SELECTION_FOLD_CUTOFFS.length
      ? V11_THRESHOLD_SELECTION_FOLD_CUTOFFS[fold]!
      : V11_THRESHOLD_SELECTION_END;
    const rows = development.thresholdSelection.filter((row) =>
      Date.parse(row.predictionAt) >= Date.parse(foldStart) &&
      Date.parse(row.predictionAt) < Date.parse(foldEnd)).sort(byTime);
    if (rows.length === 0) throw new Error(`V11 threshold-selection fold ${fold} is empty.`);
    const priorRows = development.thresholdSelection.filter((row) =>
      Date.parse(row.predictionAt) < Date.parse(foldStart));
    const trainingRows = [...development.innerTrain, ...priorRows];
    assertV8InnerIsolation(trainingRows, rows);
    const baseModel = fitConstitutionGuardedModel(trainingRows.map(trainingRow), modelOptions());
    selection.push(...rows.map((row) => createV11PredictionBundle(row, baseModel)));
    foldStart = foldEnd;
  }
  if (selection.length !== development.thresholdSelection.length) {
    throw new Error("V11 rolling threshold-selection folds do not cover every selection row.");
  }

  const assessmentTraining = [...development.innerTrain, ...development.thresholdSelection];
  assertV8InnerIsolation(assessmentTraining, development.thresholdAssessment);
  const assessmentBaseModel = fitConstitutionGuardedModel(
    assessmentTraining.map(trainingRow), modelOptions(),
  );
  const assessment = development.thresholdAssessment.map((row) =>
    createV11PredictionBundle(row, assessmentBaseModel));
  return { selection, assessment };
}

interface TrainingComputation {
  artifact: V11FrozenPipeline;
  finalBaseModel: ConstitutionGuardedModel;
  selection: ReturnType<typeof selectV11Threshold>;
}

/** Recompute every non-EPL input used by the frozen artifact. */
function computeFrozenPipeline(
  trainingBytes: Buffer,
  development: PreparedDevelopment,
): TrainingComputation {
  const bundles = buildDevelopmentBundles(development);
  const selection = selectV11Threshold(bundles.selection, bundles.assessment);

  // This post-selection non-EPL refit is frozen immediately afterward. No EPL
  // archive is opened by this function.
  const finalBaseModel = fitConstitutionGuardedModel(development.all.map(trainingRow), modelOptions());
  const artifact = makeV11FrozenPipeline({
    trainingArchiveSha256: sha256Bytes(trainingBytes),
    baseModel: finalBaseModel,
    selectedThreshold: selection.selectedThreshold,
    dynamicApproved: selection.dynamicApproved,
    varianceMetric: V11_VARIANCE_METRIC,
    thresholdGrid: [...V11_THRESHOLD_CANDIDATES],
    fallbackThreshold: V11_FALLBACK_THRESHOLD,
    ensembleWeight: V11_ENSEMBLE_WEIGHT,
    exactNonInferiorityMarginPP: V11_EXACT_NON_INFERIORITY_MARGIN_PP,
    sameHoldoutMassiveMeanPoints: V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
    training: {
      innerTrainFixtures: development.innerTrain.length,
      thresholdSelectionFixtures: development.thresholdSelection.length,
      thresholdSelectionFoldCutoffs: [...V11_THRESHOLD_SELECTION_FOLD_CUTOFFS],
      thresholdAssessmentFixtures: development.thresholdAssessment.length,
      finalFitFixtures: finalBaseModel.trainingFixtures,
      causalObservationsChecked: development.prepared.observationCount,
      skippedByReason: development.prepared.skippedByReason,
    },
    selection: {
      criterion: V11_SELECTION_CRITERION,
      assessmentCriterion: V11_ASSESSMENT_CRITERION,
      selectedCandidate: selection.selectedCandidate,
      candidates: selection.candidates,
      selectionReport: selection.selectionReport,
      assessmentReport: selection.assessmentReport,
      assessmentGatePassed: selection.assessmentGatePassed,
      fallbackReason: selection.fallbackReason,
    },
  });
  validateV11FrozenPipeline(artifact, sha256Bytes(trainingBytes));
  return { artifact, finalBaseModel, selection };
}

async function runTraining(args: Arguments, trainingBytes: Buffer): Promise<void> {
  const development = prepareDevelopment(trainingBytes);
  const { artifact, finalBaseModel, selection } = computeFrozenPipeline(trainingBytes, development);
  if (!args.pipelineOut) throw new Error("Training pipeline output path is required.");
  await writeFile(args.pipelineOut, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");

  const report: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V11_PROTOCOL_VERSION,
    frozenProtocol: V11_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    v8Modified: false,
    v9Modified: false,
    v10Modified: false,
    status: "training_complete_same_holdout_pending",
    pipelineArtifact: args.pipelineOut,
    pipelineSha256: artifact.pipelineSha256,
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: development.excludedFixtures,
      eligibleNonEplFixtures: development.prepared.rows.length,
      innerTrainFixtures: development.innerTrain.length,
      thresholdSelectionFixtures: development.thresholdSelection.length,
      thresholdSelectionFoldCutoffs: [...V11_THRESHOLD_SELECTION_FOLD_CUTOFFS],
      thresholdAssessmentFixtures: development.thresholdAssessment.length,
      finalFitFixtures: finalBaseModel.trainingFixtures,
      skippedByReason: development.prepared.skippedByReason,
      causalObservationsChecked: development.prepared.observationCount,
      eplRowsInTrainingDataset: 0,
      trainingArchiveSha256: sha256Bytes(trainingBytes),
      holdoutReadDuringTraining: false,
    },
    thresholdSelection: {
      selectedThreshold: selection.selectedThreshold,
      dynamicApproved: selection.dynamicApproved,
      selectedCandidate: selection.selectedCandidate,
      candidates: selection.candidates,
      selectionReport: selection.selectionReport,
      assessmentReport: selection.assessmentReport,
      assessmentGatePassed: selection.assessmentGatePassed,
      fallbackReason: selection.fallbackReason,
      selectionCriterion: V11_SELECTION_CRITERION,
      assessmentCriterion: V11_ASSESSMENT_CRITERION,
    },
    finalModel: {
      baseModel: finalBaseModel,
      selectedThreshold: selection.selectedThreshold,
      dynamicApproved: selection.dynamicApproved,
      ridgeLambda: V11_RIDGE_LAMBDA,
      nbSize: V11_NB_SIZE,
      maxGoals: V11_MAX_GOALS,
      rho: V11_RHO,
      trainingFixtures: finalBaseModel.trainingFixtures,
      finalModelConverged: finalBaseModel.home.converged && finalBaseModel.away.converged,
    },
    guardrails: {
      varianceMetric: V11_VARIANCE_METRIC,
      switchingRule: V11_FROZEN_PROTOCOL.switchingRule,
      exactNonInferiorityMarginPP: V11_EXACT_NON_INFERIORITY_MARGIN_PP,
      fallbackThreshold: V11_FALLBACK_THRESHOLD,
      fallbackReason: selection.fallbackReason,
    },
    finalExam: {
      status: "unavailable",
      reason: "No EPL archive was read during V11 training or pipeline freezing.",
      eligibleFixtures: 0,
      champion: false,
    },
  };
  if (args.jsonOut) await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`[v11] frozen protocol=${V11_PROTOCOL_VERSION}; selected tau=${selection.selectedThreshold}; dynamicApproved=${selection.dynamicApproved}; final base rows=${finalBaseModel.trainingFixtures}`);
  console.log(`[v11] folds inner=${development.innerTrain.length} selection=${development.thresholdSelection.length} assessment=${development.thresholdAssessment.length}; holdout=unread`);
  console.log(`Wrote frozen V11 pipeline ${args.pipelineOut}`);
  if (args.jsonOut) console.log(`Wrote ${args.jsonOut}`);
}

async function runExam(args: Arguments, trainingBytes: Buffer): Promise<void> {
  if (!args.frozenPipeline || !args.holdoutArchive || args.examType !== "same-holdout") {
    throw new Error("Exam arguments are incomplete.");
  }
  const artifact = JSON.parse(await readFile(args.frozenPipeline, "utf8")) as V11FrozenPipeline;
  const trainingHash = sha256Bytes(trainingBytes);
  validateV11FrozenPipeline(artifact, trainingHash);
  const development = prepareDevelopment(trainingBytes);
  assertDevelopmentMatchesArtifact(development, artifact);
  const recomputed = computeFrozenPipeline(trainingBytes, development);
  if (JSON.stringify(artifact) !== JSON.stringify(recomputed.artifact)) {
    throw new Error("V11 frozen pipeline does not match the deterministic non-EPL recomputation.");
  }

  // No holdout bytes have been read before this point. The recomputation only
  // verifies the frozen non-EPL artifact; it selects no new model or threshold.
  const holdoutBytes = await readFile(args.holdoutArchive);
  const holdoutArchive = parseV8Archive(holdoutBytes, "holdout");
  assertExamWindow(holdoutArchive.dataset.fixtures);
  const holdoutPrepared = prepareV8Rows(
    holdoutArchive.dataset,
    "holdout",
    () => diagnosticHoldoutSplit,
  );
  assertV8HoldoutIsolation(development.all, holdoutPrepared.rows);
  if (holdoutPrepared.rows.length !== V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS) {
    throw new Error(
      `V11 same-holdout diagnostic requires ${V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS} eligible rows; received ${holdoutPrepared.rows.length}.`,
    );
  }
  const scored: V11ScoredRow[] = scoreV11Rows(
    holdoutPrepared.rows,
    artifact.baseModel,
    artifact.selectedThreshold,
    artifact.dynamicApproved,
  );
  const report = compareV11Rows(scored);
  const baselineVerification = verifyV11Baseline(
    holdoutPrepared.rows, artifact.baseModel, scored,
  );
  printComparison(report);

  const exactDifferencePP = report.v11.exactHitRate - report.v8.exactHitRate;
  const exactNonInferior = exactDifferencePP >= -V11_EXACT_NON_INFERIORITY_MARGIN_PP;
  const numericalImprovement = report.v11.totalPoints > report.v8.totalPoints &&
    report.v11.outcomeHitRate > report.v8.outcomeHitRate;
  const pairedSignificance = report.v11VsV8.points.significantImprovement;
  const massiveMarginPassed = report.v11VsV8.points.meanDifference >= V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS &&
    report.v11VsV8.points.ci95 !== null && report.v11VsV8.points.ci95[0] > 0;
  const champion = report.fixtures === V11_SAME_HOLDOUT_EXPECTED_ELIGIBLE_ROWS &&
    numericalImprovement && pairedSignificance && exactNonInferior &&
    massiveMarginPassed && baselineVerification.byteIdentical;
  const fallbackCount = scored.filter((row) => row.selection.usedFallback).length;
  const safetyCount = scored.filter((row) => row.selection.usedSafety).length;
  const pickChangeCount = scored.filter((row) =>
    row.v11.scoreline !== row.v8.scoreline || row.v11.outcome !== row.v8.outcome).length;
  const output: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V11_PROTOCOL_VERSION,
    frozenProtocol: V11_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    v8Modified: false,
    v9Modified: false,
    v10Modified: false,
    status: "same_holdout_diagnostic_completed_experimental_only",
    examType: "same-holdout",
    independentExam: false,
    sameHoldoutDiagnostic: true,
    diagnosticRowSplit: V11_DIAGNOSTIC_ROW_SPLIT,
    pipelineArtifact: args.frozenPipeline,
    pipelineSha256: artifact.pipelineSha256,
    selectedThreshold: artifact.selectedThreshold,
    dynamicApproved: artifact.dynamicApproved,
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: development.excludedFixtures,
      eligibleNonEplFixtures: development.prepared.rows.length,
      innerTrainFixtures: development.innerTrain.length,
      thresholdSelectionFixtures: development.thresholdSelection.length,
      thresholdSelectionFoldCutoffs: [...V11_THRESHOLD_SELECTION_FOLD_CUTOFFS],
      thresholdAssessmentFixtures: development.thresholdAssessment.length,
      finalFitFixtures: artifact.baseModel.trainingFixtures,
      trainingArchiveSha256: trainingHash,
      holdoutArchiveSha256: sha256Bytes(holdoutBytes),
      holdoutExcludedOppositeLeagueFixtures: holdoutArchive.excludedFixtures,
      holdoutEligibleFixtures: holdoutPrepared.rows.length,
      holdoutSkippedByReason: holdoutPrepared.skippedByReason,
      holdoutCausalObservationsChecked: holdoutPrepared.observationCount,
      frozenPipelineVerified: true,
      holdoutReadAfterFreeze: true,
      eplRowsInTrainingDataset: 0,
    },
    thresholdSelection: {
      selectedThreshold: artifact.selectedThreshold,
      dynamicApproved: artifact.dynamicApproved,
      selectedCandidate: artifact.selection.selectedCandidate,
      candidates: artifact.selection.candidates,
      selectionReport: artifact.selection.selectionReport,
      assessmentReport: artifact.selection.assessmentReport,
      assessmentGatePassed: artifact.selection.assessmentGatePassed,
      fallbackReason: artifact.selection.fallbackReason,
    },
    finalModel: {
      baseModel: artifact.baseModel,
      selectedThreshold: artifact.selectedThreshold,
      dynamicApproved: artifact.dynamicApproved,
      ridgeLambda: V11_RIDGE_LAMBDA,
      trainingFixtures: artifact.baseModel.trainingFixtures,
      finalModelConverged: artifact.baseModel.home.converged && artifact.baseModel.away.converged,
    },
    baselineVerification,
    finalExam: {
      status: "completed",
      examType: "same-holdout",
      independentExam: false,
      archive: args.holdoutArchive,
      eligibleFixtures: report.fixtures,
      skippedByReason: holdoutPrepared.skippedByReason,
      causalObservationsChecked: holdoutPrepared.observationCount,
      comparison: {
        v6: report.v6,
        v8: report.v8,
        v11: report.v11,
        v11VsV6: report.v11VsV6,
        v11VsV8: report.v11VsV8,
        sameRows: true,
      },
      acceptanceGate: {
        requirement: V11_SAME_HOLDOUT_CHAMPION_GATE,
        numericalImprovement,
        pairedSignificance,
        exactDifferencePP,
        exactNonInferior,
        massiveMarginRequired: V11_SAME_HOLDOUT_MASSIVE_MEAN_POINTS,
        massiveMarginPassed,
        baselineByteIdentical: baselineVerification.byteIdentical,
        passed: champion,
      },
      champion,
      fallbackCount,
      safetyCount,
      pickChangeCount,
      scored: serializeV11DiagnosticRows(scored),
      overfittingResistanceEstablished: false,
      statisticalSignificanceEstablished: pairedSignificance,
      interpretation: "Same-holdout diagnostic only; the strict massive-margin gate is required for any champion claim and no post-exam retuning is permitted.",
    },
  };
  if (args.jsonOut) await writeFile(args.jsonOut, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`[v11] exam=same-holdout; eligible=${report.fixtures}; fallback=${fallbackCount}; safety=${safetyCount}; pickChanges=${pickChangeCount}; baselineByteIdentical=${baselineVerification.byteIdentical}; champion=${champion ? "yes" : "no"}`);
  console.log("[v11] V6, V8, V9, and V10 were not modified; no post-exam tuning is permitted.");
  if (args.jsonOut) console.log(`Wrote ${args.jsonOut}`);
  if (args.requireImprovement && !champion) {
    console.error("[v11] acceptance gate failed or is unavailable: V11 is not champion-qualified");
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/backtest-v11-no-cheat.ts --training-archive=PATH (--pipeline-out=PATH | --frozen-pipeline=PATH --holdout-archive=PATH --exam-type=same-holdout) [--json-out=PATH] [--require-improvement]");
    return;
  }
  console.log(`[v11] frozen protocol=${V11_PROTOCOL_VERSION}; architecture=${V11_FROZEN_PROTOCOL.architecture}`);
  const trainingBytes = await readFile(args.trainingArchive);
  if (args.holdoutArchive) await runExam(args, trainingBytes);
  else await runTraining(args, trainingBytes);
}

void main().catch((error: unknown) => {
  console.error("[v11] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
