#!/usr/bin/env node
/**
 * Read-only experimental Constitution-Guarded ML backtest.
 *
 *   npx tsx scripts/backtest-constitution-guarded.ts --json-out=/tmp/constitution-guarded-report.json
 *   npx tsx scripts/backtest-constitution-guarded.ts --detail
 *   npx tsx scripts/backtest-constitution-guarded.ts --require-improvement
 *
 * The archive supplies the same 722-fixture EPL population as the V6 replay.
 * Early rows are development data, the middle block is used only for validation
 * and ridge selection, and the later block is an untouched holdout. No network,
 * production predictor, V6 file, or result is used to construct a feature.
 */

import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalFixture,
  type HistoricalOddsQuote,
} from "../src/lib/backtest/ingestion";
import {
  constitutionCausalViolations,
  extractConstitutionFeatures,
} from "../src/lib/backtest/constitutionGuardedFeatures";
import {
  CONSTITUTION_MAX_GOALS,
  CONSTITUTION_NB_SIZE,
  CONSTITUTION_RIDGE_LAMBDA,
  fitConstitutionGuardedModel,
  predictConstitutionGuarded,
  type ConstitutionGuardedModel,
} from "../src/lib/backtest/constitutionGuardedModel";
import {
  compareConstitutionGuardedRows,
  scoreConstitutionGuardedRows,
  summarizeV6Rows,
  type ConstitutionGuardedReplayRow,
  type ConstitutionGuardedScoredRow,
  type ConstitutionPairedReport,
  type ConstitutionSplit,
} from "../src/lib/backtest/constitutionGuardedReplay";

const LEAGUE = "eng.1";
const DEFAULT_ARCHIVE = "data/historical/phase10/merged-historical-xg.json.gz";
const EXPECTED_FIXTURES = 722;
// These cutoffs are fixed before model fitting. They are prediction timestamps,
// not result dates and not the archive's season labels.
const DEVELOPMENT_SPLIT = "2020-01-01T00:00:00.000Z";
const HOLDOUT_SPLIT = "2020-07-01T00:00:00.000Z";
const RIDGE_CANDIDATES = [1, 10, 100] as const;

