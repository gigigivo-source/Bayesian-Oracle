import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  runBacktest,
  type BacktestPrediction,
  type BacktestPredictionAdapter,
  type BacktestReport,
} from "../src/lib/backtest/replay";
import { loadHistoricalArchive } from "../src/lib/backtest/historicalArchive";
import type { HistoricalBacktestDataset } from "../src/lib/backtest/ingestion";

interface MarketFavoriteCounters {
  fixtures_with_complete_bet365_prices: number;
  fixtures_without_complete_bet365_prices: number;
  selected_outcomes: Record<string, number>;
}

function usage(): string {
  return [
    "Usage: npm run backtest:historical:archive -- [options]",
    "",
    "Options:",
    "  --data-dir=data/historical            archive root containing manifest.json",
    "  --json-out=data/historical/backtest-report.json",
    "  --markdown-out=data/historical/backtest-report.md",
    "  --verbose                             keep per-prediction engine logs",
    "",
    "Loads and checksum-verifies downloaded CSVs through the Phase 8 loader, then",
    "runs the unchanged production Oracle gate and a separate Bet365-favorite",
    "historical benchmark through the Phase 8 replay/settlement engine.",
  ].join("\n");
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const value = args.find((argument) => argument.startsWith(prefix));
  return value?.slice(prefix.length);
}

function createMarketFavoriteAdapter(counters: MarketFavoriteCounters): BacktestPredictionAdapter {
  return ({ fixture, decision_market_prices }): BacktestPrediction | null => {
    const pricesByOutcome = new Map<string, number>();
    for (const quote of decision_market_prices) {
      if (quote.bookmaker?.toLowerCase() !== "bet365" ||
        quote.market_label.trim().toLowerCase() !== "h2h" || quote.line !== null ||
        !["Home", "Draw", "Away"].includes(quote.selection) ||
        !Number.isFinite(quote.decimal_odds) || quote.decimal_odds <= 1) {
        continue;
      }
      pricesByOutcome.set(quote.selection, quote.decimal_odds);
    }
    const requiredOutcomes = ["Home", "Draw", "Away"] as const;
    if (requiredOutcomes.some((outcome) => !pricesByOutcome.has(outcome))) {
      counters.fixtures_without_complete_bet365_prices += 1;
      return null;
    }
    counters.fixtures_with_complete_bet365_prices += 1;

    const favorite = requiredOutcomes
      .map((selection) => ({ selection, odds: pricesByOutcome.get(selection) as number }))
      .sort((left, right) => left.odds - right.odds)[0];
    if (!favorite) return null;
    counters.selected_outcomes[favorite.selection] =
      (counters.selected_outcomes[favorite.selection] ?? 0) + 1;

    const selection = favorite.selection === "Home"
      ? "Home Win"
      : favorite.selection === "Away"
        ? "Away Win"
        : "Draw";
    const reason = `Bet365 non-C 1X2 favorite at the inferred decision cutoff (decimal odds ${favorite.odds}). This is a market benchmark, not an Oracle prediction.`;
    return {
      qualification: { status: "betting-qualified", reason },
      top1: [{
        id: `bet365-favorite:${fixture.id}`,
        name: "Match Result (1X2)",
        family: "match_result",
        selection,
        rejected: false,
        qualification: { status: "betting-qualified", reason },
      }],
    };
  };
}

async function replayQuietly<T>(verbose: boolean, task: () => Promise<T>): Promise<T> {
  if (verbose) return task();
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = () => undefined;
  console.warn = () => undefined;
  console.error = () => undefined;
  try {
    return await task();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

function countUnsettled(report: BacktestReport): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const pick of report.unsettled) counts[pick.reason] = (counts[pick.reason] ?? 0) + 1;
  return counts;
}

function percent(value: number | null): string {
  return value === null ? "N/A" : `${value.toFixed(4)}%`;
}

function number(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(value);
}

function relativeOutputPath(path: string): string {
  const absolute = resolve(path);
  if (isAbsolute(path) && path.startsWith(`${process.cwd()}/`)) {
    return relative(process.cwd(), absolute).split("\\").join("/");
  }
  return path;
}

