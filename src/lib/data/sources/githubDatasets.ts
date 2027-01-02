// ĞIGI GIVØ — GitHub datasets normaliser (historical / backfill fallback).
//
// The default source uses the public `schochastics/football-data` goals_time2
// season files through GitHub's Contents API (no raw-host redirect). Those
// files contain completed-match scores and card incidents; they intentionally
// do not claim shots/corners. Operators may still provide a CSV URL through
// GITHUB_DATASET_URLS, which uses the broader CSV normaliser below.
//
// The normalisers are pure and defensive. The source is season/state-gated so
// the historical dataset is never queried as if it contained upcoming fixtures.

import { diagnosticCacheMap, isDiagnosticReadOnly, suppressDiagnosticWrite } from "../../diagnosticReadOnly";
import type { SourceHandler, SourceContext } from "./context";
import { asNumberLoose, asRecord, asString, namesMatch, roundTo } from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

export const GITHUB_CAPABILITIES: StatField[] = [
  "goals", "yellowCards", "redCards", "goalsConceded", "cleanSheet", "avgCardsPerGame",
];

const GITHUB_CONTENTS_BASE = "https://api.github.com/repos/schochastics/football-data/contents/data/goals_time2";
const GITHUB_CONTENTS_ACCEPT = "application/vnd.github.raw";
const DATASET_CACHE_TTL_MS = 12 * 60 * 60_000;
const DATASET_CACHE_LIMIT = 6;
const MIN_DATASET_SEASON = 2014;
const MAX_DATASET_SEASON = 2024;

const datasetCache = diagnosticCacheMap<string, { body: string; expiresAt: number }>();

function cachedDataset(url: string): string | null {
  if (isDiagnosticReadOnly()) return null;
  const entry = datasetCache.get(url);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    datasetCache.delete(url);
    return null;
  }
  // Refresh insertion order so the bounded cache behaves as a small LRU.
  datasetCache.delete(url);
  datasetCache.set(url, entry);
  return entry.body;
}

function rememberDataset(url: string, body: string): void {
  if (isDiagnosticReadOnly()) {
    suppressDiagnosticWrite("cache", "GitHubDatasets.datasetCache.set");
    return;
  }
  datasetCache.delete(url);
  while (datasetCache.size >= DATASET_CACHE_LIMIT) {
    const oldest = datasetCache.keys().next().value;
    if (oldest === undefined) break;
    datasetCache.delete(oldest);
  }
  datasetCache.set(url, { body, expiresAt: Date.now() + DATASET_CACHE_TTL_MS });
}

/** ESPN league slug → season-file prefix in schochastics/football-data. */
const DATASET_LEAGUES: Record<string, string> = {
  "eng.1": "england_premier-league",
  "esp.1": "spanien_la-liga",
  "ger.1": "deutschland_bundesliga",
  "ita.1": "italien_serie-a",
  "fra.1": "frankreich_ligue-1",
};

function footballSeasonStart(date: string): number | null {
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  return parsed.getUTCMonth() >= 6 ? year : year - 1;
}

function defaultDatasetPath(match: MatchStatsQuery): string | null {
  const league = DATASET_LEAGUES[match.leagueSlug];
  const seasonStart = footballSeasonStart(match.date);
  if (!league || seasonStart === null || seasonStart < MIN_DATASET_SEASON || seasonStart > MAX_DATASET_SEASON) {
    return null;
  }
  return `${league}-${seasonStart}-${seasonStart + 1}.json`;
}

function customDatasetUrls(ctx: SourceContext): string[] {
  return ctx.env("GITHUB_DATASET_URLS")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
}