interface Arguments {
  archive: string;
  jsonOut: string | null;
  detail: boolean;
  requireImprovement: boolean;
  help: boolean;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  const known = new Set(["--detail", "--help", "-h", "--require-improvement", "--require-significant-improvement"]);
  for (const arg of argv) {
    if (!known.has(arg) && !arg.startsWith("--archive=") && !arg.startsWith("--json-out=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    archive: optionValue(argv, "archive") ?? DEFAULT_ARCHIVE,
    jsonOut: optionValue(argv, "json-out") ?? null,
    detail: argv.includes("--detail"),
    requireImprovement: argv.includes("--require-improvement") || argv.includes("--require-significant-improvement"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function parseArchive(bytes: Buffer): HistoricalBacktestDataset {
  const text = bytes[0] === 0x1f && bytes[1] === 0x8b
    ? gunzipSync(bytes).toString("utf8")
    : bytes.toString("utf8");
  return ingestHistoricalDataset(JSON.parse(text) as unknown);
}

function splitFor(predictionAt: string): ConstitutionSplit {
  const timestamp = Date.parse(predictionAt);
  if (timestamp < Date.parse(DEVELOPMENT_SPLIT)) return "development_train";
  if (timestamp < Date.parse(HOLDOUT_SPLIT)) return "development_validation";
  return "untouched_holdout";
}

function trainingRow(row: ConstitutionGuardedReplayRow): {
  features: readonly number[];
  homeGoals: number;
  awayGoals: number;
} {
  return {
    features: row.features.values,
    homeGoals: row.actual[0],
    awayGoals: row.actual[1],
  };
}

function predictWith(
  model: ConstitutionGuardedModel,
  row: ConstitutionGuardedReplayRow,
) {
  return predictConstitutionGuarded(model, row.features.values, row.market.odds);
}

function byTime(left: ConstitutionGuardedReplayRow, right: ConstitutionGuardedReplayRow): number {
  return Date.parse(left.predictionAt) - Date.parse(right.predictionAt) || left.id.localeCompare(right.id);
}

function printSummary(label: string, report: ConstitutionPairedReport, arm: "v6" | "ml"): void {
  const summary = report[arm];
  console.log(
    `${label} ${arm.toUpperCase()}: Points=${summary.totalPoints}; exact=${summary.exactHits}; ` +
      `outcome-only=${summary.outcomeOnlyHits}; misses=${summary.misses}; ` +
      `correct outcomes=${summary.correctOutcomes}; OHR=${summary.outcomeHitRate.toFixed(2)}%; ` +
      `exact rate=${summary.exactHitRate.toFixed(2)}%; fixtures=${summary.fixtures}`,
  );
}

function printComparison(label: string, report: ConstitutionPairedReport): void {
  printSummary(label, report, "v6");
  printSummary(label, report, "ml");
  const points = report.points;
  console.log(
    `  Paired points ML-V6: mean=${points.meanDifference.toFixed(4)}; ` +
      `95% CI=${points.ci95 ? `[${points.ci95[0].toFixed(4)}, ${points.ci95[1].toFixed(4)}]` : "unavailable"}; ` +
      `p=${points.pValue === null ? "unavailable" : points.pValue.toExponential(4)}`,
  );
  for (const [name, comparison] of [["exact", report.exact], ["outcome", report.outcome]] as const) {
    console.log(
      `  Paired ${name} ML-V6: ${comparison.differencePercentagePoints >= 0 ? "+" : ""}` +
        `${comparison.differencePercentagePoints.toFixed(4)} pp; 95% CI=` +
        `${comparison.ci95PercentagePoints ? `[${comparison.ci95PercentagePoints[0].toFixed(4)}, ${comparison.ci95PercentagePoints[1].toFixed(4)}]` : "unavailable"}; ` +
        `ML-only/V6-only=${comparison.mlOnlyCorrect}/${comparison.v6OnlyCorrect}; McNemar p=${comparison.mcNemarPValue.toFixed(6)}`,
    );
  }
}

function assertForwardSplits(
  train: readonly ConstitutionGuardedReplayRow[],
  validation: readonly ConstitutionGuardedReplayRow[],
  holdout: readonly ConstitutionGuardedReplayRow[],
): void {
  if (train.length === 0 || validation.length === 0 || holdout.length === 0) {
    throw new Error("All three chronological Constitution-Guarded splits must be non-empty.");
  }
  const ids = new Set<string>();
  for (const row of [...train, ...validation, ...holdout]) {
    if (ids.has(row.id)) throw new Error(`Fixture appears in more than one split: ${row.id}`);
    ids.add(row.id);
  }
  const max = (rows: readonly ConstitutionGuardedReplayRow[]) => Math.max(...rows.map((row) => Date.parse(row.predictionAt)));
  const min = (rows: readonly ConstitutionGuardedReplayRow[]) => Math.min(...rows.map((row) => Date.parse(row.predictionAt)));
  if (max(train) >= min(validation) || max(validation) >= min(holdout)) {
    throw new Error("Constitution-Guarded splits are not strictly forward in time.");
  }
  const latestKickoff = (rows: readonly ConstitutionGuardedReplayRow[]) =>
    Math.max(...rows.map((row) => Date.parse(row.kickoffAt)));
  // A result label is not available merely because its prediction timestamp is
  // earlier. Require the training matches themselves to have kicked off before
  // the first evaluation cutoff; this archive satisfies both checks.
  if (latestKickoff(train) >= min(validation)) {
    throw new Error("A training result is not available before the validation cutoff.");
  }
  if (latestKickoff([...train, ...validation]) >= min(holdout)) {
    throw new Error("A development result is not available before the holdout cutoff.");
  }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/backtest-constitution-guarded.ts [--archive=PATH] [--json-out=PATH] [--detail] [--require-improvement]");
    return;
  }
  console.log(`[constitution-guarded] read-only experimental replay; archive=${args.archive}`);
  console.log(`[constitution-guarded] splits: train < ${DEVELOPMENT_SPLIT}; validation < ${HOLDOUT_SPLIT}; holdout >= ${HOLDOUT_SPLIT}`);
  console.log("[constitution-guarded] features=rolling xG/xGA + historical goals/corners + decision-time same-book 1X2");

  let archive: HistoricalBacktestDataset;
  try {
    archive = parseArchive(await readFile(args.archive));
  } catch (error) {
    throw new Error(`Could not load Constitution-Guarded archive '${args.archive}': ${error instanceof Error ? error.message : String(error)}`);
  }
  const archiveFixtures = archive.fixtures
    .filter((fixture) => fixture.league_slug === LEAGUE)
    .sort((left, right) => Date.parse(left.prediction_at) - Date.parse(right.prediction_at) || left.id.localeCompare(right.id));
  const results = new Map(archive.results.map((result) => [result.fixture_id, result]));
  const oddsByFixture = new Map<string, HistoricalOddsQuote[]>();
  const archiveIds = new Set(archiveFixtures.map((fixture) => fixture.id));
  for (const quote of archive.odds) {
    if (!archiveIds.has(quote.fixture_id)) continue;
    const entries = oddsByFixture.get(quote.fixture_id) ?? [];
    entries.push(quote);
    oddsByFixture.set(quote.fixture_id, entries);
  }

  const rows: ConstitutionGuardedReplayRow[] = [];
  const skippedByReason: Record<string, number> = {};
  const causalViolations: string[] = [];
  let observationCount = 0;
  for (const fixture of archiveFixtures) {
    const result = results.get(fixture.id);
    if (!result || !Number.isSafeInteger(result.home_score) || !Number.isSafeInteger(result.away_score) ||
        result.home_score < 0 || result.away_score < 0) {
      skippedByReason.invalid_final_score = (skippedByReason.invalid_final_score ?? 0) + 1;
      continue;
    }
    const features = extractConstitutionFeatures(fixture, oddsByFixture.get(fixture.id) ?? []);
    if (!features) {
      skippedByReason.pre_match_features_or_decision_market_unavailable =
        (skippedByReason.pre_match_features_or_decision_market_unavailable ?? 0) + 1;
      continue;
    }
    const violations = constitutionCausalViolations(fixture, features);
    if (violations.length > 0) {
      causalViolations.push(...violations.map((violation) => `${fixture.id}:${violation}`));
      continue;
    }
    observationCount += features.observationAudit.length;
    rows.push({
      id: fixture.id,
      home: fixture.home_team,
      away: fixture.away_team,
      kickoffAt: fixture.kickoff_at,
      predictionAt: fixture.prediction_at,
      actual: [result.home_score, result.away_score],
      homeXg: features.homeXg,
      awayXg: features.awayXg,
      market: features.market,
      features,
      split: splitFor(fixture.prediction_at),
    });
  }
  if (causalViolations.length > 0) throw new Error(`Causal audit failed: ${causalViolations.slice(0, 5).join("; ")}`);
  rows.sort(byTime);
  if (rows.length !== EXPECTED_FIXTURES) {
    throw new Error(`Expected the same ${EXPECTED_FIXTURES} eligible EPL fixtures as V6; received ${rows.length}.`);
  }
  const train = rows.filter((row) => row.split === "development_train");
  const validation = rows.filter((row) => row.split === "development_validation");
  const holdout = rows.filter((row) => row.split === "untouched_holdout");
  assertForwardSplits(train, validation, holdout);
  const v6Archive = summarizeV6Rows(rows);

  // Only train and validation rows are visible to this selection loop. The
  // holdout array is not passed to fitConstitutionGuardedModel or to a candidate
  // scoring call, so holdout results cannot influence ridge selection.
  const candidates: Array<{
    ridgeLambda: number;
    validation: ConstitutionPairedReport;
    converged: boolean;
  }> = [];
  let selectedLambda: number | null = null;
  let selectedValidationModel: ConstitutionGuardedModel | null = null;
  let selectedValidationMean = Number.NEGATIVE_INFINITY;
  for (const ridgeLambda of RIDGE_CANDIDATES) {
    const model = fitConstitutionGuardedModel(train.map(trainingRow), {
      ridgeLambda,
      nbSize: CONSTITUTION_NB_SIZE,
      maxGoals: CONSTITUTION_MAX_GOALS,
    });
    const scored = scoreConstitutionGuardedRows(validation, (row) => predictWith(model, row));
    const report = compareConstitutionGuardedRows(scored);
    candidates.push({
      ridgeLambda,
      validation: report,
      converged: model.home.converged && model.away.converged,
    });
    if (selectedLambda === null ||
        report.points.meanDifference > selectedValidationMean + 1e-12 ||
        (Math.abs(report.points.meanDifference - selectedValidationMean) <= 1e-12 && ridgeLambda > selectedLambda)) {
      selectedLambda = ridgeLambda;
      selectedValidationModel = model;
      selectedValidationMean = report.points.meanDifference;
    }
  }
  if (selectedLambda === null || !selectedValidationModel) throw new Error("No valid Constitution-Guarded validation model.");
  const selectedModel = fitConstitutionGuardedModel([...train, ...validation].map(trainingRow), {
    ridgeLambda: selectedLambda,
    nbSize: CONSTITUTION_NB_SIZE,
    maxGoals: CONSTITUTION_MAX_GOALS,
  });

  // The first block is an explicitly labelled in-sample development diagnostic.
  // Validation is forward of the initial fit; holdout is forward of the final
  // fit and is never used to fit either model or choose the ridge penalty.
  const trainScored = scoreConstitutionGuardedRows(train, (row) => predictWith(selectedValidationModel, row));
  const validationScored = scoreConstitutionGuardedRows(validation, (row) => predictWith(selectedValidationModel, row));
  const holdoutScored = scoreConstitutionGuardedRows(holdout, (row) => predictWith(selectedModel, row));
  const allScored = [...trainScored, ...validationScored, ...holdoutScored].sort((left, right) =>
    Date.parse(left.row.predictionAt) - Date.parse(right.row.predictionAt) || left.row.id.localeCompare(right.row.id));
  const pairedBacktest = compareConstitutionGuardedRows(allScored);
  const validationReport = compareConstitutionGuardedRows(validationScored);
  const holdoutReport = compareConstitutionGuardedRows(holdoutScored);
  const beatsV6 = holdoutReport.points.meanDifference > 0;
  const significantImprovement = holdoutReport.points.significantImprovement;
  const passed = beatsV6 && significantImprovement;
  const generalizationGap = validationReport.points.meanDifference - holdoutReport.points.meanDifference;
  const status = passed ? "retained_experimental_only" : "discarded";
  const discardReason = passed ? null : beatsV6
    ? "holdout_improvement_not_statistically_significant"
    : "holdout_did_not_beat_v6";

  const report = {
    schemaVersion: 1,
    arm: "Constitution-Guarded ML",
    experimental: true,
    productionDeploymentApproved: false,
    v6Modified: false,
    status,
    discardReason,
    fixtureUniverse: {
      league: LEAGUE,
      archiveFixtures: archiveFixtures.length,
      eligibleFixtures: rows.length,
      v6Fixtures: v6Archive.fixtures,
      skippedByReason,
      fixtureIds: rows.map((row) => row.id),
    },
    splits: {
      developmentTrain: {
        fixtures: train.length,
        predictionAtBefore: DEVELOPMENT_SPLIT,
        fixtureIds: train.map((row) => row.id),
      },
      developmentValidation: {
        fixtures: validation.length,
        predictionAtFrom: DEVELOPMENT_SPLIT,
        predictionAtBefore: HOLDOUT_SPLIT,
        fixtureIds: validation.map((row) => row.id),
      },
      untouchedHoldout: {
        fixtures: holdout.length,
        predictionAtFrom: HOLDOUT_SPLIT,
        fixtureIds: holdout.map((row) => row.id),
      },
    },
    causalAudit: {
      acceptedFixtures: rows.length,
      teamObservationsChecked: observationCount,
      decisionMarketsChecked: rows.length,
      violations: causalViolations,
      holdoutUsedForTraining: false,
      holdoutUsedForModelSelection: false,
      trainingLabelsBeforeValidation: true,
      developmentLabelsBeforeHoldout: true,
      closingOddsUsed: false,
      correctScoreOddsUsed: false,
    },
    model: {
      type: "two regularized NB2 log-link regressions with Dixon-Coles low-score correction",
      featureNames: selectedModel.featureNames,
      ridgeLambda: selectedLambda,
      ridgeCandidates: [...RIDGE_CANDIDATES],
      nbSize: CONSTITUTION_NB_SIZE,
      maxGoals: CONSTITUTION_MAX_GOALS,
      rho: selectedModel.rho,
      finalTrainingFixtures: selectedModel.trainingFixtures,
      finalModelConverged: selectedModel.home.converged && selectedModel.away.converged,
      finalModel: selectedModel,
    },
    modelSelection: {
      selectionData: "development_train fit; development_validation scored",
      criterion: "maximum validation paired points mean (ML-V6), then stronger ridge on an exact tie",
      candidates: candidates.map((candidate) => ({
        ridgeLambda: candidate.ridgeLambda,
        converged: candidate.converged,
        validationPointsMeanDifference: candidate.validation.points.meanDifference,
        validationPointsCi95: candidate.validation.points.ci95,
        validationExactHits: candidate.validation.ml.exactHits,
        validationV6ExactHits: candidate.validation.v6.exactHits,
        validationCorrectOutcomes: candidate.validation.ml.correctOutcomes,
        validationV6CorrectOutcomes: candidate.validation.v6.correctOutcomes,
      })),
      selectedRidgeLambda: selectedLambda,
    },
    validation: validationReport,
    holdout: holdoutReport,
    gate: {
      metric: "paired points, ML minus V6, on untouched_holdout only",
      requirement: "mean difference > 0 and paired 95% CI lower bound > 0",
      beatsV6,
      statisticallySignificantImprovement: significantImprovement,
      passed,
      validationMinusHoldoutMeanDifference: generalizationGap,
      interpretation: passed
        ? "Retain only as an experimental arm; this is not production approval."
        : "Discard this experimental arm and retain V6; no V6 change is made.",
    },
    pairedBacktest: {
      ...pairedBacktest,
      evaluationBasis: `${train.length} development-train rows are in-sample diagnostics; validation and holdout are forward-only`,
      inSampleFixtures: train.length,
      forwardFixtures: validation.length + holdout.length,
      untouchedHoldoutFixtures: holdout.length,
      notAnOutOfSampleEstimate: true,
    },
    v6Archive,
    scored: allScored,
  };

  printComparison("Archive paired replay (mixed development diagnostic)", pairedBacktest);
  printComparison("Development validation", validationReport);
  printComparison("Untouched holdout", holdoutReport);
  console.log(`[constitution-guarded] selected ridge=${selectedLambda}; holdout gate=${passed ? "PASS" : "FAIL"}; status=${status}`);
  if (args.detail) {
    for (const item of allScored) {
      console.log(
        `${item.row.predictionAt} ${item.row.id} split=${item.row.split} actual=${item.row.actual[0]}-${item.row.actual[1]} | ` +
          `V6=${item.v6Prediction.Prediction} (${item.v6Points}) | ML=${item.mlPrediction.Prediction} (${item.mlPoints}) | ` +
          `means=${item.ml.homeMean.toFixed(3)}/${item.ml.awayMean.toFixed(3)}`,
      );
    }
  }
  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.jsonOut}`);
  }
  if (args.requireImprovement && !passed) {
    console.error("[constitution-guarded] acceptance gate failed: experimental arm discarded; V6 remains unchanged");
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("[constitution-guarded] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
