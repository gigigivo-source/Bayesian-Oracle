#!/usr/bin/env node
/**
 * Export the frozen V8 production fit without reading an EPL holdout.
 *
 * Ridge 10 was selected by the existing non-EPL chronological validation in
 * scripts/backtest-v8-no-cheat.ts. This exporter deliberately does not tune it
 * again and never accepts a holdout archive argument.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  fitConstitutionGuardedModel,
  type ConstitutionTrainingRow,
} from "../src/lib/backtest/constitutionGuardedModel";
import {
  assertV8InnerIsolation,
  parseV8Archive,
  prepareV8Rows,
} from "../src/lib/backtest/v8Archive";
import type { V8ReplayRow } from "../src/lib/backtest/v8Replay";
import {
  V8_INNER_TRAIN_CUTOFF,
  V8_INNER_VALIDATION_CUTOFF,
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_PROTOCOL_VERSION,
  V8_RHO,
} from "../src/lib/backtest/v8Protocol";

const SELECTED_RIDGE_LAMBDA = 10;
const DEFAULT_ARCHIVE = "data/historical/phase10/merged-historical-xg.json.gz";
const DEFAULT_OUT = "src/lib/backtest/v8ProductionModel.json";
const FROZEN_TRAINING_ARCHIVE_SHA256 =
  "b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218" as const;

function option(args: readonly string[], name: string): string | null {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? null;
}

function trainingRow(row: V8ReplayRow): ConstitutionTrainingRow {
  return { features: row.features.values, homeGoals: row.actual[0], awayGoals: row.actual[1] };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: npx tsx scripts/export-v8-production-model.ts [--training-archive=PATH] [--out=PATH]\nFits non-EPL rows only with the frozen selected ridge=${SELECTED_RIDGE_LAMBDA}.`);
    return;
  }
  for (const arg of args) {
    if (!arg.startsWith("--training-archive=") && !arg.startsWith("--out=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const archivePath = option(args, "training-archive") ?? DEFAULT_ARCHIVE;
  const outPath = option(args, "out") ?? DEFAULT_OUT;
  const bytes = await readFile(archivePath);
  const archiveSha256 = createHash("sha256").update(bytes).digest("hex");
  if (archiveSha256 !== FROZEN_TRAINING_ARCHIVE_SHA256) {
    throw new Error(`Refusing to export a non-frozen training archive (SHA-256 ${archiveSha256}).`);
  }
  const archive = parseV8Archive(bytes, "training");
  const prepared = prepareV8Rows(archive.dataset, "training", (predictionAt) => {
    if (Date.parse(predictionAt) < Date.parse(V8_INNER_TRAIN_CUTOFF)) return "non_epl_train";
    if (Date.parse(predictionAt) < Date.parse(V8_INNER_VALIDATION_CUTOFF)) return "non_epl_validation";
    throw new Error(`Non-EPL row is after the frozen development window: ${predictionAt}`);
  });
  const train = prepared.rows.filter((row) => row.split === "non_epl_train");
  const validation = prepared.rows.filter((row) => row.split === "non_epl_validation");
  assertV8InnerIsolation(train, validation);
  const rows = [...train, ...validation].sort((left, right) =>
    Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id));
  const model = fitConstitutionGuardedModel(rows.map(trainingRow), {
    ridgeLambda: SELECTED_RIDGE_LAMBDA,
    nbSize: V8_NB_SIZE,
    maxGoals: V8_MAX_GOALS,
    rho: V8_RHO,
  });
  if (!model.home.converged || !model.away.converged) {
    throw new Error("Refusing to export a non-converged V8 model.");
  }
  const artifact = {
    schemaVersion: 1,
    protocolVersion: V8_PROTOCOL_VERSION,
    selectedRidgeLambda: SELECTED_RIDGE_LAMBDA,
    trainingData: "non-EPL only",
    trainingArchive: archivePath,
    trainingArchiveSha256: archiveSha256,
    freshEplExamUsedForFit: false,
    status: "training_complete_fresh_exam_pending",
    productionDeploymentApproved: false,
    // This flag describes the frozen research gate, not the executive decision
    // to deploy the best available model in the app.
    championQualified: false,
    model,
  };
  await writeFile(outPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  console.log(`Wrote ${outPath}: ${model.trainingFixtures} non-EPL fixtures, ridge=${SELECTED_RIDGE_LAMBDA}, converged=true`);
}

void main().catch((error: unknown) => {
  console.error(`[v8-model-export] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
