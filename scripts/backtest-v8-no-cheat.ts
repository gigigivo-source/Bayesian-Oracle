#!/usr/bin/env node
/**
 * V8 No-Cheat protocol. Training/tuning archives must contain non-EPL data only;
 * the optional fresh holdout archive must contain EPL fixtures later than all
 * training rows. No existing EPL row is used as an untouched final exam.
 *
 * Examples:
 *   npx tsx scripts/backtest-v8-no-cheat.ts --training-archive=data/historical/phase10/merged-historical-xg.json.gz
 *   npx tsx scripts/backtest-v8-no-cheat.ts --training-archive=train.json.gz --holdout-archive=fresh-epl.json.gz --json-out=/tmp/v8-report.json
 */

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
  compareV8Rows,
  scoreV8Rows,
  type V8PairedReport,
  type V8ReplayRow,
  type V8ScoredRow,
} from "../src/lib/backtest/v8Replay";
import {
  V8_FROZEN_PROTOCOL,
  V8_BASELINE_OHR_PERCENT,
  V8_BASELINE_POINTS,
  V8_INNER_TRAIN_CUTOFF,
  V8_INNER_VALIDATION_CUTOFF,
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_PROTOCOL_VERSION,
  V8_RHO,
  V8_RIDGE_CANDIDATES,
} from "../src/lib/backtest/v8Protocol";

