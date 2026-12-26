// Read-only upcoming-fixture diagnostics using the production MarketEngine path.
// This is deliberately not a betting-picks export: no database route, settlement,
// or bookmaker-value calculation is invoked. All historical rows must precede
// both the as-of cutoff and target kickoff; rows on the cutoff UTC calendar date
// are excluded because the CSV does not supply trustworthy timezone metadata.
// Historical rows must also exactly match the schedule after team normalization.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchOpenfootballFixturesInRange,
  type FixtureLite,
  type MatchSummary,
  type TeamForm,
} from "@/lib/espn";
import {
  emptyCanonicalMatchStats,
  type CanonicalMatchStats,
  type TeamStats,
} from "@/lib/data/types";
import { OPENFOOTBALL_CODES, seasonCodes } from "@/lib/data/historical";
import { parseCsv as parseCsvRows } from "@/lib/data/sources/githubDatasets";
import {
  runEngineFromRealWithProfiles,
  type RealEngineInputs,
} from "@/lib/engine/engine";
import type {
  OracleStatsLookupProvenance,
  TeamProfileLookupProvenance,
} from "@/lib/engine/types";

const LOOKBACK_MATCHES = 10;
const MIN_CAUSAL_MATCHES = 5;
const DEFAULT_CSV_URL =
  "https://api.github.com/repos/brysonhen/football_matchup_predictor/contents/data/raw/pl/E0_2627.csv";

type CsvRow = Record<string, string>;
type RollingField = "xg" | "xga" | "shots" | "shotsOnTarget" | "goals" | "goalsConceded";

interface HistoryRow {
  sourceRow: number;
  dateKey: string | null;
  kickedAt: number | null;
  home: string;
  away: string;
  Div?: string;
  Date?: string;
  Time?: string;
  HomeTeam?: string;
  AwayTeam?: string;
  FTHG?: string;
  FTAG?: string;
  HxG?: string;
  AxG?: string;
  HS?: string;
  AS?: string;
  HST?: string;
  AST?: string;
}

interface RollingResult {
  rows: HistoryRow[];
  values: Partial<TeamStats>;
  sampleSizes: Partial<Record<RollingField, number>>;
}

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