function githubHeaders(ctx: SourceContext): Record<string, string> {
  const token = ctx.env("GITHUB_TOKEN");
  return {
    Accept: GITHUB_CONTENTS_ACCEPT,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function safeUrlLabel(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return "configured dataset URL";
  }
}

/** Parse a CSV document into rows of string cells (quotes handled minimally). */
export function parseCsv(text: string, maxRows = 300_000): string[][] {
  const rows: string[][] = [];
  const lines = text.split(/\r?\n/);
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === "," || ch === ";") {
        row.push(field.trim());
        field = "";
      } else {
        field += ch;
      }
    }
    // End of physical line: if still in quotes, it's an embedded newline.
    if (!inQuotes) {
      row.push(field.trim());
      field = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      if (rows.length >= maxRows) break;
    } else {
      field += "\n";
    }
  }
  return rows;
}

const COL_ALIASES: Record<string, string> = {
  // identity
  home: "home", hometeam: "home", home_team: "home", team1: "home", hometeamname: "home",
  away: "away", awayteam: "away", away_team: "away", team2: "away", awayteamname: "away",
  date: "date", matchdate: "date", match_date: "date", utcdate: "date", day: "date",
  league: "league", country: "league", comp: "league", competition: "league", division: "league",
  season: "season", seasonid: "season",
  // goals
  hg: "homeGoals", homegoals: "homeGoals", home_score: "homeGoals", home_goals: "homeGoals", fthg: "homeGoals",
  ag: "awayGoals", awaygoals: "awayGoals", away_score: "awayGoals", away_goals: "awayGoals", ftag: "awayGoals",
  // shots
  hs: "homeShots", homeshots: "homeShots", home_shots: "homeShots", shotshome: "homeShots",
  as: "awayShots", awayshots: "awayShots", away_shots: "awayShots", shotsaway: "awayShots",
  // corners
  hc: "homeCorners", homecorners: "homeCorners", home_corners: "homeCorners", cornershome: "homeCorners",
  ac: "awayCorners", awaycorners: "awayCorners", away_corners: "awayCorners", cornersaway: "awayCorners",
  // cards
  hy: "homeYellows", homeyellows: "homeYellows", home_yellows: "homeYellows", homeyellowcards: "homeYellows",
  ay: "awayYellows", awayyellows: "awayYellows", away_yellows: "awayYellows", awayyellowcards: "awayYellows",
  hr: "homeReds", homereds: "homeReds", home_reds: "homeReds", homeredcards: "homeReds",
  ar: "awayReds", awayreds: "awayReds", away_reds: "awayReds", awayredcards: "awayReds",
};

const normCol = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

interface CsvIndex {
  home: number;
  away: number;
  date: number;
  league: number;
  season: number;
  homeGoals: number;
  awayGoals: number;
  homeShots: number;
  awayShots: number;
  homeCorners: number;
  awayCorners: number;
  homeYellows: number;
  awayYellows: number;
  homeReds: number;
  awayReds: number;
}

const NO_INDEX = -1;

function buildIndex(header: string[]): CsvIndex {
  const idx: CsvIndex = {
    home: NO_INDEX, away: NO_INDEX, date: NO_INDEX, league: NO_INDEX, season: NO_INDEX,
    homeGoals: NO_INDEX, awayGoals: NO_INDEX, homeShots: NO_INDEX, awayShots: NO_INDEX,
    homeCorners: NO_INDEX, awayCorners: NO_INDEX, homeYellows: NO_INDEX, awayYellows: NO_INDEX,
    homeReds: NO_INDEX, awayReds: NO_INDEX,
  };
  header.forEach((cell, i) => {
    const alias = COL_ALIASES[normCol(cell)];
    if (alias && (idx as unknown as Record<string, number>)[alias] === NO_INDEX) {
      (idx as unknown as Record<string, number>)[alias] = i;
    }
  });
  return idx;
}

const cell = (row: string[], i: number): string | null =>
  i >= 0 && i < row.length ? row[i] : null;

interface CsvMatchRow {
  row: string[];
  homeGoals: number | null;
  awayGoals: number | null;
  homeShots: number | null;
  awayShots: number | null;
  homeCorners: number | null;
  awayCorners: number | null;
  homeYellows: number | null;
  awayYellows: number | null;
  homeReds: number | null;
  awayReds: number | null;
  season: string | null;
  league: string | null;
}

