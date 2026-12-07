import {
  loadHistoricalBacktestFiles,
  type HistoricalInputFormat,
  type HistoricalLoaderOptions,
  type HistoricalLoaderPaths,
} from "../src/lib/backtest/historicalLoader";
import { runBacktest } from "../src/lib/backtest/replay";

function usage(): string {
  return [
    "Usage: npm run backtest:historical -- <matches.csv|matches.json> [options]",
    "",
    "Local-only options:",
    "  --format=auto|football-data-csv|statsbomb-matches-json|canonical-json",
    "  --odds=<normalized-quotes.json> --results=<normalized-results.json>",
    "  --statsbomb-events=<events-directory-or-json> --academy-history=<phase4-history.json>",
    "  --python-snapshots=<phase6-archive.json>",
    "  --league=<slug> --league-name=<name> --timezone=<IANA zone>",
    "  --lead-minutes=<1..720> --single-snapshot-phase=decision|closing",
    "  --kickoff-time=HH:mm",
    "",
    "No API/network requests are made. StatsBomb match files need a separate local odds file for ROI/CLV.",
  ].join("\n");
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const value = args.find((argument) => argument.startsWith(prefix));
  return value?.slice(prefix.length);
}

function formatOption(value: string | undefined): HistoricalLoaderOptions["format"] {
  if (!value || value === "auto") return "auto";
  if (["football-data-csv", "statsbomb-matches-json", "canonical-json"].includes(value)) {
    return value as HistoricalInputFormat;
  }
  throw new Error(`Unsupported --format '${value}'.`);
}

function parseOptions(args: readonly string[]): {
  paths: HistoricalLoaderPaths;
  options: HistoricalLoaderOptions;
} {
  const matches = args.find((argument) => !argument.startsWith("--"));
  if (!matches) throw new Error(usage());
  const paths: HistoricalLoaderPaths = { matches };
  const odds = optionValue(args, "odds");
  const results = optionValue(args, "results");
  const statsbombEvents = optionValue(args, "statsbomb-events");
  const academy = optionValue(args, "academy-history");
  const python = optionValue(args, "python-snapshots");
  if (odds) paths.odds = odds;
  if (results) paths.results = results;
  if (statsbombEvents) paths.statsbomb_events = statsbombEvents;
  if (academy) paths.academy_history = academy;
  if (python) paths.python_scraper_snapshots = python;

  const options: HistoricalLoaderOptions = {
    format: formatOption(optionValue(args, "format")),
  };
  const league = optionValue(args, "league");
  const leagueName = optionValue(args, "league-name");
  const timezone = optionValue(args, "timezone");
  const lead = optionValue(args, "lead-minutes");
  const singlePhase = optionValue(args, "single-snapshot-phase");
  const defaultKickoff = optionValue(args, "kickoff-time");
  if (league) options.league_slug = league;
  if (leagueName) options.league_name = leagueName;
  if (timezone) options.source_timezone = timezone;
  if (lead !== undefined) {
    const minutes = Number(lead);
    if (!Number.isFinite(minutes)) throw new Error("--lead-minutes must be numeric.");
    options.prediction_lead_minutes = minutes;
  }
  if (singlePhase !== undefined) {
    if (singlePhase !== "decision" && singlePhase !== "closing") {
      throw new Error("--single-snapshot-phase must be decision or closing.");
    }
    options.single_snapshot_phase = singlePhase;
  }
  if (defaultKickoff) options.default_kickoff_time = defaultKickoff;
  return { paths, options };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }
  const { paths, options } = parseOptions(args);
  const loaded = await loadHistoricalBacktestFiles(paths, options);
  const report = await runBacktest(loaded.dataset);
  console.log("LOCAL HISTORICAL REPLAY — no live API calls; input provenance is not authenticated by format detection");
  console.log(JSON.stringify({
    ingestion: loaded.metadata,
    backtest: {
      fixture_count: report.fixture_count,
      oracle_requests: report.oracle_requests,
      fixtures_with_qualified_picks: report.fixtures_with_qualified_picks,
      qualified_picks: report.qualified_picks,
      unsettled_qualified_picks: report.unsettled_qualified_picks,
      prediction_mode: report.prediction_mode,
      financials: report.financials,
    },
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