function numeric(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseCsvDate(value: string | undefined): { dateKey: string; kickedAt: number } | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const [, day, month, year] = match;
  const kickedAt = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const date = new Date(kickedAt);
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 ||
      date.getUTCDate() !== Number(day)) return null;
  return {
    dateKey: `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
    // The source has no timezone metadata. Midnight is only a sort key; the
    // same-calendar-day exclusion below prevents any same-day leakage.
    kickedAt,
  };
}

// Identity normalization only; no V4 prediction or probability code is used.
const TEAM_NAMES: Record<string, string> = {
  "Manchester City": "Man City",
  "Manchester United": "Man Utd",
  "Man United": "Man Utd",
  "Tottenham Hotspur": "Spurs",
  Tottenham: "Spurs",
  "Brighton & Hove Albion": "Brighton",
  "Newcastle United": "Newcastle",
  "Nottingham Forest": "Nott'm Forest",
  "Leeds United": "Leeds",
  "Coventry City": "Coventry",
  "Hull City": "Hull",
  "Ipswich Town": "Ipswich",
  "AFC Bournemouth": "Bournemouth",
  "Wolverhampton Wanderers": "Wolves",
  "West Ham United": "West Ham",
  "Leicester City": "Leicester",
};

function normalizeTeam(name: string): string {
  const value = name.trim();
  if (TEAM_NAMES[value]) return TEAM_NAMES[value];
  const stripped = value.replace(/^AFC\s+/i, "").replace(/\s+(?:AFC|FC)$/i, "").trim();
  return TEAM_NAMES[stripped] ?? stripped;
}

function identityKey(dateKey: string, home: string, away: string): string {
  return `${dateKey}|${normalizeTeam(home)}|${normalizeTeam(away)}`;
}

function parseHistory(text: string): HistoryRow[] {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ""), 300_000);
  if (rows.length < 2) throw new Error("History CSV is empty");
  const headers = rows[0].map((header) => header.trim());
  const required = ["Div", "Date", "HomeTeam", "AwayTeam", "FTHG", "FTAG", "HxG", "AxG", "HS", "AS", "HST", "AST"];
  for (const field of required) {
    if (!headers.includes(field)) throw new Error(`History CSV is missing required column ${field}`);
  }
  return rows.slice(1).map((cells, index) => {
    if (cells.length !== headers.length) throw new Error(`Malformed history CSV row ${index + 2}`);
    const row = Object.fromEntries(headers.map((header, i) => [header, cells[i]])) as CsvRow;
    if (row.Div && row.Div !== "E0") return null;
    const date = parseCsvDate(row.Date);
    const home = normalizeTeam(row.HomeTeam ?? "");
    const away = normalizeTeam(row.AwayTeam ?? "");
    if (!home || !away) return null;
    // Keep only causal identity/result/xG/shot fields. In particular, do not
    // carry bookmaker columns into the diagnostic artifact or engine inputs.
    return {
      sourceRow: index + 2,
      dateKey: date?.dateKey ?? null,
      kickedAt: date?.kickedAt ?? null,
      home,
      away,
      Div: row.Div,
      Date: row.Date,
      Time: row.Time,
      HomeTeam: row.HomeTeam,
      AwayTeam: row.AwayTeam,
      FTHG: row.FTHG,
      FTAG: row.FTAG,
      HxG: row.HxG,
      AxG: row.AxG,
      HS: row.HS,
      AS: row.AS,
      HST: row.HST,
      AST: row.AST,
    } as HistoryRow;
  }).filter((row): row is HistoryRow => row !== null);
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function historyFor(history: HistoryRow[], team: string, kickoff: number, asOf: number): HistoryRow[] {
  if (!Number.isFinite(kickoff) || !Number.isFinite(asOf)) return [];
  const cutoff = Math.min(kickoff, asOf);
  const cutoffDay = new Date(cutoff).toISOString().slice(0, 10);
  return history
    .filter((row) =>
      row.dateKey !== null && row.dateKey < cutoffDay && row.kickedAt !== null && row.kickedAt < cutoff &&
      numeric(row.FTHG) !== null && numeric(row.FTAG) !== null &&
      (row.home === team || row.away === team),
    )
    .sort((a, b) => (a.kickedAt ?? 0) - (b.kickedAt ?? 0) || a.sourceRow - b.sourceRow)
    .slice(-LOOKBACK_MATCHES);
}

function rollingStats(history: HistoryRow[], team: string, kickoff: number, asOf: number): RollingResult {
  const rows = historyFor(history, team, kickoff, asOf);
  const values: Partial<TeamStats> = {};
  const sampleSizes: Partial<Record<RollingField, number>> = {};
  const add = (field: RollingField, observations: Array<number | null>) => {
    const present = observations.filter((value): value is number => value !== null);
    const mean = average(present);
    if (mean === null) return;
    values[field] = mean;
    sampleSizes[field] = present.length;
  };
  add("xg", rows.map((row) => numeric(row.home === team ? row.HxG : row.AxG)));
  add("xga", rows.map((row) => numeric(row.home === team ? row.AxG : row.HxG)));
  add("shots", rows.map((row) => numeric(row.home === team ? row.HS : row.AS)));
  add("shotsOnTarget", rows.map((row) => numeric(row.home === team ? row.HST : row.AST)));
  add("goals", rows.map((row) => numeric(row.home === team ? row.FTHG : row.FTAG)));
  add("goalsConceded", rows.map((row) => numeric(row.home === team ? row.FTAG : row.FTHG)));
  return { rows, values, sampleSizes };
}

function historySourceName(url: string): string {
  const parsed = new URL(url);
  const match = /^\/repos\/(.+)\/contents\/(.+)$/.exec(parsed.pathname);
  return match ? `${match[1]}:${decodeURIComponent(match[2])}` : `${parsed.host}${parsed.pathname}`;
}

function formFor(
  fixture: FixtureLite,
  rows: HistoryRow[],
  side: "home" | "away",
  source: string,
): TeamForm | null {
  const team = side === "home" ? fixture.home.name : fixture.away.name;
  const normalized = normalizeTeam(team);
  if (rows.length < 3) return null;
  const games = rows.map((row) => {
    const isHome = row.home === normalized;
    const scoreFor = numeric(isHome ? row.FTHG : row.FTAG)!;
    const scoreAgainst = numeric(isHome ? row.FTAG : row.FTHG)!;
    return {
      date: new Date(row.kickedAt!).toISOString(),
      opponent: isHome ? row.away : row.home,
      opponentLogo: null,
      result: scoreFor > scoreAgainst ? "W" : scoreFor < scoreAgainst ? "L" : "D",
      scoreFor,
      scoreAgainst,
      atVs: isHome ? "H" : "A",
      competition: "Premier League historical results",
    };
  });
  const gf = games.reduce((sum, game) => sum + game.scoreFor, 0);
  const ga = games.reduce((sum, game) => sum + game.scoreAgainst, 0);
  const points = games.reduce((sum, game) => sum + (game.result === "W" ? 3 : game.result === "D" ? 1 : 0), 0);
  return {
    teamId: normalized,
    teamName: team,
    source,
    games,
    gfAvg: gf / games.length,
    gaAvg: ga / games.length,
    points,
  };
}

function summaryFor(
  fixture: FixtureLite,
  homeRows: HistoryRow[],
  awayRows: HistoryRow[],
  source: string,
): MatchSummary {
  // This is a causal, source-attributed form view assembled from completed CSV
  // rows. It is not an ESPN summary and does not claim lineups or book odds.
  return {
    odds: null,
    homeForm: formFor(fixture, homeRows, "home", source),
    awayForm: formFor(fixture, awayRows, "away", source),
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: fixture.venue,
    boxscore: null,
  };
}

function causalInputs(
  fixture: FixtureLite,
  history: HistoryRow[],
  fetchedAt: string,
  source: string,
  asOf: Date,
): { stats: CanonicalMatchStats; inputs: RealEngineInputs; home: RollingResult; away: RollingResult } | null {
  const kickoff = Date.parse(fixture.date);
  if (!Number.isFinite(kickoff)) return null;
  const home = rollingStats(history, normalizeTeam(fixture.home.name), kickoff, asOf.getTime());
  const away = rollingStats(history, normalizeTeam(fixture.away.name), kickoff, asOf.getTime());
  const stats = emptyCanonicalMatchStats({
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date,
    state: "pre",
  });
  stats.metadata.fieldSources = { home: {}, away: {} };
  stats.metadata.fieldMeasurementBasis = { home: {}, away: {} };
  stats.metadata.fieldSampleSizes = { home: {}, away: {} };
  for (const [side, result] of [["home", home], ["away", away]] as const) {
    Object.assign(stats[side], result.values);
    for (const field of ["xg", "xga", "shots", "shotsOnTarget", "goals", "goalsConceded"] as const) {
      if (stats[side][field] === null || stats[side][field] === undefined) continue;
      stats.metadata.fieldSources![side]![field] = source;
      stats.metadata.fieldMeasurementBasis![side]![field] = "rolling_average";
      const sampleSize = result.sampleSizes[field];
      if (sampleSize !== undefined) stats.metadata.fieldSampleSizes![side]![field] = sampleSize;
    }
  }
  stats.metadata.source = source;
  stats.metadata.sources = [source];
  stats.metadata.fetchedAt = fetchedAt;
  const suppliedFields = ["team_xG", "team_xGA", "goals_scored", "goals_conceded"] as const;
  const provenance: OracleStatsLookupProvenance = {
    status: "partial",
    reason: "Read-only adapter supplied only causal CSV rolling averages; no live canonical source walk was performed.",
    sourcesAttempted: [source],
    sourcesContributed: [source],
    fieldStatuses: Object.fromEntries(suppliedFields.map((field) => [field, "observed"])),
    fieldReasons: {
      corner_average_per_game: "Not supplied by this CSV adapter; no source attempt was made.",
      raw_corner_count: "Not supplied by this CSV adapter; no source attempt was made.",
    },
  };
  const teamProfileLookup: TeamProfileLookupProvenance = {
    status: "not-requested",
    reason: "Read-only CSV adapter supplies canonical historical averages only; no ESPN profile lookup requested.",
    teams: { home: "not-requested", away: "not-requested" },
    totalShots: { home: "not-requested", away: "not-requested" },
    sourcesContributed: [],
  };
  return { stats, inputs: { profiles: undefined, stats, statsLookup: provenance, teamProfileLookup }, home, away };
}

function causalReasons(result: RollingResult, side: string): string[] {
  const reasons: string[] = [];
  if (result.rows.length < MIN_CAUSAL_MATCHES) {
    reasons.push(`${side} has ${result.rows.length} causal matches; ${MIN_CAUSAL_MATCHES} required`);
  }
  for (const field of ["xg", "xga", "shots"] as const) {
    const count = result.sampleSizes[field] ?? 0;
    if (count < MIN_CAUSAL_MATCHES) {
      reasons.push(`${side}.${field} has ${count} causal observations; ${MIN_CAUSAL_MATCHES} required`);
    }
  }
  return reasons;
}

function diagnose(fixture: FixtureLite, asOf: Date, evaluationAt: Date): Pick<FixtureDiagnosis, "state" | "reasons"> {
  const reasons: string[] = [];
  if (fixture.state !== "pre") reasons.push(`provider state is ${fixture.state}, not pre`);
  const kickoff = Date.parse(fixture.date);
  if (!Number.isFinite(kickoff)) reasons.push("invalid kickoff");
  else {
    if (kickoff <= asOf.getTime()) reasons.push("kickoff is not after the as-of timestamp");
    if (kickoff <= evaluationAt.getTime()) reasons.push("kickoff is not after the actual evaluation timestamp");
  }
  if (!fixture.home.name || !fixture.away.name) reasons.push("fixture team identity is incomplete");
  return { state: reasons.length ? "skipped" : "eligible", reasons };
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

async function fetchHistory(url: string): Promise<{ text: string; sha256: string }> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`History CSV fetch failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  return { text, sha256: createHash("sha256").update(bytes).digest("hex") };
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