function markdownReport(report: Record<string, unknown>): string {
  const data = report.data as {
    archive_root: string;
    seasons: string[];
    leagues: string[];
    source: { homepage: string; mirror_url: string; mirror_commit: string };
    ingestion: {
      rows_seen: number;
      fixtures_loaded: number;
      fixtures_skipped: number;
      decision_odds_loaded: number;
      closing_odds_loaded: number;
      results_loaded: number;
      skipped_rows_by_reason: Record<string, number>;
    };
    files: Array<{
      path: string;
      season: string;
      league: string;
      fixtures_loaded: number;
      fixtures_skipped: number;
      decision_odds_loaded: number;
      closing_odds_loaded: number;
    }>;
  };
  const production = report.production_qualified_oracle as {
    fixture_count: number;
    qualified_picks: number;
    unsettled_qualified_picks: number;
    financials: BacktestReport["financials"];
  };
  const benchmark = report.bet365_market_favorite_benchmark as {
    fixture_count: number;
    qualified_picks: number;
    unsettled_qualified_picks: number;
    counters: MarketFavoriteCounters;
    financials: BacktestReport["financials"];
    unsettled_by_reason: Record<string, number>;
  };
  const files = data.files.map((file) =>
    `| \`${data.archive_root}/${file.path}\` | ${file.season} | ${file.league} | ${file.fixtures_loaded} | ${file.fixtures_skipped} | ${file.decision_odds_loaded} | ${file.closing_odds_loaded} |`,
  ).join("\n");
  const skipped = Object.entries(data.ingestion.skipped_rows_by_reason)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ") || "none";
  const unsettled = Object.entries(benchmark.unsettled_by_reason)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ") || "none";

  return [
    "# Phase 9 — Real historical CSV replay",
    "",
    `Generated: ${String(report.generated_at)}`,
    `Archive: \`${data.archive_root}\``,
    `Seasons: ${data.seasons.join(", ")}<br>`,
    `Divisions: ${data.leagues.join(", ")}`,
    "",
    "## Source and coverage",
    "",
    `Original data source: [football-data.co.uk](${data.source.homepage}); public, no-auth mirror: [${data.source.mirror_url}](${data.source.mirror_url}) at commit \`${data.source.mirror_commit}\`. Each downloaded file is checksum-verified against \`manifest.json\`. The original CSV bytes are retained under \`${data.archive_root}/football-data/\`.`,
    "",
    `Loaded ${data.ingestion.fixtures_loaded} of ${data.ingestion.rows_seen} CSV rows; ${data.ingestion.fixtures_skipped} rows were omitted by the Phase 8 loader. Skipped-row counts: ${skipped}.`,
    `Canonical actual results: ${data.ingestion.results_loaded}; decision odds quotes: ${data.ingestion.decision_odds_loaded}; closing odds quotes: ${data.ingestion.closing_odds_loaded}.`,
    "",
    "| CSV path | Season | Division | Fixtures loaded | Rows skipped | Entry odds quotes | Closing odds quotes |",
    "|---|---:|:---:|---:|---:|---:|---:|",
    files,
    "",
    "## Production-qualified Oracle replay",
    "",
    `- Fixtures replayed: ${production.fixture_count}`,
    `- Betting-qualified Oracle picks: ${production.qualified_picks}`,
    `- Unsettled qualified picks: ${production.unsettled_qualified_picks}`,
    `- Settled bets: ${production.financials.settled_bets}`,
    `- ROI / Yield: ${percent(production.financials.roi_pct)} / ${percent(production.financials.yield_pct)}`,
    `- Mean CLV: ${percent(production.financials.average_clv_pct)} (${production.financials.clv_samples} comparisons)`,
    "",
    production.financials.settled_bets === 0
      ? "The unchanged production Oracle qualification gate returned no settled bets on this source. No qualified-strategy ROI or CLV is inferred from zero observations."
      : "These financials are from picks that passed the unchanged production betting-qualification gate.",
    "",
    "## Bet365 market-favorite benchmark (actual prices and outcomes; not Oracle performance)",
    "",
    `- Fixtures replayed: ${benchmark.fixture_count}`,
    `- Fixtures with all three Bet365 non-C 1X2 prices: ${benchmark.counters.fixtures_with_complete_bet365_prices}`,
    `- Fixtures without a complete Bet365 1X2 triple: ${benchmark.counters.fixtures_without_complete_bet365_prices}`,
    `- Favorite selections: ${Object.entries(benchmark.counters.selected_outcomes).map(([selection, count]) => `${selection} ${count}`).join(", ") || "none"}`,
    `- Bets passed to settlement: ${benchmark.qualified_picks}`,
    `- Settled bets: ${benchmark.financials.settled_bets} (wins ${benchmark.financials.wins}, losses ${benchmark.financials.losses}, pushes ${benchmark.financials.pushes})`,
    `- Flat stake / net profit: ${number(benchmark.financials.total_stake_units)} units / ${number(benchmark.financials.net_profit_units)} units`,
    `- ROI / Yield: ${percent(benchmark.financials.roi_pct)} / ${percent(benchmark.financials.yield_pct)}`,
    `- Mean odds-based CLV: ${percent(benchmark.financials.average_clv_pct)} (${benchmark.financials.clv_samples} matched quote comparisons)`,
    `- Unsettled bets: ${unsettled}`,
    "",
    "This benchmark selects the lowest-priced outcome among Bet365's actual non-C home/draw/away odds for each fixture, then settles against the CSV's actual final score. The Phase 8 replay uses Bet365 entry and same-book C-suffixed closing quotes only. It is a descriptive bookmaker-favorite baseline, not the Bayesian Oracle's prediction or an approved betting strategy.",
    "",
    "## Pricing and timing assumptions",
    "",
    "- Results are the source CSV's final home/away scores (FTHG/FTAG); settlement uses the existing Phase 8 market evaluator.",
    "- ROI and Yield use one flat unit per settled pick and are both net profit divided by total stake, matching the Phase 8 metrics contract. CLV is `(entry odds / closing odds - 1) × 100`.",
    "- The source files do not include quote timestamps. The loader's 30-minute decision cutoff and pre-kickoff close timestamps are inferred for replay ordering; closing prices themselves are the source-reported closing columns. Kickoff clocks are parsed in each league's manifest timezone. Rows with invalid/missing kickoff times are skipped, not assigned invented times.",
    "- The files contain historical match statistics and odds, but no verified xG observations. The production Oracle gate is therefore allowed to remain no-data/rank-only when its required advanced-stat provenance is absent.",
    "",
    "## Artifacts",
    "",
    `- Manifest: \`${data.archive_root}/manifest.json\``,
    `- Machine-readable report and settled-pick ledger: \`${String(report.json_report_path)}\``,
    `- This report: \`${String(report.markdown_report_path)}\``,
    "",
  ].join("\n");
}