interface Arguments {
  trainingArchive: string;
  holdoutArchive: string | null;
  jsonOut: string | null;
  requireImprovement: boolean;
  help: boolean;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  for (const arg of argv) {
    if (!["--help", "-h", "--require-improvement"].includes(arg) && !arg.startsWith("--training-archive=") &&
        !arg.startsWith("--holdout-archive=") && !arg.startsWith("--json-out=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    trainingArchive: optionValue(argv, "training-archive") ?? "data/historical/phase10/merged-historical-xg.json.gz",
    holdoutArchive: optionValue(argv, "holdout-archive") ?? null,
    jsonOut: optionValue(argv, "json-out") ?? null,
    requireImprovement: argv.includes("--require-improvement"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function innerSplit(predictionAt: string): "non_epl_train" | "non_epl_validation" {
  if (Date.parse(predictionAt) < Date.parse(V8_INNER_TRAIN_CUTOFF)) return "non_epl_train";
  if (Date.parse(predictionAt) < Date.parse(V8_INNER_VALIDATION_CUTOFF)) return "non_epl_validation";
  throw new Error(`Non-EPL training row is after the frozen development window: ${predictionAt}`);
}

function trainingRow(row: V8ReplayRow): {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
} {
  return { features: row.features.values, homeGoals: row.actual[0], awayGoals: row.actual[1] };
}

function byTime(left: V8ReplayRow, right: V8ReplayRow): number {
  return Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id);
}

function printComparison(label: string, report: V8PairedReport): void {
  console.log(
    `${label}: V6 ${report.v6.totalPoints} points / ${report.v6.outcomeHitRate.toFixed(2)}% OHR; ` +
    `V8 ${report.v8.totalPoints} points / ${report.v8.outcomeHitRate.toFixed(2)}% OHR; ` +
    `paired mean=${report.points.meanDifference.toFixed(4)}; ` +
    `95% CI=${report.points.ci95 ? `[${report.points.ci95[0].toFixed(4)}, ${report.points.ci95[1].toFixed(4)}]` : "unavailable"}; ` +
    `p=${report.points.pValue ?? "unavailable"}`,
  );
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/backtest-v8-no-cheat.ts --training-archive=PATH [--holdout-archive=PATH] [--json-out=PATH] [--require-improvement]");
    return;
  }
  console.log(`[v8] frozen protocol=${V8_PROTOCOL_VERSION}; architecture=${V8_FROZEN_PROTOCOL.architecture}`);

  const trainingArchive = parseV8Archive(await readFile(args.trainingArchive), "training");
  const prepared = prepareV8Rows(trainingArchive.dataset, "training", innerSplit);
  const train = prepared.rows.filter((row) => row.split === "non_epl_train").sort(byTime);
  const validation = prepared.rows.filter((row) => row.split === "non_epl_validation").sort(byTime);
  assertV8InnerIsolation(train, validation);
  // The candidates see non-EPL train/validation only. No EPL archive is read in
  // this selection loop, and no holdout result is available to any fit.
  const candidates: Array<{
    ridgeLambda: number;
    converged: boolean;
    validation: V8PairedReport;
  }> = [];
  let selectedLambda: number | null = null;
  let selectedMean = Number.NEGATIVE_INFINITY;
  for (const ridgeLambda of V8_RIDGE_CANDIDATES) {
    const model = fitConstitutionGuardedModel(train.map(trainingRow), {
      ridgeLambda,
      nbSize: V8_NB_SIZE,
      maxGoals: V8_MAX_GOALS,
      rho: V8_RHO,
    });
    const validationReport = compareV8Rows(scoreV8Rows(validation, model));
    candidates.push({
      ridgeLambda,
      converged: model.home.converged && model.away.converged,
      validation: validationReport,
    });
    printComparison(`Inner validation candidate ridge=${ridgeLambda}`, validationReport);
    if (selectedLambda === null ||
        validationReport.points.meanDifference > selectedMean + 1e-12 ||
        (Math.abs(validationReport.points.meanDifference - selectedMean) <= 1e-12 && ridgeLambda > selectedLambda)) {
      selectedLambda = ridgeLambda;
      selectedMean = validationReport.points.meanDifference;
    }
  }
  if (selectedLambda === null) throw new Error("No V8 validation model was fitted.");
  const finalModel: ConstitutionGuardedModel = fitConstitutionGuardedModel(
    [...train, ...validation].map(trainingRow),
    { ridgeLambda: selectedLambda, nbSize: V8_NB_SIZE, maxGoals: V8_MAX_GOALS, rho: V8_RHO },
  );
  const finalValidationReport = compareV8Rows(scoreV8Rows(validation, finalModel));

  // Read and score the EPL archive only after the final non-EPL fit and ridge
  // selection are complete. The archive checks make chronology and causal-input
  // failures fatal; they do not by themselves prove external freshness.
  let holdoutScored: V8ScoredRow[] = [];
  let holdoutReport: V8PairedReport | null = null;
  let holdoutExcludedFixtures = 0;
  let holdoutSkippedByReason: Record<string, number> = {};
  let holdoutObservationCount = 0;
  if (args.holdoutArchive) {
    const holdoutArchive = parseV8Archive(await readFile(args.holdoutArchive), "holdout");
    const holdoutPrepared = prepareV8Rows(
      holdoutArchive.dataset,
      "holdout",
      () => "fresh_epl_holdout",
    );
    assertV8HoldoutIsolation([...train, ...validation], holdoutPrepared.rows);
    holdoutScored = scoreV8Rows(holdoutPrepared.rows, finalModel);
    holdoutReport = compareV8Rows(holdoutScored);
    holdoutExcludedFixtures = holdoutArchive.excludedFixtures;
    holdoutSkippedByReason = holdoutPrepared.skippedByReason;
    holdoutObservationCount = holdoutPrepared.observationCount;
    printComparison("Fresh EPL final exam (only if explicitly supplied)", holdoutReport);
  }

  const freshExamCompleted = holdoutReport !== null;
  const freshExamFixtures = holdoutReport?.fixtures ?? 0;
  const literalPointsBeaten = freshExamCompleted &&
    (holdoutReport?.v8.totalPoints ?? 0) > V8_BASELINE_POINTS;
  const literalOhrBeaten = freshExamCompleted &&
    (holdoutReport?.v8.outcomeHitRate ?? 0) > V8_BASELINE_OHR_PERCENT;
  const sameRowImprovement = freshExamCompleted &&
    (holdoutReport?.points.meanDifference ?? 0) > 0;
  const likeForLikeFixtureCount = freshExamCompleted && freshExamFixtures === 722;
  const champion = freshExamCompleted && likeForLikeFixtureCount &&
    literalPointsBeaten && literalOhrBeaten && sameRowImprovement;

  const report: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V8_PROTOCOL_VERSION,
    frozenProtocol: V8_FROZEN_PROTOCOL,
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    status: freshExamCompleted ? "fresh_exam_completed_experimental_only" : "training_complete_fresh_exam_pending",
    archiveIsolation: {
      trainingExcludedOppositeLeagueFixtures: trainingArchive.excludedFixtures,
      eligibleNonEplFixtures: prepared.rows.length,
      trainFixtures: train.length,
      validationFixtures: validation.length,
      skippedByReason: prepared.skippedByReason,
      causalObservationsChecked: prepared.observationCount,
      eplRowsInTrainingDataset: 0,
      innerTrainCutoff: V8_INNER_TRAIN_CUTOFF,
      innerValidationCutoff: V8_INNER_VALIDATION_CUTOFF,
      innerSplitsStrictlyForward: true,
      innerTrainingLabelsHaveCompletionBuffer: true,
    },
    modelSelection: {
      data: "non-EPL chronological train fit; non-EPL validation scored",
      selectedRidgeLambda: selectedLambda,
      candidates: candidates.map((candidate) => ({
        ridgeLambda: candidate.ridgeLambda,
        converged: candidate.converged,
        validationPointsMeanDifference: candidate.validation.points.meanDifference,
        validationPointsCi95: candidate.validation.points.ci95,
        validationV6Points: candidate.validation.v6.totalPoints,
        validationV8Points: candidate.validation.v8.totalPoints,
      })),
    },
    finalModel: {
      type: "two ridge-regularized NB2 regressions; training-only scaler; Dixon-Coles correction",
      ridgeLambda: selectedLambda,
      nbSize: V8_NB_SIZE,
      maxGoals: V8_MAX_GOALS,
      rho: V8_RHO,
      trainingFixtures: finalModel.trainingFixtures,
      finalModelConverged: finalModel.home.converged && finalModel.away.converged,
      finalModel,
    },
    finalInnerValidationDiagnostic: {
      ...finalValidationReport,
      evaluationBasis: "non-EPL validation was used to select ridge and is included in the final refit",
      notAnOutOfSampleEstimate: true,
      interpretation: "Post-selection development diagnostic only; not a fresh-exam or champion result.",
    },
    finalExam: {
      status: freshExamCompleted ? "completed" : "unavailable",
      reason: freshExamCompleted
        ? "Explicitly supplied EPL archive scored after the final non-EPL fit; external fresh/unseen provenance must still be verified independently."
        : "No verified fresh, unseen, later EPL archive with results, decision odds, and causal xG/features was supplied.",
      archive: args.holdoutArchive,
      excludedOppositeLeagueFixtures: holdoutExcludedFixtures,
      eligibleFixtures: freshExamFixtures,
      skippedByReason: holdoutSkippedByReason,
      causalObservationsChecked: holdoutObservationCount,
      baseline: {
        fixtures: 722,
        points: V8_BASELINE_POINTS,
        outcomeHitRatePercent: V8_BASELINE_OHR_PERCENT,
        basis: "existing 722 EPL fixtures; diagnostic reference only, not a V8 fresh-exam baseline",
      },
      comparison: holdoutReport ? {
        v6: holdoutReport.v6,
        v8: holdoutReport.v8,
        pairedPoints: holdoutReport.points,
        exact: holdoutReport.exact,
        outcome: holdoutReport.outcome,
        likeForLikeWith722RowBaseline: likeForLikeFixtureCount,
        pairedDifferenceSignificant: holdoutReport.points.significantImprovement,
      } : null,
      acceptanceGate: {
        requirement: "fresh exam only; V8 total points > 4400, OHR > 50.42%, and positive paired V8-minus-V6 improvement; champion additionally requires a like-for-like 722-row comparison",
        literalPointsBeaten,
        literalOhrBeaten,
        sameRowImprovement,
        likeForLikeFixtureCount,
        passed: champion,
      },
      champion,
      scored: holdoutScored,
      overfittingResistanceEstablished: false,
      statisticalSignificanceEstablished: false,
      interpretation: "A numerical gain alone is not proof of overfitting resistance or statistical significance; retain the paired intervals and p-values.",
    },
  };

  printComparison("Final inner non-EPL validation diagnostic (not a final exam)", finalValidationReport);
  const examStatus = freshExamCompleted ? "completed" : "unavailable";
  console.log(`[v8] selected ridge=${selectedLambda}; final fit rows=${finalModel.trainingFixtures}; fresh exam=${examStatus}; champion=${champion ? "yes" : "no"}`);
  console.log("[v8] Existing 722 EPL fixtures were not used as V8 training, tuning, or an untouched final exam.");
  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.jsonOut}`);
  }
  if (args.requireImprovement && !champion) {
    console.error("[v8] acceptance gate failed or is unavailable: no champion-qualified fresh EPL exam; V6 remains unchanged");
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("[v8] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
