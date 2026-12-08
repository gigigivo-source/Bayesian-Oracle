import {
  DEFAULT_HISTORICAL_XG_OUTPUT,
  HISTORICAL_XG_LEAGUES,
  HISTORICAL_XG_SEASONS,
  fetchHistoricalXGArchive,
} from "../src/lib/backtest/historicalXGFetcher";

function usage(): string {
  return [
    "Usage: npm run fetch:historical:xg -- [options]",
    "",
    "Options:",
    `  --seasons=${HISTORICAL_XG_SEASONS.join(",")}       football-data season codes with matching Understat history`,
    `  --leagues=${HISTORICAL_XG_LEAGUES.join(",")}  supported football-data division codes`,
    `  --output-dir=${DEFAULT_HISTORICAL_XG_OUTPUT}  output directory for source CSVs, xG rollup, and manifest`,
    "",
    "Downloads pinned public GitHub blobs for historical football-data results/odds and Understat shots.",
    "Uses only the unauthenticated GitHub REST API; no API key or live-prediction service is used.",
    "Understat shot xG is summed per match; no raw shot files are copied into the project archive.",
  ].join("\n");
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const value = args.find((argument) => argument.startsWith(prefix));
  return value?.slice(prefix.length);
}

function stringList(value: string | undefined, fallback: readonly string[], label: string): string[] {
  if (value === undefined) return [...fallback];
  const parsed = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (parsed.length === 0) throw new Error(`--${label} must contain at least one comma-separated value.`);
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }
  const seasons = stringList(optionValue(args, "seasons"), HISTORICAL_XG_SEASONS, "seasons");
  const leagues = stringList(optionValue(args, "leagues"), HISTORICAL_XG_LEAGUES, "leagues");
  const outputDirectory = optionValue(args, "output-dir") ?? DEFAULT_HISTORICAL_XG_OUTPUT;
  const result = await fetchHistoricalXGArchive({ seasons, leagues, output_dir: outputDirectory });
  console.log(JSON.stringify({
    fetched_at: result.manifest.fetched_at,
    output_dir: outputDirectory,
    football_data_source: result.manifest.source.results_and_odds,
    xg_source: {
      repository_url: result.manifest.source.xg.repository_url,
      repository_commit: result.manifest.source.xg.repository_commit,
      license_status: result.manifest.source.xg.license_status,
    },
    fixture_rows: result.manifest.football_data_files.reduce((total, file) => total + file.fixtures_loaded, 0),
    results_loaded: result.manifest.football_data_files.reduce((total, file) => total + file.results_loaded, 0),
    decision_odds_loaded: result.manifest.football_data_files.reduce((total, file) => total + file.decision_odds_loaded, 0),
    closing_odds_loaded: result.manifest.football_data_files.reduce((total, file) => total + file.closing_odds_loaded, 0),
    understat_shot_rows: result.manifest.understat_shot_files.reduce((total, file) => total + file.shot_rows, 0),
    understat_match_xg_rows: result.manifest.aggregated_xg.rows,
    football_data_files: result.manifest.football_data_files.map((file) => ({
      season: file.season,
      league: file.league,
      fixtures_loaded: file.fixtures_loaded,
      fixtures_skipped: file.fixtures_skipped,
      closing_odds_loaded: file.closing_odds_loaded,
      sha256: file.sha256,
    })),
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