/**
 * Pure normaliser: find the match in a CSV document and map its goals / shots /
 * corners / cards, plus season averages for corners and cards.
 */
export function normaliseFootballCsv(csvText: string, match: MatchStatsQuery): SourcePayload {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return { home: {}, away: {} };
  const idx = buildIndex(rows[0]);
  if (idx.home === NO_INDEX || idx.away === NO_INDEX) return { home: {}, away: {} };

  let matchRow: CsvMatchRow | null = null;

  // First pass: locate the exact match by team + date.
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const home = cell(row, idx.home);
    const away = cell(row, idx.away);
    if (!home || !away) continue;
    if (!namesMatch(home, match.homeTeam) || !namesMatch(away, match.awayTeam)) continue;
    const date = cell(row, idx.date);
    if (date && date.slice(0, 10) !== match.date.slice(0, 10)) continue;
    matchRow = {
      row,
      homeGoals: parseNonNegativeIntegerScore(cell(row, idx.homeGoals)),
      awayGoals: parseNonNegativeIntegerScore(cell(row, idx.awayGoals)),
      homeShots: asNumberLoose(cell(row, idx.homeShots)),
      awayShots: asNumberLoose(cell(row, idx.awayShots)),
      homeCorners: asNumberLoose(cell(row, idx.homeCorners)),
      awayCorners: asNumberLoose(cell(row, idx.awayCorners)),
      homeYellows: asNumberLoose(cell(row, idx.homeYellows)),
      awayYellows: asNumberLoose(cell(row, idx.awayYellows)),
      homeReds: asNumberLoose(cell(row, idx.homeReds)),
      awayReds: asNumberLoose(cell(row, idx.awayReds)),
      season: cell(row, idx.season),
      league: cell(row, idx.league),
    };
    break;
  }
  if (!matchRow) return { home: {}, away: {} };

  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  if (matchRow.homeGoals !== null && matchRow.awayGoals !== null) {
    home.goals = matchRow.homeGoals;
    away.goals = matchRow.awayGoals;
    home.goalsConceded = matchRow.awayGoals;
    away.goalsConceded = matchRow.homeGoals;
    home.cleanSheet = matchRow.awayGoals === 0;
    away.cleanSheet = matchRow.homeGoals === 0;
  }
  if (matchRow.homeShots !== null) home.shots = matchRow.homeShots;
  if (matchRow.awayShots !== null) away.shots = matchRow.awayShots;
  if (matchRow.homeCorners !== null) home.corners = matchRow.homeCorners;
  if (matchRow.awayCorners !== null) away.corners = matchRow.awayCorners;
  if (matchRow.homeYellows !== null) home.yellowCards = matchRow.homeYellows;
  if (matchRow.awayYellows !== null) away.yellowCards = matchRow.awayYellows;
  if (matchRow.homeReds !== null) home.redCards = matchRow.homeReds;
  if (matchRow.awayReds !== null) away.redCards = matchRow.awayReds;

  // Season averages for corners / cards (scoped to the same season/league).
  const sameScope = (row: string[]): boolean => {
    const season = cell(row, idx.season);
    const league = cell(row, idx.league);
    const sOk = idx.season === NO_INDEX || !matchRow?.season || season === matchRow.season;
    const lOk = idx.league === NO_INDEX || !matchRow?.league || league === matchRow.league;
    return sOk && lOk;
  };

  const avgFor = (team: string, homeColIdx: number, awayColIdx: number): number | null => {
    if (homeColIdx === NO_INDEX && awayColIdx === NO_INDEX) return null;
    let sum = 0;
    let count = 0;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!sameScope(row)) continue;
      const homeName = cell(row, idx.home);
      const awayName = cell(row, idx.away);
      const isHome = homeName != null && namesMatch(homeName, team);
      const isAway = awayName != null && namesMatch(awayName, team);
      if (!isHome && !isAway) continue;
      const colIdx = isHome ? homeColIdx : awayColIdx;
      if (colIdx === NO_INDEX) continue;
      const v = asNumberLoose(cell(row, colIdx));
      if (v !== null) { sum += v; count++; }
    }
    return count > 0 ? roundTo(sum / count, 2) : null;
  };

  home.avgCornersPerGame = avgFor(match.homeTeam, idx.homeCorners, idx.awayCorners);
  away.avgCornersPerGame = avgFor(match.awayTeam, idx.homeCorners, idx.awayCorners);

  const homeCardsAvg = avgFor(match.homeTeam, idx.homeYellows, idx.awayYellows);
  const awayCardsAvg = avgFor(match.awayTeam, idx.homeYellows, idx.awayYellows);
  if (homeCardsAvg !== null) {
    home.avgCardsPerGame = homeCardsAvg + (avgFor(match.homeTeam, idx.homeReds, idx.awayReds) ?? 0);
  }
  if (awayCardsAvg !== null) {
    away.avgCardsPerGame = awayCardsAvg + (avgFor(match.awayTeam, idx.homeReds, idx.awayReds) ?? 0);
  }

  const hasAny =
    Object.values(home).some((v) => v !== null) ||
    Object.values(away).some((v) => v !== null);
  return hasAny ? { home, away } : { home: {}, away: {} };
}

