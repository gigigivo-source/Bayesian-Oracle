// Read-only upcoming-fixture diagnostics using the production MarketEngine path.
// This is deliberately not a betting-picks export: no database route, settlement,
// or bookmaker-value calculation is invoked. All historical rows must precede
// both the as-of cutoff and target kickoff; rows on the cutoff UTC calendar date
// are excluded because the CSV does not supply trustworthy timezone metadata.
// Historical rows must also exactly match the schedule after team normalization.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchOpenfootballFixturesInRange,
  type MatchSummary,
} from "@/lib/espn";
import type { CanonicalMatchStats } from "@/lib/data/types";
import { OPENFOOTBALL_CODES, seasonCodes } from "@/lib/data/historical";
import { runEngineFromRealWithProfiles } from "@/lib/engine/engine";
import {
  DEFAULT_CSV_URL,
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalInputs,
  causalReasons,
  diagnose,
  fetchHistory,
  historySourceName,
  identityKey,
  normalizeTeam,
  parseHistory,
  summaryFor,
  type HistoryRow,
  type RollingResult,
} from "@/lib/backtest/causalCsvAdapter";

interface Options {
  league: string;
  from: Date;
  to: Date;
  asOf: Date;
  csvUrl: string;
  jsonOut?: string;
  markdownOut?: string;
}

interface FixtureDiagnosis {
  fixtureId: string;
  kickoff: string;
  home: string;
  away: string;
  state: "eligible" | "skipped";
  reasons: string[];
  historyWindows?: { home: HistoryRow[]; away: HistoryRow[] };
  evidence?: CanonicalMatchStats;
  summary?: MatchSummary;
  prediction?: Awaited<ReturnType<typeof runEngineFromRealWithProfiles>>;
  actionability?: {
    status: "rank-only-model-predictions" | "withheld";
    valueBets: [];
    settled: false;
    bookmakerOdds: null;
    reason: string;
  };
}

interface Report {
  schemaVersion: 1;
  runAt: string;
  asOf: string;
  mode: "rank-only-model-diagnostics-not-actionable-picks";
  engine: "runEngineFromRealWithProfiles -> MarketEngine";
  integerLinePricing: string;
  causalPolicy: string;
  identityPolicy: string;
  sources: {
    fixtures: { provider: string; url: string; season: string; retrievedAt: string; scheduleRows: number };
    history: {
      provider: string; url: string; retrievedAt: string; sha256: string; hashBasis: "raw-response-bytes";
      rows: number; identityMatchedRows: number; excludedIdentityRows: number;
      excluded: Array<{ sourceRow: number; dateKey: string | null; home: string; away: string }>;
    };
  };
  window: { from: string; to: string };
  lookbackMatches: number;
  minimumCausalMatches: number;
  databaseWrites: false;
  valueBets: [];
  settlementPerformed: false;
  diagnostics: FixtureDiagnosis[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    league: "eng.1",
    from: new Date(NaN),
    to: new Date(NaN),
    asOf: new Date(NaN),
    csvUrl: DEFAULT_CSV_URL,
  };
  const suppliedDates = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[++i];
    if (!value) throw new Error(`Missing value for ${arg}`);
    if (arg === "--from" || arg === "--to" || arg === "--as-of") suppliedDates.add(arg);
    if (arg === "--league") options.league = value;
    else if (arg === "--from") options.from = new Date(value);
    else if (arg === "--to") options.to = new Date(value);
    else if (arg === "--as-of") options.asOf = new Date(value);
    else if (arg === "--csv-url") options.csvUrl = value;
    else if (arg === "--json-out") options.jsonOut = outputPath(value);
    else if (arg === "--markdown-out") options.markdownOut = outputPath(value);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.league !== "eng.1") {
    throw new Error("This validated adapter currently supports only --league eng.1 with the matching E0 CSV");
  }
  for (const flag of ["--from", "--to", "--as-of"] as const) {
    if (!suppliedDates.has(flag)) throw new Error(`${flag} is required; no dates are defaulted for a causal upcoming-fixture run`);
  }
  for (const [name, date] of [["--from", options.from], ["--to", options.to], ["--as-of", options.asOf]] as const) {
    if (!Number.isFinite(date.getTime())) throw new Error(`${name} must be a valid ISO date`);
  }
  if (options.to < options.from) throw new Error("--to must not precede --from");
  const csv = new URL(options.csvUrl);
  if (csv.hostname !== "api.github.com" || !csv.pathname.startsWith("/repos/")) {
    throw new Error("--csv-url must be a GitHub API contents URL for provenance validation");
  }
  if (!options.jsonOut && !options.markdownOut) {
    throw new Error("Specify --json-out and/or --markdown-out; stdout-only output is disabled");
  }
  if (options.jsonOut && options.jsonOut === options.markdownOut) {
    throw new Error("JSON and Markdown outputs must be different files");
  }
  return options;
}

