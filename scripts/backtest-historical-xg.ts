import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  loadHistoricalBacktestFile,
  loadHistoricalBacktestFiles,
  type HistoricalLoadResult,
} from "../src/lib/backtest/historicalLoader";
import {
  HISTORICAL_XG_FEATURE_POLICY,
  mergeHistoricalXG,
  type HistoricalXGPartition,
} from "../src/lib/backtest/historicalXGMerge";
import {
  DEFAULT_HISTORICAL_XG_OUTPUT,
  parseHistoricalXGMatchesCsv,
  type HistoricalXGFootballFile,
  type HistoricalXGManifest,
} from "../src/lib/backtest/historicalXGFetcher";
import { runBacktest, type BacktestReport } from "../src/lib/backtest/replay";
import { summarizeFinancialMetrics, type BacktestFinancialMetrics } from "../src/lib/backtest/metrics";

interface CompetitionReport {
  season: string;
  league: string;
  fixtures: number;
  joined_xg_matches: number;
  fixtures_with_prematch_xg: number;
  settled_bets: number;
}

interface SeasonResultReport {
  season: string;
  fixtures: number;
  joined_xg_matches: number;
  fixtures_with_prematch_xg: number;
  qualified_picks: number;
  unsettled_qualified_picks: number;
  financials: BacktestFinancialMetrics;
}