interface DatasetIncident {
  team?: unknown;
  incident_type?: unknown;
}

interface DatasetMatch {
  home?: unknown;
  away?: unknown;
  date?: unknown;
  GH?: unknown;
  GA?: unknown;
  incident?: unknown;
}

interface CardCounts {
  homeYellow: number;
  awayYellow: number;
  homeRed: number;
  awayRed: number;
}

function cardCounts(row: DatasetMatch): CardCounts | null {
  const incident = asRecord(row.incident);
  const incidents = incident?.incidents;
  if (!Array.isArray(incidents)) return null;

  const counts: CardCounts = { homeYellow: 0, awayYellow: 0, homeRed: 0, awayRed: 0 };
  for (const raw of incidents) {
    const item = asRecord(raw) as (Record<string, unknown> & DatasetIncident) | null;
    if (!item) continue;
    const side = asString(item.team)?.toLowerCase();
    if (side !== "home" && side !== "away") continue;
    const type = asString(item.incident_type)?.toLowerCase() ?? "";
    if (type.includes("yellow card")) counts[`${side}Yellow`]++;
    if (type.includes("red card")) counts[`${side}Red`]++;
  }
  return counts;
}

/** Normalize one verified football-data goals_time2 season JSON file. */
export function normaliseGithubFootballEvents(
  jsonText: string,
  match: MatchStatsQuery,
): SourcePayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { home: {}, away: {} };
  }
  if (!Array.isArray(parsed)) return { home: {}, away: {} };

  const rows = parsed
    .map((row) => asRecord(row) as DatasetMatch | null)
    .filter((row): row is DatasetMatch => row !== null);
  const matchDate = match.date.slice(0, 10);
  const target = rows.find((row) =>
    asString(row.date)?.slice(0, 10) === matchDate &&
    namesMatch(row.home, match.homeTeam) &&
    namesMatch(row.away, match.awayTeam),
  );
  if (!target) return { home: {}, away: {} };

  const homeGoals = parseNonNegativeIntegerScore(target.GH);
  const awayGoals = parseNonNegativeIntegerScore(target.GA);
  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  if (homeGoals !== null && awayGoals !== null) {
    home.goals = homeGoals;
    away.goals = awayGoals;
    home.goalsConceded = awayGoals;
    away.goalsConceded = homeGoals;
    home.cleanSheet = awayGoals === 0;
    away.cleanSheet = homeGoals === 0;
  }

  const targetCards = cardCounts(target);
  if (targetCards) {
    home.yellowCards = targetCards.homeYellow;
    away.yellowCards = targetCards.awayYellow;
    home.redCards = targetCards.homeRed;
    away.redCards = targetCards.awayRed;
  }

  // Only use matches played BEFORE the target date for the season average, so
  // historical evaluation cannot leak later results into this match's inputs.
  const averageCardsBefore = (teamName: string): number | null => {
    let total = 0;
    let games = 0;
    for (const row of rows) {
      const rowDate = asString(row.date)?.slice(0, 10);
      if (!rowDate || rowDate >= matchDate) continue;
      const isHome = namesMatch(row.home, teamName);
      const isAway = namesMatch(row.away, teamName);
      if (!isHome && !isAway) continue;
      const counts = cardCounts(row);
      if (!counts) continue;
      total += isHome
        ? counts.homeYellow + counts.homeRed
        : counts.awayYellow + counts.awayRed;
      games++;
    }
    return games > 0 ? roundTo(total / games, 2) : null;
  };
  const homeCardsAverage = averageCardsBefore(match.homeTeam);
  const awayCardsAverage = averageCardsBefore(match.awayTeam);
  if (homeCardsAverage !== null) home.avgCardsPerGame = homeCardsAverage;
  if (awayCardsAverage !== null) away.avgCardsPerGame = awayCardsAverage;

  const hasAny =
    Object.values(home).some((value) => value !== null && value !== undefined) ||
    Object.values(away).some((value) => value !== null && value !== undefined);
  return hasAny ? { home, away } : { home: {}, away: {} };
}

