// Shared, side-effect-free causal CSV parsing and rolling-window adapters.
//
// The CLI in scripts/upcoming-predictions.ts and the V8 server fallback both use
// this module. Historical rows are accepted only when their normalized team
// identity and UTC date match the schedule. Rows on the cutoff UTC calendar day
// are excluded because the CSV has no trustworthy timezone metadata. Bookmaker
// columns are deliberately not retained.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { FixtureLite, MatchSummary, TeamForm } from "@/lib/espn";
import {
  emptyCanonicalMatchStats,
  type CanonicalMatchStats,
  type TeamStats,
} from "@/lib/data/types";
import { parseCsv as parseCsvRows } from "@/lib/data/sources/githubDatasets";
import type { RealEngineInputs } from "@/lib/engine/engine";
import type {
  OracleStatsLookupProvenance,
  TeamProfileLookupProvenance,
} from "@/lib/engine/types";

export interface CausalFixtureDiagnosis {
  state: "eligible" | "skipped";
  reasons: string[];
}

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

export interface ParseHistoryOptions {
  /**
   * The full MarketEngine path requires shot columns. The scoreline-only EP
   * path opts out explicitly; it never treats missing shots as zero.
   */
  requireShots?: boolean;
}

function parseHistory(text: string, options: ParseHistoryOptions = {}): HistoryRow[] {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ""), 300_000);
  if (rows.length < 2) throw new Error("History CSV is empty");
  const headers = rows[0].map((header) => header.trim());
  const required = ["Div", "Date", "HomeTeam", "AwayTeam", "FTHG", "FTAG", "HxG", "AxG"];
  if (options.requireShots !== false) required.push("HS", "AS", "HST", "AST");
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
  stats.metadata.fetchedAt = fetchedAt;
  const suppliedFields = [
    ["team_xG", "xg"],
    ["team_xGA", "xga"],
    ["goals_scored", "goals"],
    ["goals_conceded", "goalsConceded"],
  ] as const;
  const fieldStatuses: OracleStatsLookupProvenance["fieldStatuses"] = {};
  const fieldReasons: NonNullable<OracleStatsLookupProvenance["fieldReasons"]> = {
    corner_average_per_game: "Not supplied by this CSV adapter; no source attempt was made.",
    raw_corner_count: "Not supplied by this CSV adapter; no source attempt was made.",
  };
  let observedFieldCount = 0;
  for (const [metric, field] of suppliedFields) {
    const missingSides = (["home", "away"] as const).filter((side) => {
      const value = stats[side][field];
      return typeof value !== "number" || !Number.isFinite(value) || value < 0;
    });
    if (missingSides.length === 0) {
      fieldStatuses[metric] = "observed";
      observedFieldCount += 1;
    } else {
      fieldStatuses[metric] = "unresolved";
      fieldReasons[metric] = `CSV rolling average is missing for ${missingSides.join(" and ")}; it is not an observed canonical value.`;
    }
  }
  stats.metadata.sources = observedFieldCount > 0 ? [source] : [];
  const provenance: OracleStatsLookupProvenance = {
    status: observedFieldCount > 0 ? "partial" : "deferred",
    reason: observedFieldCount > 0
      ? "Read-only adapter supplied only causal CSV rolling averages; no live canonical source walk was performed."
      : "Read-only adapter found no complete causal CSV canonical field coverage; no live canonical source walk was performed.",
    sourcesAttempted: [source],
    sourcesContributed: observedFieldCount > 0 ? [source] : [],
    fieldStatuses,
    fieldReasons,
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

/**
 * The scoreline-only SuperSport path needs xG and realised-goal form, not the
 * shot markets required by the full MarketEngine. Keep this gate separate so
 * adding shots to the betting gate cannot accidentally hide a valid EP row.
 */
function causalEpReasons(result: RollingResult, side: string): string[] {
  const reasons: string[] = [];
  if (result.rows.length < MIN_CAUSAL_MATCHES) {
    reasons.push(`${side} has ${result.rows.length} causal matches; ${MIN_CAUSAL_MATCHES} required`);
  }
  for (const field of ["xg", "xga", "goals", "goalsConceded"] as const) {
    const count = result.sampleSizes[field] ?? 0;
    if (count < MIN_CAUSAL_MATCHES) {
      reasons.push(`${side}.${field} has ${count} causal observations; ${MIN_CAUSAL_MATCHES} required`);
    }
  }
  return reasons;
}

function diagnose(fixture: FixtureLite, asOf: Date, evaluationAt: Date): CausalFixtureDiagnosis {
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

function validateHistoryUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("History CSV URL must be a valid GitHub API contents URL");
  }
  if (
    parsed.protocol !== "https:" || parsed.hostname !== "api.github.com" ||
    parsed.username || parsed.password ||
    !/^\/repos\/[^/]+\/[^/]+\/contents\/.+\.csv$/.test(parsed.pathname)
  ) {
    throw new Error("History CSV URL must be an HTTPS GitHub API contents URL for a CSV file");
  }
  return parsed;
}

async function fetchHistory(url: string): Promise<{ text: string; sha256: string }> {
  validateHistoryUrl(url);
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


export {
  DEFAULT_CSV_URL,
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalInputs,
  causalReasons,
  causalEpReasons,
  diagnose,
  fetchHistory,
  historySourceName,
  identityKey,
  normalizeTeam,
  parseHistory,
  summaryFor,
};
export type { HistoryRow, RollingField, RollingResult };