function outputPath(value: string): string {
  if (!value.startsWith("/tmp/") || value.split("/").includes("..")) {
    throw new Error(`Outputs must be fresh explicit /tmp paths, received: ${value}`);
  }
  const path = resolve(value);
  if (!path.startsWith("/tmp/") || path === "/tmp") {
    throw new Error(`Outputs must be fresh explicit /tmp paths, received: ${value}`);
  }
  return path;
}

function markdown(report: Report): string {
  const rows = report.diagnostics;
  return [
    "# Upcoming-fixture diagnostics (read-only)",
    "",
    `Run: ${report.runAt} | As-of: ${report.asOf}`,
    `Window: ${report.window.from} through ${report.window.to}`,
    "",
    "> **Rank-only model diagnostics, not actionable betting recommendations.**",
    "> No bookmaker quotes were validated; value bets = none and settlement was not performed.",
    "> Historical averages are causal CSV inputs, not target-match observations or Academy/local averages.",
    "> History rows are projected to identity, result, xG, and shot fields only; bookmaker columns are not retained.",
    `> Fixture identity: ${report.sources.history.identityMatchedRows}/${report.sources.history.rows} CSV rows exactly match the OpenFootball schedule after team-name normalization; ${report.sources.history.excludedIdentityRows} unmatched rows were excluded.`,
    "",
    "| Fixture (UTC) | Evidence | Ranked model markets | First model market | Status |",
    "|---|---|---:|---|---|",
    ...rows.map((row) => {
      const evidence = row.prediction?.deepStats?.provenance?.advancedEvidence?.qualified === true
        ? "source-qualified rolling averages"
        : "not qualified";
      const top = row.prediction?.top10?.[0];
      const first = top ? `${top.selection} (${(top.hitRate * 100).toFixed(1)}% model)` : "none";
      return `| ${row.home} vs ${row.away} — ${row.kickoff} | ${evidence} | ${row.prediction?.top10?.length ?? 0} | ${first} | ${row.actionability?.status ?? row.state} |`;
    }),
    "",
    "The JSON contains the exact causal rows, per-field source/basis/sample counts, raw engine markets, and provenance.",
    "",
  ].join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  if (options.asOf.getTime() > startedAt.getTime()) {
    throw new Error("--as-of must not be later than the actual evaluation time");
  }
  const fetchedAt = startedAt.toISOString();
  const season = seasonCodes(startedAt, 1)[0];
  const code = OPENFOOTBALL_CODES[options.league];
  if (!code) throw new Error(`No OpenFootball mapping for ${options.league}`);
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json").replace(/^\/+|\/+$/g, "");
  const fixtureUrl = `https://api.github.com/repos/${repo}/contents/${season}/${code}.json`;
  const seasonStart = Number(season.slice(0, 4));
  if (!Number.isInteger(seasonStart)) throw new Error(`Invalid season code: ${season}`);
  const [seasonFixtures, historyFile] = await Promise.all([
    // Fetch the whole season once so the same schedule can validate the identity
    // of every historical CSV row, not just the requested upcoming window.
    fetchOpenfootballFixturesInRange(
      options.league,
      new Date(Date.UTC(seasonStart, 6, 1)),
      new Date(Date.UTC(seasonStart + 1, 5, 30)),
    ),
    fetchHistory(options.csvUrl),
  ]);
  const evaluationAt = new Date();
  if (options.asOf.getTime() > evaluationAt.getTime()) {
    throw new Error("--as-of must not be later than the actual evaluation time");
  }
  if (seasonFixtures.length === 0) throw new Error("No schedule rows returned; refusing to emit an empty success report");
  const fixtures = seasonFixtures.filter((fixture) => {
    const kickoff = Date.parse(fixture.date);
    return kickoff >= options.from.getTime() && kickoff <= options.to.getTime();
  });
  if (fixtures.length === 0) throw new Error("No fixtures returned in the requested window; refusing to emit an empty success report");
  const scheduleIdentities = new Set(seasonFixtures.map((fixture) =>
    identityKey(fixture.date.slice(0, 10), fixture.home.name, fixture.away.name),
  ));
  const rawHistory = parseHistory(historyFile.text);
  const history = rawHistory.filter((row) =>
    row.dateKey !== null && scheduleIdentities.has(identityKey(row.dateKey, row.home, row.away)),
  );
  const excludedIdentityRows = rawHistory.filter((row) =>
    row.dateKey === null || !scheduleIdentities.has(identityKey(row.dateKey, row.home, row.away)),
  );
  if (history.length === 0) throw new Error("No CSV rows have an exact schedule identity match; refusing to use unvalidated history");
  const source = historySourceName(options.csvUrl);
  const diagnostics: FixtureDiagnosis[] = [];
  for (const fixture of fixtures) {
    const gate = diagnose(fixture, options.asOf, evaluationAt);
    if (gate.state === "skipped") {
      diagnostics.push({ fixtureId: fixture.id, kickoff: fixture.date, home: fixture.home.name, away: fixture.away.name, ...gate });
      continue;
    }
    const causal = causalInputs(fixture, history, fetchedAt, source, options.asOf);
    if (!causal) {
      diagnostics.push({ fixtureId: fixture.id, kickoff: fixture.date, home: fixture.home.name, away: fixture.away.name, state: "skipped", reasons: ["causal inputs unavailable"] });
      continue;
    }
    const reasons = [...causalReasons(causal.home, "home"), ...causalReasons(causal.away, "away")];
    if (reasons.length > 0) {
      diagnostics.push({
        fixtureId: fixture.id,
        kickoff: fixture.date,
        home: fixture.home.name,
        away: fixture.away.name,
        state: "skipped",
        reasons,
        historyWindows: { home: causal.home.rows, away: causal.away.rows },
        evidence: causal.stats,
      });
      continue;
    }
    const summary = summaryFor(fixture, causal.home.rows, causal.away.rows, source);
    const prediction = await runEngineFromRealWithProfiles(
      fixture,
      summary,
      null,
      "B",
      undefined,
      causal.inputs,
    );
    const ranked = prediction.top10.length > 0;
    diagnostics.push({
      fixtureId: fixture.id,
      kickoff: fixture.date,
      home: fixture.home.name,
      away: fixture.away.name,
      state: "eligible",
      reasons: [],
      historyWindows: { home: causal.home.rows, away: causal.away.rows },
      evidence: causal.stats,
      summary,
      prediction,
      actionability: {
        status: ranked ? "rank-only-model-predictions" : "withheld",
        valueBets: [],
        settled: false,
        bookmakerOdds: null,
        reason: ranked
          ? "Model rankings only: no validated upcoming bookmaker quotes; not value bets and not settled."
          : "No ranked model markets survived the production gates; predictions withheld.",
      },
    });
  }
  const report: Report = {
    schemaVersion: 1,
    runAt: evaluationAt.toISOString(),
    asOf: options.asOf.toISOString(),
    mode: "rank-only-model-diagnostics-not-actionable-picks",
    engine: "runEngineFromRealWithProfiles -> MarketEngine",
    integerLinePricing: "corrected src/lib/engine/stats.ts, markets.ts, and selector.ts; no runOracle or generateV2Predictions call",
    causalPolicy: "Only identity-matched completed CSV rows before both the as-of cutoff and target kickoff are used; rows on the cutoff UTC calendar date are excluded because the CSV lacks timezone metadata.",
    identityPolicy: "A CSV row is eligible only when its UTC date and normalized home/away team names exactly match an OpenFootball schedule row. Unmatched rows are excluded and listed; no fuzzy pair/date join is used.",
    sources: {
      fixtures: { provider: repo, url: fixtureUrl, season, retrievedAt: fetchedAt, scheduleRows: seasonFixtures.length },
      history: {
        provider: source,
        url: options.csvUrl,
        retrievedAt: fetchedAt,
        sha256: historyFile.sha256,
        hashBasis: "raw-response-bytes",
        rows: rawHistory.length,
        identityMatchedRows: history.length,
        excludedIdentityRows: excludedIdentityRows.length,
        excluded: excludedIdentityRows.map((row) => ({ sourceRow: row.sourceRow, dateKey: row.dateKey, home: row.home, away: row.away })),
      },
    },
    window: { from: options.from.toISOString(), to: options.to.toISOString() },
    lookbackMatches: LOOKBACK_MATCHES,
    minimumCausalMatches: MIN_CAUSAL_MATCHES,
    databaseWrites: false,
    valueBets: [],
    settlementPerformed: false,
    diagnostics,
  };
  if (options.jsonOut) await writeFile(options.jsonOut, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  if (options.markdownOut) await writeFile(options.markdownOut, markdown(report), { flag: "wx" });
  console.log(JSON.stringify({
    jsonOut: options.jsonOut ?? null,
    markdownOut: options.markdownOut ?? null,
    fixtures: diagnostics.length,
    eligible: diagnostics.filter((row) => row.state === "eligible").length,
    evidenceQualified: diagnostics.filter((row) => row.prediction?.deepStats?.provenance?.advancedEvidence?.qualified).length,
    rankedFixtures: diagnostics.filter((row) => (row.prediction?.top10.length ?? 0) > 0).length,
    modelPicks: diagnostics.reduce((sum, row) => sum + (row.prediction?.top10.length ?? 0), 0),
    valueBets: 0,
    settlementPerformed: false,
    databaseWrites: false,
    mode: report.mode,
  }, null, 2));
}

// Export the causal adapter for the standalone live-prediction entry point.
// Importing this module must never execute the diagnostic CLI.
export {
  DEFAULT_CSV_URL,
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalInputs,
  causalReasons,
  diagnose,
  fetchHistory,
  historySourceName,
  identityKey,
  normalizeTeam,
  parseHistory,
  summaryFor,
};
export type { FixtureDiagnosis, HistoryRow, Options, Report, RollingResult };

const isDirectRun = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