export const githubDatasetsSource: SourceHandler = {
  name: "GitHubDatasets",
  capabilities: GITHUB_CAPABILITIES,

  // The public dataset is historical through 2024-25. Never query it for a
  // current/upcoming fixture; custom CSV sources remain historical-only too.
  available: (match, ctx) => {
    if (match.state !== "post") return false;
    return customDatasetUrls(ctx).length > 0 || defaultDatasetPath(match) !== null;
  },

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const urls = customDatasetUrls(ctx);
    if (urls.length > 0) {
      let searchedAnyDataset = false;
      for (const url of urls) {
        const cached = cachedDataset(url);
        const res = cached
          ? { status: "ok" as const, data: cached }
          : await ctx.http(url, { timeoutMs: ctx.timeoutMs, text: true });
        if (res.status !== "ok" || typeof res.data !== "string") {
          ctx.log(`[GitHubDatasets] Configured CSV fetch failed (${res.status}) for ${safeUrlLabel(url)} — skipping this dataset.`);
          continue;
        }
        if (!cached) rememberDataset(url, res.data);
        searchedAnyDataset = true;
        const payload = normaliseFootballCsv(res.data, match);
        const hasAny =
          Object.values(payload.home).some((value) => value !== null) ||
          Object.values(payload.away).some((value) => value !== null);
        if (hasAny) return payload;
      }
      if (searchedAnyDataset) {
        ctx.log(`[GitHubDatasets] Match not found for ${match.date.slice(0, 10)} ${match.homeTeam} vs ${match.awayTeam}.`);
      }
      return null;
    }

    const path = defaultDatasetPath(match);
    if (!path) {
      ctx.log(`[GitHubDatasets] No published historical season file for ${match.leagueSlug} ${match.date.slice(0, 10)} — skipping.`);
      return null;
    }

    const url = `${GITHUB_CONTENTS_BASE}/${path}?ref=master`;
    const cached = cachedDataset(url);
    const res = cached
      ? { status: "ok" as const, data: cached }
      : await ctx.http(url, {
          timeoutMs: ctx.timeoutMs,
          text: true,
          headers: githubHeaders(ctx),
        });
    if (res.status !== "ok" || typeof res.data !== "string") {
      ctx.log(`[GitHubDatasets] Season file fetch failed (${res.status}) for ${path} — skipping.`);
      return null;
    }
    if (!cached) rememberDataset(url, res.data);

    const payload = normaliseGithubFootballEvents(res.data, match);
    const hasAny =
      Object.values(payload.home).some((value) => value !== null) ||
      Object.values(payload.away).some((value) => value !== null);
    if (!hasAny) {
      ctx.log(`[GitHubDatasets] Match not found in ${path} for ${match.date.slice(0, 10)} ${match.homeTeam} vs ${match.awayTeam}.`);
      return null;
    }
    return payload;
  },
};