function usage(): string {
  return [
    "Usage: npm run backtest:historical:xg -- [options]",
    "",
    `  --data-dir=${DEFAULT_HISTORICAL_XG_OUTPUT}`,
    "  --merged-out=<data-dir>/merged-historical-xg.json.gz (gzip; use .json for plain JSON)",
    "  --json-out=<data-dir>/backtest-report.json",
    "  --markdown-out=<data-dir>/backtest-report.md",
    "",
    "Loads source CSVs through the Phase 8 historicalLoader, joins verified Understat shot xG,",
    "reconstructs causal rolling team_xG/team_xGA, then runs the production Oracle replay path.",
  ].join("\n");
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const value = args.find((argument) => argument.startsWith(prefix));
  return value?.slice(prefix.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(value: unknown): HistoricalXGManifest {
  if (!isRecord(value) || value.schema_version !== 1 || !Array.isArray(value.football_data_files) ||
    !Array.isArray(value.understat_shot_files) || !Array.isArray(value.seasons) || !Array.isArray(value.leagues) ||
    !isRecord(value.aggregated_xg) || !isRecord(value.source)) {
    throw new Error("Phase 10 historical xG manifest is invalid or unsupported.");
  }
  const artifact = value.aggregated_xg;
  if (typeof artifact.path !== "string" || typeof artifact.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(artifact.sha256) || typeof artifact.rows !== "number") {
    throw new Error("Phase 10 historical xG manifest has an invalid aggregated_xg record.");
  }
  for (const [index, file] of value.football_data_files.entries()) {
    if (!isRecord(file) || typeof file.path !== "string" || typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/i.test(file.sha256) || typeof file.season !== "string" ||
      typeof file.league !== "string" || typeof file.timezone !== "string") {
      throw new Error(`Phase 10 manifest football_data_files[${index}] is invalid.`);
    }
  }
  return value as unknown as HistoricalXGManifest;
}

function containedPath(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) throw new Error(`Phase 10 manifest path must be relative: '${relativePath}'.`);
  const absolute = resolve(root, relativePath);
  const child = relative(root, absolute);
  if (!child || child === ".." || child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(child)) {
    throw new Error(`Phase 10 manifest path escapes its data directory: '${relativePath}'.`);
  }
  return absolute;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function formatPercent(value: number | null): string {
  return value === null ? "N/A" : `${value.toFixed(4)}%`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(value);
}

function markdownReport(report: Record<string, unknown>): string {
  const dataset = report.dataset as {
    seasons: string[];
    leagues: string[];
    fixture_count: number;
    xg_match_rows: number;
    fixtures_with_prematch_xg: number;
    python_scraper_observations_used: number;
    phase8_loader: {
      results_loaded: number;
      decision_odds_loaded: number;
      closing_odds_loaded: number;
    };
    coverage: CompetitionReport[];
  };
  const production = report.production_qualified_oracle as {
    prediction_mode: string;
    fixture_count: number;
    qualified_picks: number;
    unsettled_qualified_picks: number;
    financials: BacktestReport["financials"];
  };
  const seasonResults = report.season_results as SeasonResultReport[];
  const coverageRows = dataset.coverage.map((row) =>
    `| ${row.season} | ${row.league} | ${row.fixtures} | ${row.joined_xg_matches} | ${row.fixtures_with_prematch_xg} | ${row.settled_bets} |`,
  ).join("\n");
  const seasonRows = seasonResults.map((row) =>
    `| ${row.season} | ${row.fixtures} | ${row.joined_xg_matches} | ${row.fixtures_with_prematch_xg} | ${row.qualified_picks} | ${row.financials.settled_bets} | ${formatPercent(row.financials.roi_pct)} | ${formatPercent(row.financials.yield_pct)} | ${formatPercent(row.financials.average_clv_pct)} (${row.financials.clv_samples}) |`,
  ).join("\n");
  const outcome = production.financials.settled_bets > 0
    ? `The production Oracle settled ${production.financials.settled_bets} qualified picks on this reconstructed historical dataset. Metrics below are descriptive backtest results, not a guarantee of future performance.`
    : "The unchanged production Oracle qualified no settled picks on this reconstructed sample. ROI, Yield, and CLV are not inferred from zero settled observations.";
  return [
    "# Phase 10 — Historical Understat xG backtest",
    "",
    `Generated: ${String(report.generated_at)}`,
    "",
    "## Source coverage and merge validation",
    "",
    `Seasons: ${dataset.seasons.join(", ")}`,
    `Divisions: ${dataset.leagues.join(", ")}`,
    `Fixtures loaded through the Phase 8 historicalLoader: ${dataset.fixture_count}`,
    `Understat match-xG rows: ${dataset.xg_match_rows}`,
    `Fixtures with point-in-time rolling xG/xGA features: ${dataset.fixtures_with_prematch_xg}`,
    `Understat observations accepted by the Phase 8 loader: ${dataset.python_scraper_observations_used}`,
    `Phase 8 actual results: ${dataset.phase8_loader.results_loaded}; decision / closing odds quotes: ${dataset.phase8_loader.decision_odds_loaded} / ${dataset.phase8_loader.closing_odds_loaded}`,
    "",
    "| Season | Division | Fixtures | xG rows joined | Prematch feature fixtures | Settled Oracle bets |",
    "|---|:---:|---:|---:|---:|---:|",
    coverageRows,
    "",
    "## Production Oracle results",
    "",
    `- Prediction path: ${String(production.prediction_mode ?? "oracle")}`,
    `- Fixtures replayed: ${production.fixture_count}`,
    `- Betting-qualified picks: ${production.qualified_picks}`,
    `- Unsettled qualified picks: ${production.unsettled_qualified_picks}`,
    `- Settled bets: ${production.financials.settled_bets} (wins ${production.financials.wins}, losses ${production.financials.losses}, pushes ${production.financials.pushes})`,
    `- Flat stake / net profit: ${formatNumber(production.financials.total_stake_units)} / ${formatNumber(production.financials.net_profit_units)} units`,
    `- ROI: ${formatPercent(production.financials.roi_pct)}`,
    `- Yield: ${formatPercent(production.financials.yield_pct)}`,
    `- Mean odds-based CLV: ${formatPercent(production.financials.average_clv_pct)} (${production.financials.clv_samples} comparisons)`,
    "",
    outcome,
    "",
    "## Production Oracle results by enriched season",
    "",
    "| Season | Fixtures | xG matches joined | Prematch feature fixtures | Qualified picks | Settled | ROI | Yield | Mean CLV (samples) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    seasonRows,
    "",
    "Per-season ROI and Yield use settled production-qualified picks only. Mean CLV is calculated from the same settled picks' matched entry/closing quotes; zero settled bets are reported as N/A, not 0%.",
    "",
    "## Point-in-time feature construction and limitations",
    "",
    `- Match xG is the sum of shot-level Understat xG for each team; xGA is the opponent's summed shot xG. Each fixture feature is the mean of up to the previous ${HISTORICAL_XG_FEATURE_POLICY.window_matches} completed matches, requiring at least ${HISTORICAL_XG_FEATURE_POLICY.minimum_prior_matches}; a ${HISTORICAL_XG_FEATURE_POLICY.completion_buffer_hours}-hour buffer excludes matches that may not have finished by the decision cutoff. The current fixture's xG is never used for its own prediction.`,
    "- The available pinned Understat snapshot contains complete match coverage for 2019–20 and 2020–21 in these five top divisions. It does not provide verified xG for the Phase 9 2023–26 files; those seasons are not silently filled or conflated with this report.",
    "- Team names, kickoff dates, and final scores were checked against the football-data.co.uk mirror; the merge aborts on ambiguous joins or score mismatches. Odds and final scores are read from the original football-data CSVs via the Phase 8 loader.",
    `- Results and odds are from ${String((report.source as { football_data_repository_url?: string }).football_data_repository_url)} at commit \`${String((report.source as { football_data_repository_commit?: string }).football_data_repository_commit)}\`; source blobs were fetched from the public GitHub REST API without an API key.`,
    "- Closing prices are source-reported C-suffixed odds, while the CSVs do not provide quote timestamps. The Phase 8 replay infers quote timing for ordering; CLV is therefore price-based with inferred timing.",
    `- xG values are archived from ${String((report.source as { xg_repository_url?: string }).xg_repository_url)} at commit \`${String((report.source as { xg_repository_commit?: string }).xg_repository_commit)}\`. The source repository declares no license; attribution is retained and this archive makes no public-domain or open-license claim.`,
    "- ROI and Yield use one flat unit per settled pick and are net profit divided by settled stake. CLV is `(entry odds / closing odds - 1) × 100`. This is a historical backtest, not a betting recommendation.",
    "",
    "## Artifacts",
    "",
    `- Source manifest: \`${String(report.manifest_path)}\``,
    `- Merged loader-validated dataset: \`${String(report.merged_dataset_path)}\``,
    `- Machine-readable report and settled-pick ledger: \`${String(report.json_report_path)}\``,
    `- This report: \`${String(report.markdown_report_path)}\``,
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }
  const dataDirectory = resolve(optionValue(args, "data-dir") ?? DEFAULT_HISTORICAL_XG_OUTPUT);
  const mergedOutput = optionValue(args, "merged-out") ?? join(dataDirectory, "merged-historical-xg.json.gz");
  const jsonOutput = optionValue(args, "json-out") ?? join(dataDirectory, "backtest-report.json");
  const markdownOutput = optionValue(args, "markdown-out") ?? join(dataDirectory, "backtest-report.md");

  const manifestPath = join(dataDirectory, "manifest.json");
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch {
    throw new Error(`Could not read Phase 10 manifest '${manifestPath}'.`);
  }
  const manifest = parseManifest(rawManifest);
  const xgPath = containedPath(dataDirectory, manifest.aggregated_xg.path);
  const xgBytes = await readFile(xgPath);
  if (sha256(xgBytes).toLowerCase() !== manifest.aggregated_xg.sha256.toLowerCase()) {
    throw new Error("Aggregated Understat xG CSV checksum does not match the Phase 10 manifest.");
  }
  const xgMatches = parseHistoricalXGMatchesCsv(xgBytes.toString("utf8"));
  if (xgMatches.length !== manifest.aggregated_xg.rows) {
    throw new Error(`Aggregated xG row count mismatch: manifest has ${manifest.aggregated_xg.rows}, parsed ${xgMatches.length}.`);
  }

  const partitions: HistoricalXGPartition[] = [];
  for (const file of manifest.football_data_files as HistoricalXGFootballFile[]) {
    const csvPath = containedPath(dataDirectory, file.path);
    const bytes = await readFile(csvPath);
    if (sha256(bytes).toLowerCase() !== file.sha256.toLowerCase()) {
      throw new Error(`Historical football-data CSV checksum mismatch for '${file.path}'.`);
    }
    const loaded = await loadHistoricalBacktestFile(csvPath, {
      source_timezone: file.timezone,
      odds_source_name: "football-data.co.uk (public GitHub mirror; Phase 10)",
    });
    if (loaded.metadata.fixtures_loaded !== file.fixtures_loaded ||
      loaded.metadata.results_loaded !== file.results_loaded ||
      loaded.metadata.fixtures_skipped !== 0) {
      throw new Error(`Phase 8 historicalLoader counts do not match the manifest for '${file.path}'.`);
    }
    partitions.push({
      season: file.season,
      league: file.league,
      timezone: file.timezone,
      dataset: loaded.dataset,
    });
  }

  const merged = mergeHistoricalXG(partitions, xgMatches);
  const tempDirectory = await mkdtemp(join(tmpdir(), "oracle-phase10-xg-replay-"));
  let loaded: HistoricalLoadResult;
  try {
    const basePath = join(tempDirectory, "canonical-base.json");
    const snapshotsPath = join(tempDirectory, "understat-observations.json");
    await writeFile(basePath, JSON.stringify(merged.base_dataset), "utf8");
    await writeFile(snapshotsPath, JSON.stringify({ snapshots: merged.snapshots }), "utf8");
    // The existing Phase 8 loader validates the canonical dataset, provenance, and as-of cutoffs.
    loaded = await loadHistoricalBacktestFiles({
      matches: basePath,
      python_scraper_snapshots: snapshotsPath,
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }

  if (loaded.metadata.python_scraper_observations_used === 0 ||
    loaded.metadata.python_scraper_observations_skipped > 0) {
    throw new Error(
      `Phase 8 loader did not accept all Understat observations ` +
      `(used=${loaded.metadata.python_scraper_observations_used}, skipped=${loaded.metadata.python_scraper_observations_skipped}).`,
    );
  }
  if (loaded.dataset.fixtures.length !== merged.joined_match_count ||
    loaded.dataset.results.length !== merged.joined_match_count) {
    throw new Error("Enriched Phase 8 dataset lost fixtures or results during loading.");
  }

  const replay = await runBacktest(loaded.dataset);
  const competitionReports: CompetitionReport[] = merged.coverage.map((coverage) => {
    const fixtureIds = new Set(partitions
      .filter((partition) => partition.season === coverage.season && partition.league === coverage.league)
      .flatMap((partition) => partition.dataset.fixtures.map((fixture) => fixture.id)));
    return {
      season: coverage.season,
      league: coverage.league,
      fixtures: coverage.fixtures,
      joined_xg_matches: coverage.joined_fixtures,
      fixtures_with_prematch_xg: coverage.xg_feature_fixtures,
      settled_bets: replay.bets.filter((bet) => fixtureIds.has(bet.fixture_id)).length,
    };
  });
  const seasonResults: SeasonResultReport[] = manifest.seasons.map((season) => {
    const seasonPartitions = partitions.filter((partition) => partition.season === season);
    const fixtureIds = new Set(seasonPartitions.flatMap((partition) =>
      partition.dataset.fixtures.map((fixture) => fixture.id),
    ));
    const settledBets = replay.bets.filter((bet) => fixtureIds.has(bet.fixture_id));
    const unsettledPicks = replay.unsettled.filter((pick) => fixtureIds.has(pick.fixture_id));
    const seasonCoverage = merged.coverage.filter((coverage) => coverage.season === season);
    return {
      season,
      fixtures: fixtureIds.size,
      joined_xg_matches: seasonCoverage.reduce((total, coverage) => total + coverage.joined_fixtures, 0),
      fixtures_with_prematch_xg: seasonCoverage.reduce((total, coverage) => total + coverage.xg_feature_fixtures, 0),
      qualified_picks: settledBets.length + unsettledPicks.length,
      unsettled_qualified_picks: unsettledPicks.length,
      financials: summarizeFinancialMetrics(
        settledBets.map((bet) => ({ outcome: bet.outcome, stake_units: bet.stake_units, entry_odds: bet.decision_odds })),
        settledBets.map((bet) => bet.clv_pct),
      ),
    };
  });
  const jsonReportPath = relative(process.cwd(), resolve(jsonOutput)).split("\\").join("/");
  const markdownReportPath = relative(process.cwd(), resolve(markdownOutput)).split("\\").join("/");
  const mergedDatasetPath = relative(process.cwd(), resolve(mergedOutput)).split("\\").join("/");
  const manifestOutputPath = relative(process.cwd(), resolve(manifestPath)).split("\\").join("/");
  const report: Record<string, unknown> = {
    schema_version: 1,
    phase: 10,
    generated_at: new Date().toISOString(),
    source: {
      football_data_repository_url: manifest.source.results_and_odds.mirror_url,
      football_data_repository_commit: manifest.source.results_and_odds.mirror_commit,
      xg_repository_url: manifest.source.xg.repository_url,
      xg_repository_commit: manifest.source.xg.repository_commit,
      xg_license_status: manifest.source.xg.license_status,
    },
    feature_policy: HISTORICAL_XG_FEATURE_POLICY,
    dataset: {
      seasons: manifest.seasons,
      leagues: manifest.leagues,
      fixture_count: loaded.dataset.fixtures.length,
      xg_match_rows: xgMatches.length,
      joined_match_count: merged.joined_match_count,
      fixtures_with_prematch_xg: merged.feature_fixture_count,
      python_scraper_observations_used: loaded.metadata.python_scraper_observations_used,
      phase8_loader: {
        ...loaded.metadata,
        matches_file: "temporary Phase 8 staging JSON; deleted after loader validation",
      },
      coverage: competitionReports,
    },
    production_qualified_oracle: {
      prediction_mode: replay.prediction_mode,
      fixture_count: replay.fixture_count,
      oracle_requests: replay.oracle_requests,
      fixtures_with_qualified_picks: replay.fixtures_with_qualified_picks,
      qualified_picks: replay.qualified_picks,
      unsettled_qualified_picks: replay.unsettled_qualified_picks,
      unsettled_by_reason: replay.unsettled.reduce<Record<string, number>>((counts, pick) => {
        counts[pick.reason] = (counts[pick.reason] ?? 0) + 1;
        return counts;
      }, {}),
      financials: replay.financials,
      bets: replay.bets,
      unsettled: replay.unsettled,
    },
    season_results: seasonResults,
    manifest_path: relative(process.cwd(), resolve(manifestPath)).split("\\").join("/"),
    merged_dataset_path: mergedDatasetPath,
    json_report_path: jsonReportPath,
    markdown_report_path: markdownReportPath,
  };

  await mkdir(dirname(resolve(mergedOutput)), { recursive: true });
  const serializedDataset = resolve(mergedOutput).toLowerCase().endsWith(".gz")
    ? gzipSync(JSON.stringify(loaded.dataset), { level: 9 })
    : `${JSON.stringify(loaded.dataset, null, 2)}\n`;
  await writeFile(mergedOutput, serializedDataset);
  await mkdir(dirname(resolve(jsonOutput)), { recursive: true });
  await writeFile(jsonOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await mkdir(dirname(resolve(markdownOutput)), { recursive: true });
  await writeFile(markdownOutput, markdownReport(report), "utf8");

  console.log(JSON.stringify({
    generated_at: report.generated_at,
    manifest_path: manifestOutputPath,
    merged_dataset_path: mergedDatasetPath,
    json_report_path: jsonReportPath,
    markdown_report_path: markdownReportPath,
    phase8_loader: {
      fixtures_loaded: loaded.metadata.fixtures_loaded,
      results_loaded: loaded.metadata.results_loaded,
      decision_odds_loaded: loaded.metadata.decision_odds_loaded,
      closing_odds_loaded: loaded.metadata.closing_odds_loaded,
      python_scraper_observations_used: loaded.metadata.python_scraper_observations_used,
    },
    features: {
      xg_match_rows: xgMatches.length,
      fixtures_with_prematch_xg: merged.feature_fixture_count,
      policy: HISTORICAL_XG_FEATURE_POLICY,
    },
    production_qualified_oracle: {
      qualified_picks: replay.qualified_picks,
      unsettled_qualified_picks: replay.unsettled_qualified_picks,
      financials: replay.financials,
    },
    season_results: seasonResults,
    coverage: competitionReports,
    seasons: manifest.seasons,
    leagues: manifest.leagues,
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
