import {
  DEFAULT_HISTORICAL_LEAGUES,
  DEFAULT_HISTORICAL_SEASONS,
  fetchHistoricalFootballData,
} from "../src/lib/backtest/historicalFetcher";

function usage(): string {
  return [
    "Usage: npm run fetch:historical -- [options]",
    "",
    "Options:",
    `  --seasons=${DEFAULT_HISTORICAL_SEASONS.join(",")}       football-data season codes (comma-separated)`,
    `  --leagues=${DEFAULT_HISTORICAL_LEAGUES.join(",")}  football-data division codes (comma-separated)`,
    "  --output-dir=data/historical  root directory for CSVs and manifest",
    "  --timezone=<IANA zone>        optional override applied to all requested leagues",
    "",
    "Downloads original football-data.co.uk CSV bytes from a pinned public GitHub mirror.",
    "Uses the unauthenticated GitHub REST API; no API key or live-prediction service is used.",
    "Every CSV is parsed immediately by the Phase 8 historical loader before it is counted.",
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

  const seasons = stringList(optionValue(args, "seasons"), DEFAULT_HISTORICAL_SEASONS, "seasons");
  const leagues = stringList(optionValue(args, "leagues"), DEFAULT_HISTORICAL_LEAGUES, "leagues");
  const outputDirectory = optionValue(args, "output-dir") ?? "data/historical";
  const timezone = optionValue(args, "timezone");
  const timezoneOverrides = timezone
    ? Object.fromEntries(leagues.map((league) => [league, timezone]))
    : undefined;

  const result = await fetchHistoricalFootballData({
    seasons,
    leagues,
    output_dir: outputDirectory,
    ...(timezoneOverrides ? { timezone_overrides: timezoneOverrides } : {}),
  });
  console.log(JSON.stringify({
    fetched_at: result.manifest.fetched_at,
    source: result.manifest.source,
    fixture_count: result.dataset.fixtures.length,
    decision_odds_count: result.dataset.odds.filter((quote) => quote.phase === "decision").length,
    closing_odds_count: result.dataset.odds.filter((quote) => quote.phase === "closing").length,
    result_count: result.dataset.results.length,
    files: result.manifest.files.map((file) => ({
      path: file.path,
      season: file.season,
      league: file.league,
      fixtures_loaded: file.fixtures_loaded,
      fixtures_skipped: file.fixtures_skipped,
      decision_odds_loaded: file.decision_odds_loaded,
      closing_odds_loaded: file.closing_odds_loaded,
      results_loaded: file.results_loaded,
      sha256: file.sha256,
    })),
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