function createCounters(): MarketFavoriteCounters {
  return {
    fixtures_with_complete_bet365_prices: 0,
    fixtures_without_complete_bet365_prices: 0,
    selected_outcomes: {},
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }
  const dataDirectory = optionValue(args, "data-dir") ?? "data/historical";
  const jsonOutput = optionValue(args, "json-out") ?? join(dataDirectory, "backtest-report.json");
  const markdownOutput = optionValue(args, "markdown-out") ?? join(dataDirectory, "backtest-report.md");
  const verbose = args.includes("--verbose");
  const loaded = await loadHistoricalArchive(dataDirectory);

  const production = await replayQuietly(verbose, () => runBacktest(loaded.dataset));
  const bet365OddsDataset: HistoricalBacktestDataset = {
    ...loaded.dataset,
    odds: loaded.dataset.odds.filter((quote) =>
      quote.market_label === "h2h" && quote.bookmaker === "Bet365",
    ),
  };
  const counters = createCounters();
  const benchmark = await replayQuietly(verbose, () => runBacktest(bet365OddsDataset, {
    prediction_adapter: createMarketFavoriteAdapter(counters),
  }));
  const relativeDataDirectory = relativeOutputPath(dataDirectory);
  const jsonReportPath = relativeOutputPath(jsonOutput);
  const markdownReportPath = relativeOutputPath(markdownOutput);
  const report: Record<string, unknown> = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    data: {
      archive_root: relativeDataDirectory,
      source: loaded.manifest.source,
      seasons: loaded.manifest.seasons,
      leagues: loaded.manifest.leagues,
      files: loaded.manifest.files,
      ingestion: loaded.metadata,
    },
    production_qualified_oracle: {
      prediction_mode: production.prediction_mode,
      fixture_count: production.fixture_count,
      oracle_requests: production.oracle_requests,
      fixtures_with_qualified_picks: production.fixtures_with_qualified_picks,
      qualified_picks: production.qualified_picks,
      unsettled_qualified_picks: production.unsettled_qualified_picks,
      unsettled_by_reason: countUnsettled(production),
      financials: production.financials,
    },
    bet365_market_favorite_benchmark: {
      prediction_mode: benchmark.prediction_mode,
      strategy: "For each fixture, select the minimum-odds outcome among actual Bet365 non-C 1X2 prices.",
      entry_price_source: "Bet365 non-C 1X2 columns only",
      closing_price_source: "matching Bet365 C-suffixed 1X2 columns only",
      uses_final_results: false,
      fixture_count: benchmark.fixture_count,
      qualified_picks: benchmark.qualified_picks,
      unsettled_qualified_picks: benchmark.unsettled_qualified_picks,
      unsettled_by_reason: countUnsettled(benchmark),
      counters,
      financials: benchmark.financials,
      bets: benchmark.bets,
      unsettled: benchmark.unsettled,
    },
    json_report_path: jsonReportPath,
    markdown_report_path: markdownReportPath,
  };

  await mkdir(dirname(resolve(jsonOutput)), { recursive: true });
  await writeFile(jsonOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await mkdir(dirname(resolve(markdownOutput)), { recursive: true });
  await writeFile(markdownOutput, markdownReport(report), "utf8");
  console.log(JSON.stringify({
    generated_at: report.generated_at,
    json_report_path: jsonReportPath,
    markdown_report_path: markdownReportPath,
    ingestion: {
      fixtures_loaded: loaded.metadata.fixtures_loaded,
      fixtures_skipped: loaded.metadata.fixtures_skipped,
      decision_odds_loaded: loaded.metadata.decision_odds_loaded,
      closing_odds_loaded: loaded.metadata.closing_odds_loaded,
      results_loaded: loaded.metadata.results_loaded,
    },
    production_qualified_oracle: {
      qualified_picks: production.qualified_picks,
      financials: production.financials,
    },
    bet365_market_favorite_benchmark: {
      qualified_picks: benchmark.qualified_picks,
      settled_bets: benchmark.financials.settled_bets,
      counters,
      financials: benchmark.financials,
    },
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
