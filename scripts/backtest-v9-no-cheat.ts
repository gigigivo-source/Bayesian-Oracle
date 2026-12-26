#!/usr/bin/env node
/**
 * V9 optimized smart ensemble under a two-phase No-Cheat protocol.
 *
 * Phase 1 (no holdout): select the V6 weight using non-EPL inner validation and
 * write a frozen selection artifact. Phase 2: supply that artifact and the same
 * EPL holdout; the CLI recomputes the non-EPL selection, verifies the artifact,
 * fits the final non-EPL model, and only then reads the EPL archive.
 *
 * Phase 1:
 *   npx tsx scripts/backtest-v9-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --selection-out=/tmp/v9-frozen-selection.json \
 *     --json-out=/tmp/v9-training-report.json
 *
 * Phase 2:
 *   npx tsx scripts/backtest-v9-no-cheat.ts \
 *     --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
 *     --frozen-selection=/tmp/v9-frozen-selection.json \
 *     --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
 *     --json-out=/tmp/v9-report.json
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
  V9_FROZEN_PROTOCOL,
  V9_INNER_TRAIN_CUTOFF,
  V9_INNER_VALIDATION_CUTOFF,
  V9_MAX_GOALS,
  V9_NB_SIZE,
  V9_PROTOCOL_VERSION,
  V9_RHO,
  V9_RIDGE_LAMBDA,
} from "../src/lib/backtest/v9Protocol";
import {
  selectV9Weight,
  type V9WeightCandidateSummary,
  type V9WeightSelection,
} from "../src/lib/backtest/v9Selection";
import {
  compareV9Rows,
  scoreV9Rows,
  type V9PairedReport,
  type V9ReplayRow,
  type V9ScoredRow,
} from "../src/lib/backtest/v9Replay";

interface Arguments {
  trainingArchive: string;
  holdoutArchive: string | null;
  jsonOut: string | null;
  selectionOut: string | null;
  frozenSelection: string | null;
  requireImprovement: boolean;
  help: boolean;
}

interface FrozenSelectionArtifact {
  schemaVersion: number;
  protocolVersion: string;
  protocolSha256: string;
  trainingArchive: { path: string; sha256: string };
  selectedRidgeLambda: number;
  selectedV6Weight: number;
  selectedMlWeight: number;
  selectionCriterion: string;
  candidates: V9WeightCandidateSummary[];
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  const allowed = new Set([
    "--help", "-h", "--require-improvement",
  ]);
  const prefixes = [
    "--training-archive=", "--holdout-archive=", "--json-out=",
    "--selection-out=", "--frozen-selection=",
  ];
  for (const arg of argv) {
    if (!allowed.has(arg) && !prefixes.some((prefix) => arg.startsWith(prefix))) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const args: Arguments = {
    trainingArchive: optionValue(argv, "training-archive") ?? "data/historical/phase10/merged-historical-xg.json.gz",
    holdoutArchive: optionValue(argv, "holdout-archive") ?? null,
    jsonOut: optionValue(argv, "json-out") ?? null,
    selectionOut: optionValue(argv, "selection-out") ?? null,
    frozenSelection: optionValue(argv, "frozen-selection") ?? null,
    requireImprovement: argv.includes("--require-improvement"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
  if (args.holdoutArchive && !args.frozenSelection) {
    throw new Error("A fresh exam requires --frozen-selection; run the training-only phase first.");
  }
  if (args.frozenSelection && args.selectionOut) {
    throw new Error("--selection-out cannot be combined with --frozen-selection; the frozen artifact must remain unchanged.");
  }
  return args;
}

function innerSplit(predictionAt: string): "non_epl_train" | "non_epl_validation" {
  if (Date.parse(predictionAt) < Date.parse(V9_INNER_TRAIN_CUTOFF)) return "non_epl_train";
  if (Date.parse(predictionAt) < Date.parse(V9_INNER_VALIDATION_CUTOFF)) return "non_epl_validation";
  throw new Error(`Non-EPL training row is after the frozen development window: ${predictionAt}`);
}

function trainingRow(row: V9ReplayRow): {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
} {
  return { features: row.features.values, homeGoals: row.actual[0], awayGoals: row.actual[1] };
}

function byTime(left: V9ReplayRow, right: V9ReplayRow): number {
  return Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function protocolSha256(): string {
  return sha256(Buffer.from(JSON.stringify(V9_FROZEN_PROTOCOL), "utf8"));
}

function printComparison(label: string, report: V9PairedReport): void {
  const ci = report.v9VsV8.points.ci95;
  console.log(
    `${label}: V6 ${report.v6.totalPoints} points / ${report.v6.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V8 ${report.v8.totalPoints} points / ${report.v8.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V9 ${report.v9.totalPoints} points / ${report.v9.outcomeHitRate.toFixed(2)}% OHR; ` +
    `paired V9-V8 mean=${report.v9VsV8.points.meanDifference.toFixed(4)}; ` +
    `95% CI=${ci ? `[${ci[0].toFixed(4)}, ${ci[1].toFixed(4)}]` : "unavailable"}; ` +
    `p=${report.v9VsV8.points.pValue ?? "unavailable"}`,
  );
}

function makeArtifact(
  args: Arguments,
  trainingBytes: Buffer,
  selection: V9WeightSelection,
): FrozenSelectionArtifact {
  return {
    schemaVersion: 1,
    protocolVersion: V9_PROTOCOL_VERSION,
    protocolSha256: protocolSha256(),
    trainingArchive: { path: args.trainingArchive, sha256: sha256(trainingBytes) },
    selectedRidgeLambda: V9_RIDGE_LAMBDA,
    selectedV6Weight: selection.selectedV6Weight,
    selectedMlWeight: selection.selectedMlWeight,
    selectionCriterion: selection.selectionCriterion,
    candidates: selection.candidates,
  };
}

async function verifyFrozenSelection(
  path: string,
  trainingBytes: Buffer,
  selection: V9WeightSelection,
): Promise<FrozenSelectionArtifact> {
  const artifact = JSON.parse(await readFile(path, "utf8")) as FrozenSelectionArtifact;
  if (artifact.schemaVersion !== 1 || artifact.protocolVersion !== V9_PROTOCOL_VERSION ||
      artifact.protocolSha256 !== protocolSha256() ||
      artifact.trainingArchive?.sha256 !== sha256(trainingBytes) ||
      artifact.selectedRidgeLambda !== V9_RIDGE_LAMBDA ||
      artifact.selectedV6Weight !== selection.selectedV6Weight ||
      artifact.selectedMlWeight !== selection.selectedMlWeight ||
      artifact.selectionCriterion !== selection.selectionCriterion ||
      !Array.isArray(artifact.candidates)) {
    throw new Error(`Frozen V9 selection does not match the non-EPL-only recomputation: ${path}`);
  }
  return artifact;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/backtest-v9-no-cheat.ts --training-archive=PATH [--selection-out=PATH] [--frozen-selection=PATH] [--holdout-archive=PATH] [--json-out=PATH] [--require-improvement]");
    return;
  }
  console.log(`[v9] frozen protocol=${V9_PROTOCOL_VERSION}; architecture=${V9_FROZEN_PROTOCOL.architecture}`);

  // This is the only archive read before weight selection. In particular, the
  // holdout path is not opened until after selection and final non-EPL fitting.
  const trainingBytes = await readFile(args.trainingArchive);
  const trainingArchive = parseV8Archive(trainingBytes, "training");
  const prepared = prepareV8Rows(trainingArchive.dataset, "training", innerSplit);
  const train = prepared.rows.filter((row) => row.split === "non_epl_train").sort(byTime);
  const validation = prepared.rows.filter((row) => row.split === "non_epl_validation").sort(byTime);
  assertV8InnerIsolation(train, validation);

  const trainModel = fitConstitutionGuardedModel(train.map(trainingRow), {
    ridgeLambda: V9_RIDGE_LAMBDA,
    nbSize: V9_NB_SIZE,
    maxGoals: V9_MAX_GOALS,
    rho: V9_RHO,
  });
  // No EPL archive is read by selectV9Weight: it receives validation rows and
  // the train-only model only.
  const selection = selectV9Weight(validation, trainModel);
  const selectedWeight = selection.selectedV6Weight;
  const artifact = makeArtifact(args, trainingBytes, selection);
  if (args.frozenSelection) {
    await verifyFrozenSelection(args.frozenSelection, trainingBytes, selection);
  }
  if (args.selectionOut) {
    await writeFile(args.selectionOut, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    console.log(`Wrote frozen V9 selection ${args.selectionOut}`);
  }

  const finalModel: ConstitutionGuardedModel = fitConstitutionGuardedModel(
    [...train, ...validation].map(trainingRow),
    {
      ridgeLambda: V9_RIDGE_LAMBDA,
      nbSize: V9_NB_SIZE,
      maxGoals: V9_MAX_GOALS,
      rho: V9_RHO,
    },
  );
  const finalValidationReport = compareV9Rows(
    scoreV9Rows(validation, finalModel, selectedWeight),
  );

  let holdoutScored: V9ScoredRow[] = [];
  let holdoutReport: V9PairedReport | null = null;
  let holdoutExcludedFixtures = 0;
  let holdoutSkippedByReason: Record<string, number> = {};
  let holdoutObservationCount = 0;
  if (args.holdoutArchive) {
    // The first read of the EPL archive occurs here, after non-EPL selection,
    // frozen-artifact verification, and the final non-EPL fit.
    const holdoutArchive = parseV8Archive(await readFile(args.holdoutArchive), "holdout");
    const holdoutPrepared = prepareV8Rows(
      holdoutArchive.dataset,
      "holdout",
      () => "fresh_epl_holdout",
    );
    assertV8HoldoutIsolation([...train, ...validation], holdoutPrepared.rows);
    holdoutScored = scoreV9Rows(holdoutPrepared.rows, finalModel, selectedWeight);
    holdoutReport = compareV9Rows(holdoutScored);
    holdoutExcludedFixtures = holdoutArchive.excludedFixtures;
    holdoutSkippedByReason = holdoutPrepared.skippedByReason;
    holdoutObservationCount = holdoutPrepared.observationCount;
    printComparison("Fresh EPL same-holdout comparison", holdoutReport);
  }

  const freshExamCompleted = holdoutReport !== null;
  const freshExamFixtures = holdoutReport?.fixtures ?? 0;
  const numericalImprovement = freshExamCompleted && holdoutReport !== null &&
    holdoutReport.v9.totalPoints > holdoutReport.v8.totalPoints &&
    holdoutReport.v9.totalPoints > holdoutReport.v6.totalPoints &&
    holdoutReport.v9.outcomeHitRate > holdoutReport.v8.outcomeHitRate &&
    holdoutReport.v9.outcomeHitRate > holdoutReport.v6.outcomeHitRate &&
    holdoutReport.v9VsV8.points.meanDifference > 0 &&
    holdoutReport.v9VsV6.points.meanDifference > 0;
  const pairedSignificance = freshExamCompleted && holdoutReport !== null &&
    holdoutReport.v9VsV8.points.significantImprovement &&
    holdoutReport.v9VsV6.points.significantImprovement;
  const champion = numericalImprovement && pairedSignificance;
  const frozenSelectionVerified = args.frozenSelection !== null;

  const report: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V9_PROTOCOL_VERSION,
    frozenProtocol: V9_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    v8Modified: false,
    status: freshExamCompleted ? "fresh_exam_completed_experimental_only" : "training_complete_fresh_exam_pending",
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: trainingArchive.excludedFixtures,
      eligibleNonEplFixtures: prepared.rows.length,
      trainFixtures: train.length,
      validationFixtures: validation.length,
      skippedByReason: prepared.skippedByReason,
      causalObservationsChecked: prepared.observationCount,
      eplRowsInTrainingDataset: 0,
      trainingArchiveSha256: sha256(trainingBytes),
      innerTrainCutoff: V9_INNER_TRAIN_CUTOFF,
      innerValidationCutoff: V9_INNER_VALIDATION_CUTOFF,
      innerSplitsStrictlyForward: true,
      innerTrainingLabelsHaveCompletionBuffer: true,
      holdoutReadBeforeWeightSelection: false,
    },
    modelSelection: {
      data: "non-EPL chronological train fit; non-EPL validation scored; no EPL archive read",
      selectedRidgeLambda: V9_RIDGE_LAMBDA,
      ridgeSelectionBasis: V9_FROZEN_PROTOCOL.ridgeSelectionBasis,
      selectedV6Weight: selectedWeight,
      selectedMlWeight: 1 - selectedWeight,
      selectionCriterion: selection.selectionCriterion,
      candidates: selection.candidates,
      frozenSelectionPath: args.frozenSelection,
      frozenSelectionVerified,
    },
    finalModel: {
      type: "two ridge-regularized NB2 regressions; training-only scaler; Dixon-Coles correction",
      ridgeLambda: V9_RIDGE_LAMBDA,
      nbSize: V9_NB_SIZE,
      maxGoals: V9_MAX_GOALS,
      rho: V9_RHO,
      selectedV6Weight: selectedWeight,
      trainingFixtures: finalModel.trainingFixtures,
      finalModelConverged: finalModel.home.converged && finalModel.away.converged,
      finalModel,
    },
    finalInnerValidationDiagnostic: {
      ...finalValidationReport,
      evaluationBasis: "non-EPL validation selected the weight and is included in the final refit",
      notAnOutOfSampleEstimate: true,
      interpretation: "Post-selection development diagnostic only; not a fresh-exam or champion result.",
    },
    finalExam: {
      status: freshExamCompleted ? "completed" : "unavailable",
      reason: freshExamCompleted
        ? "The same EPL archive was read only after non-EPL weight selection, frozen-artifact verification, and final non-EPL fitting; this is a same-holdout comparison, not a new independent exam."
        : "No frozen-selection-verified fresh EPL archive was supplied.",
      archive: args.holdoutArchive,
      excludedOppositeLeagueFixtures: holdoutExcludedFixtures,
      eligibleFixtures: freshExamFixtures,
      skippedByReason: holdoutSkippedByReason,
      causalObservationsChecked: holdoutObservationCount,
      comparison: holdoutReport ? {
        v6: holdoutReport.v6,
        v8: holdoutReport.v8,
        v9: holdoutReport.v9,
        v9VsV6: holdoutReport.v9VsV6,
        v9VsV8: holdoutReport.v9VsV8,
        sameRows: true,
      } : null,
      acceptanceGate: {
        requirement: V9_FROZEN_PROTOCOL.championGate,
        numericalImprovement,
        pairedSignificance,
        passed: champion,
      },
      champion,
      scored: holdoutScored,
      overfittingResistanceEstablished: false,
      statisticalSignificanceEstablished: pairedSignificance,
      interpretation: "A numerical or paired gain is limited to the prespecified same-holdout comparison; it is not proof of general overfitting resistance or production readiness.",
    },
  };

  printComparison("Final inner non-EPL validation diagnostic (not a final exam)", finalValidationReport);
  console.log(`[v9] selected V6 weight=${selectedWeight}; ML weight=${1 - selectedWeight}; ridge=${V9_RIDGE_LAMBDA}; final fit rows=${finalModel.trainingFixtures}; fresh exam=${freshExamCompleted ? "completed" : "unavailable"}; champion=${champion ? "yes" : "no"}`);
  console.log("[v9] Weight selection used non-EPL data only; V6 and V8 were not modified.");
  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.jsonOut}`);
  }
  if (args.requireImprovement && !champion) {
    console.error("[v9] acceptance gate failed or is unavailable: V9 is not champion-qualified; V6 and V8 remain unchanged");
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("[v9] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
