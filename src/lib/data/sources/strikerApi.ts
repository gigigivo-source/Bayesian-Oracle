// StrikerAPI match-stat normalizer.
//
// Native REST contract (https://strikerapi.com/docs):
//   POST https://mcp.strikerapi.com/v1/list_games
//   POST https://mcp.strikerapi.com/v1/get_game
// Auth: x-api-key (STRIKER_API_KEY, STRIKERAPI_API_KEY, STRIKERAPI_KEY, or STRIKER_API_TOKEN).
//
// The canonical fixture ID is never sent as a StrikerAPI ID. We resolve one
// provider-native game ID by UTC date, mapped competition, and strict ordered
// team identity before requesting the boxscore. Odds in get_game are ignored;
// this handler contributes match statistics only.

import { diagnosticCacheMap, isDiagnosticReadOnly, suppressDiagnosticWrite } from "../../diagnosticReadOnly";
import type { HttpResult } from "../http";
import type { SourceContext, SourceHandler } from "./context";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  roundTo,
  teamNamesMatch,
} from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type {
  MatchStatsQuery,
  PartialTeamStats,
  SourcePayload,
  StatsFieldSampleSizes,
  StatField,
} from "../types";

const BASE = "https://mcp.strikerapi.com/v1";
const MAX_REQUEST_TIMEOUT_MS = 30_000;
const GAMES_PAGE_LIMIT = 50;
const HISTORY_GAMES_PAGE_LIMIT = 100;
const HISTORY_GAMES_CACHE_TTL_MS = 10 * 60_000;
const HISTORY_GAME_CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_STRIKERAPI_CACHE_ENTRIES = 500;
let hasLoggedFirstSuccessfulApiPayload = false;

/** Preferred key name followed by environment aliases accepted by the adapter. */
export const STRIKER_API_KEY_ENV_ALIASES = [
  "STRIKER_API_KEY",
  "STRIKERAPI_API_KEY",
  "STRIKERAPI_KEY",
  "STRIKER_API_TOKEN",
] as const;

interface TimedPayload {
  payload: unknown;
  expiresAt: number;
}

const teamGamesCache = diagnosticCacheMap<string, TimedPayload>();
const historicalGameCache = diagnosticCacheMap<string, TimedPayload>();

const CALENDAR_SEASON_LEAGUES = new Set([
  "usa.1", "mex.1", "bra.1", "arg.1", "uefa.euro", "fifa.world", "conmebol.america",
]);

/** Read the first configured StrikerAPI key alias without exposing it in diagnostics. */
export function getStrikerApiKey(ctx: SourceContext): string {
  for (const name of STRIKER_API_KEY_ENV_ALIASES) {
    const value = ctx.env(name).trim();
    if (value) return value;
  }
  return "";
}

/** Only slugs with a documented StrikerAPI competition enum are eligible. */
export const STRIKERAPI_LEAGUE_BY_SLUG: Readonly<Record<string, string>> = {
  "eng.1": "soccer",
  "eng.2": "championship",
  "esp.1": "laliga",
  "esp.2": "laliga2",
  "ita.1": "seriea",
  "ita.2": "serieb",
  "ger.1": "bundesliga",
  "ger.2": "bundesliga2",
  "fra.1": "ligue1",
  "fra.2": "ligue2",
  "ned.1": "eredivisie",
  "por.1": "primeira",
  "sco.1": "scotland",
  "usa.1": "mls",
  "mex.1": "ligamx",
  "bra.1": "brazil",
  "arg.1": "argentina",
  "ksa.1": "saudi",
  "jpn.1": "jleague",
  "nor.1": "eliteserien",
  "tur.1": "superlig",
  "aus.1": "aleague",
  "uefa.champions": "ucl",
  "uefa.europa": "uel",
  "uefa.europa.conf": "uecl",
  "uefa.euro": "euro",
  "uefa.nations": "nations",
  "conmebol.libertadores": "libertadores",
  "conmebol.sudamericana": "sudamericana",
  "conmebol.america": "copa",
  "fifa.world": "worldcup",
  "eng.fa": "facup",
  "eng.league_cup": "eflcup",
  "esp.copa_del_rey": "copadelrey",
  "ita.coppa_italia": "coppaitalia",
  "ger.dfb_pokal": "dfbpokal",
};

export const STRIKERAPI_CAPABILITIES: StatField[] = [
  "goals",
  "goalsConceded",
  "cleanSheet",
  "xg",
  "xga",
  "xgPerShot",
  "shots",
  "shotsOnTarget",
  "blockedShots",
  "corners",
  "yellowCards",
  "redCards",
  "fouls",
  "offsides",
  "possession",
  "passes",
  "passAccuracy",
  "saves",
  "tackles",
  "interceptions",
  "clearances",
];

type DirectStatField = Exclude<keyof PartialTeamStats, "cleanSheet">;

const DIRECT_FIELDS: Readonly<Partial<Record<DirectStatField, readonly string[]>>> = {
  goals: ["goals"],
  shots: ["shots"],
  shotsOnTarget: ["shots_on_target"],
  blockedShots: ["blocked_shots"],
  corners: ["corners"],
  yellowCards: ["yellow_cards"],
  redCards: ["red_cards"],
  fouls: ["fouls"],
  offsides: ["offsides"],
  possession: ["possession_pct"],
  passes: ["passes"],
  saves: ["saves"],
  tackles: ["tackles"],
  interceptions: ["interceptions"],
  clearances: ["clearances"],
};

interface ResolvedGame {
  id: string;
  kickoffMs: number | null;
  homeTeamId: string | null;
  awayTeamId: string | null;
  season?: string;
}

/** Test-only reset for the one-time provider payload diagnostic. */
export function resetStrikerApiTeamStatsLogForTests(): void {
  hasLoggedFirstSuccessfulApiPayload = false;
  teamGamesCache.clear();
  historicalGameCache.clear();
}

function utcDay(value: unknown): string | null {
  const text = asString(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const parsed = new Date(`${text}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text
      ? text
      : null;
  }
  const milliseconds = Date.parse(text);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString().slice(0, 10) : null;
}

function utcTimestampMs(value: unknown): number | null {
  const text = asString(value);
  // ESPN scoreboards also emit minute-precision instants, e.g. `2026-09-02T19:00Z`.
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return null;
  }
  const milliseconds = Date.parse(text);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function isFutureFixture(value: unknown, nowMs: number): boolean {
  const kickoff = utcTimestampMs(value);
  return kickoff !== null && kickoff > nowMs;
}

function dataBody(payload: unknown): Record<string, unknown> | null {
  const root = asRecord(payload);
  return asRecord(root?.data) ?? root;
}

function teamName(value: unknown): string | null {
  const record = asRecord(value);
  return asString(record?.name ?? record?.team_name ?? record?.teamName ?? record?.short_name);
}

function fixtureTeam(row: Record<string, unknown>, side: "home" | "away"): Record<string, unknown> | null {
  return asRecord(row[side] ?? row[`${side}_team`] ?? row[`${side}Team`]);
}

function teamId(value: unknown): string | null {
  const record = asRecord(value);
  return asString(record?.team_id ?? record?.teamId ?? record?.id);
}

function seasonStartYear(date: string, leagueSlug: string): string | null {
  const kickoffMs = utcTimestampMs(date);
  if (kickoffMs === null) return null;
  const kickoff = new Date(kickoffMs);
  const year = kickoff.getUTCFullYear();
  if (CALENDAR_SEASON_LEAGUES.has(leagueSlug)) return String(year);
  return String(kickoff.getUTCMonth() >= 6 ? year : year - 1);
}

function seasonYear(value: unknown): string | null {
  const text = asString(value);
  if (!text) return null;
  const year = text.match(/(?:19|20)\d{2}/)?.[0];
  return year ?? null;
}

function gameRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (Array.isArray(root?.data)) return root.data;
  const body = dataBody(payload);
  return asArray(body?.games ?? body?.matches ?? body?.results);
}

/** Return a provider-native game ID only when the fixture match is unique. */
export function resolveStrikerApiGame(
  payload: unknown,
  match: MatchStatsQuery,
): ResolvedGame | null {
  const targetDay = utcDay(match.date);
  const expectedLeague = STRIKERAPI_LEAGUE_BY_SLUG[match.leagueSlug];
  if (!targetDay || !expectedLeague) return null;

  const found = new Map<string, ResolvedGame>();
  for (const raw of gameRows(payload)) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.game_id ?? row.id);
    const home = fixtureTeam(row, "home");
    const away = fixtureTeam(row, "away");
    const homeName = teamName(home);
    const awayName = teamName(away);
    const rowDay = utcDay(row.starts_at ?? row.date);
    if (!id || !homeName || !awayName || rowDay !== targetDay) continue;
    if (!teamNamesMatch(homeName, match.homeTeam) || !teamNamesMatch(awayName, match.awayTeam)) continue;
    found.set(id, {
      id,
      kickoffMs: utcTimestampMs(row.starts_at ?? row.date),
      homeTeamId: teamId(home),
      awayTeamId: teamId(away),
      ...(seasonYear(row.season) ? { season: seasonYear(row.season)! } : {}),
    });
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

function numberField(row: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = asNumber(row[key]);
    if (value !== null && value >= 0) return value;
  }
  return null;
}

function scoreField(row: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = parseNonNegativeIntegerScore(row[key]);
    if (value !== null) return value;
  }
  return null;
}

function getGameBody(payload: unknown): Record<string, unknown> | null {
  const body = dataBody(payload);
  return body ? asRecord(body.game) ?? body : null;
}

function mapTeamStats(
  payload: unknown,
  expectedGameId: string,
  match: MatchStatsQuery,
): SourcePayload | null {
  const body = dataBody(payload);
  const game = getGameBody(payload);
  if (!body || !game) return null;

  const returnedId = asString(game.game_id ?? game.id);
  const returnedDay = utcDay(game.starts_at ?? game.date);
  const homeNode = asRecord(game.home);
  const awayNode = asRecord(game.away);
  const homeName = teamName(homeNode);
  const awayName = teamName(awayNode);
  if (
    returnedId !== expectedGameId ||
    returnedDay !== utcDay(match.date) ||
    !homeName || !awayName ||
    !teamNamesMatch(homeName, match.homeTeam) ||
    !teamNamesMatch(awayName, match.awayTeam)
  ) {
    return null;
  }

  const homeId = asString(homeNode?.team_id);
  const awayId = asString(awayNode?.team_id);
  const rawStats = asArray(body.team_stats ?? body.teamStats ?? game.team_stats ?? game.teamStats);
  const bySide = new Map<"home" | "away", Record<string, unknown>>();
  for (const raw of rawStats) {
    const row = asRecord(raw);
    if (!row) continue;
    const nestedTeam = asRecord(row.team);
    const id = asString(row.team_id ?? row.teamId ?? nestedTeam?.team_id ?? nestedTeam?.id);
    const name = teamName(nestedTeam) ?? asString(row.team_name ?? row.teamName);
    const homeFlag = typeof row.home === "boolean" ? row.home : null;
    let side: "home" | "away" | null = null;
    if (id && homeId && id === homeId) side = "home";
    else if (id && awayId && id === awayId) side = "away";
    else if (name && teamNamesMatch(name, homeName)) side = "home";
    else if (name && teamNamesMatch(name, awayName)) side = "away";
    else if (!id && homeFlag !== null) side = homeFlag ? "home" : "away";
    if (!side || (homeFlag !== null && homeFlag !== (side === "home"))) continue;
    // Duplicate side rows are ambiguous; never merge two team records together.
    if (bySide.has(side)) return null;
    bySide.set(side, row);
  }

  const homeRow = bySide.get("home");
  const awayRow = bySide.get("away");
  if (!homeRow || !awayRow) return null;

  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  for (const [field, keys] of Object.entries(DIRECT_FIELDS) as [DirectStatField, readonly string[]][]) {
    const homeValue = field === "goals" ? scoreField(homeRow, keys) : numberField(homeRow, keys);
    const awayValue = field === "goals" ? scoreField(awayRow, keys) : numberField(awayRow, keys);
    if (homeValue !== null) home[field] = homeValue;
    if (awayValue !== null) away[field] = awayValue;
  }

  // Score is a match observation too; use the game score only when a team-stat
  // row did not carry its own goals value. Zero is a valid observed value.
  const homeGoals = scoreField(homeRow, ["goals"]) ?? scoreField(asRecord(game.home) ?? {}, ["score"]);
  const awayGoals = scoreField(awayRow, ["goals"]) ?? scoreField(asRecord(game.away) ?? {}, ["score"]);
  if (homeGoals !== null) home.goals = homeGoals;
  if (awayGoals !== null) away.goals = awayGoals;
  if (homeGoals !== null && awayGoals !== null) {
    home.goalsConceded = awayGoals;
    away.goalsConceded = homeGoals;
    home.cleanSheet = awayGoals === 0;
    away.cleanSheet = homeGoals === 0;
  }

  const homeXg = findNumericAlias(homeRow, TEAM_XG_AVERAGE_ALIASES);
  const awayXg = findNumericAlias(awayRow, TEAM_XG_AVERAGE_ALIASES);
  const homeXga = findNumericAlias(homeRow, TEAM_XGA_AVERAGE_ALIASES);
  const awayXga = findNumericAlias(awayRow, TEAM_XGA_AVERAGE_ALIASES);
  if (homeXg !== null) home.xg = homeXg;
  if (awayXg !== null) away.xg = awayXg;
  if (homeXga !== null) home.xga = homeXga;
  else if (awayXg !== null) home.xga = awayXg;
  if (awayXga !== null) away.xga = awayXga;
  else if (homeXg !== null) away.xga = homeXg;
  const homeShots = numberField(homeRow, ["shots"]);
  const awayShots = numberField(awayRow, ["shots"]);
  if (homeXg !== null && homeShots !== null && homeShots > 0) {
    home.xgPerShot = roundTo(homeXg / homeShots, 3);
  }
  if (awayXg !== null && awayShots !== null && awayShots > 0) {
    away.xgPerShot = roundTo(awayXg / awayShots, 3);
  }

  const homePasses = numberField(homeRow, ["passes"]);
  const awayPasses = numberField(awayRow, ["passes"]);
  const homeAccurate = numberField(homeRow, ["accurate_passes"]);
  const awayAccurate = numberField(awayRow, ["accurate_passes"]);
  if (homePasses !== null && homePasses > 0 && homeAccurate !== null && homeAccurate <= homePasses) {
    home.passAccuracy = roundTo((homeAccurate / homePasses) * 100, 2);
  }
  if (awayPasses !== null && awayPasses > 0 && awayAccurate !== null && awayAccurate <= awayPasses) {
    away.passAccuracy = roundTo((awayAccurate / awayPasses) * 100, 2);
  }

  const hasAny = Object.values(home).some((value) => value !== null) ||
    Object.values(away).some((value) => value !== null);
  return hasAny ? { home, away } : null;
}

const TEAM_XG_AVERAGE_ALIASES = new Set([
  "xgfor", "expectedgoalsfor", "expectedgoals", "xg", "xgpermatch", "xgpergame",
  "averagexg", "avgxg", "averagexgfor", "avgxgfor", "xgforpermatch", "xgforpergame",
]);
const TEAM_XGA_AVERAGE_ALIASES = new Set([
  "xgagainst", "xga", "expectedgoalsagainst", "expectedgoalsconceded", "xgallowed",
  "xgagainstpermatch", "xgagainstpergame", "xgapermatch", "xgapergame",
  "averagexga", "avgxga", "averagexgagainst", "avgxgagainst", "xgagainstavg",
]);
function normalizedStatKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function averageNumber(value: unknown): number | null {
  const direct = asNumber(value);
  if (direct !== null && direct >= 0) return direct;
  const record = asRecord(value);
  if (!record) return null;
  for (const key of ["per_match", "per_game", "average", "avg", "mean", "value", "rate"]) {
    const parsed = asNumber(record[key]);
    if (parsed !== null && parsed >= 0) return parsed;
  }
  return null;
}

function findNumericAlias(
  row: Record<string, unknown>,
  aliases: ReadonlySet<string>,
): number | null {
  const visited = new Set<Record<string, unknown>>();
  const search = (node: Record<string, unknown>, depth: number): number | null => {
    if (visited.has(node) || depth > 3) return null;
    visited.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (aliases.has(normalizedStatKey(key))) {
        const parsed = averageNumber(value);
        if (parsed !== null) return parsed;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      const nested = asRecord(value);
      const containerKey = normalizedStatKey(key);
      if (nested && ["stats", "statistics", "averages", "average", "metrics", "permatch", "pergame", "data"].includes(containerKey)) {
        const parsed = search(nested, depth + 1);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };
  return search(row, 0);
}

function readCachedPayload(cache: Map<string, TimedPayload>, key: string): unknown | undefined {
  if (isDiagnosticReadOnly()) return undefined;
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return structuredClone(entry.payload);
}

function writeCachedPayload(
  cache: Map<string, TimedPayload>,
  key: string,
  payload: unknown,
  ttlMs: number,
): void {
  if (isDiagnosticReadOnly()) {
    suppressDiagnosticWrite("cache", "StrikerAPI.timedPayload.set");
    return;
  }
  cache.set(key, { payload: structuredClone(payload), expiresAt: Date.now() + ttlMs });
  while (cache.size > MAX_STRIKERAPI_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

function logFirstSuccessfulApiPayload(ctx: SourceContext, endpoint: string, payload: unknown): void {
  if (hasLoggedFirstSuccessfulApiPayload) return;
  if (isDiagnosticReadOnly()) {
    suppressDiagnosticWrite("cache", "hasLoggedFirstSuccessfulApiPayload");
    return;
  }
  hasLoggedFirstSuccessfulApiPayload = true;
  try {
    ctx.log(`[StrikerAPI] First successful API response (${endpoint}) raw JSON: ${JSON.stringify(payload)}`);
  } catch {
    ctx.log(`[StrikerAPI] First successful API response (${endpoint}) could not be serialized for diagnostics.`);
  }
}

function scoreForSide(row: Record<string, unknown>, side: "home" | "away"): number | null {
  const node = fixtureTeam(row, side);
  const score = asRecord(row.score);
  return scoreField(node ?? {}, ["score", "goals"]) ??
    scoreField(row, [
      `${side}_score`, `score_${side}`, `${side}_goals`,
    ]) ??
    scoreField(score ?? {}, [side]);
}

function isCompletedFixture(row: Record<string, unknown>): boolean {
  const status = normalizedStatKey(asString(row.status ?? row.state) ?? "");
  const completedStatuses = new Set([
    "played", "finished", "completed", "complete", "fulltime", "ft", "final", "aet",
    "afterextratime", "finishedafterextratime", "afterpenalties", "finishedafterpenalties",
    "penaltiesfinished", "pens",
  ]);
  return completedStatuses.has(status) &&
    scoreForSide(row, "home") !== null &&
    scoreForSide(row, "away") !== null;
}

function fixtureHasTeam(
  row: Record<string, unknown>,
  side: "home" | "away",
  targetId: string,
  targetName: string,
): boolean {
  const node = fixtureTeam(row, side);
  const id = teamId(node);
  const name = teamName(node);
  if (!node || !name || !teamNamesMatch(name, targetName)) return false;
  return id === null || id === targetId;
}

async function mapWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      await worker(values[index]);
    }
  }));
}

async function listTeamSeasonGames(
  teamIdValue: string,
  league: string,
  season: string,
  throughDay: string,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<HttpResult> {
  const cacheKey = `${league}:${season}:${teamIdValue}:${throughDay}`;
  const cached = readCachedPayload(teamGamesCache, cacheKey);
  if (cached !== undefined) return { status: "ok", data: cached, httpStatus: 200 };

  const rows: unknown[] = [];
  let offset = 0;
  const seenOffsets = new Set<number>();
  for (let page = 0; page < 20; page++) {
    if (seenOffsets.has(offset)) return { status: "empty", httpStatus: 200 };
    seenOffsets.add(offset);
    const result = await ctx.http(`${BASE}/list_games`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        league,
        season: Number(season),
        team: teamIdValue,
        to: throughDay,
        limit: HISTORY_GAMES_PAGE_LIMIT,
        offset,
      }),
      timeoutMs: requestTimeout(ctx),
    });
    if (result.status !== "ok") return result;
    logFirstSuccessfulApiPayload(ctx, "list_games", result.data);
    rows.push(...gameRows(result.data));
    const nextOffset = asNumber(dataBody(result.data)?.next_offset);
    if (nextOffset === null || nextOffset <= offset) {
      const payload = { data: { games: rows } };
      writeCachedPayload(teamGamesCache, cacheKey, payload, HISTORY_GAMES_CACHE_TTL_MS);
      return { status: "ok", data: payload, httpStatus: 200 };
    }
    offset = nextOffset;
  }
  ctx.log(`[StrikerAPI] Team fixture pagination exceeded the safety limit for ${teamIdValue}, season ${season}.`);
  return { status: "empty", httpStatus: 200 };
}

async function getHistoricalGame(
  gameId: string,
  league: string,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<HttpResult> {
  const cached = readCachedPayload(historicalGameCache, gameId);
  if (cached !== undefined) return { status: "ok", data: cached, httpStatus: 200 };
  const result = await ctx.http(`${BASE}/get_game`, {
    method: "POST",
    headers,
    body: JSON.stringify({ game_id: gameId, league }),
    timeoutMs: requestTimeout(ctx),
  });
  if (result.status === "ok") {
    logFirstSuccessfulApiPayload(ctx, "get_game", result.data);
    writeCachedPayload(historicalGameCache, gameId, result.data, HISTORY_GAME_CACHE_TTL_MS);
  }
  return result;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return roundTo(values.reduce((sum, value) => sum + value, 0) / values.length, 3);
}

async function fetchPreMatchAverages(
  match: MatchStatsQuery,
  providerGame: ResolvedGame,
  league: string,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<SourcePayload | null> {
  const kickoffMs = utcTimestampMs(match.date);
  const targetDay = utcDay(match.date);
  const homeTeamId = providerGame.homeTeamId;
  const awayTeamId = providerGame.awayTeamId;
  const season = providerGame.season ?? seasonStartYear(match.date, match.leagueSlug);
  if (
    kickoffMs === null || !targetDay || providerGame.kickoffMs !== kickoffMs ||
    !homeTeamId || !awayTeamId || !season
  ) {
    ctx.reportFailure?.("identity-mismatch");
    ctx.log("[StrikerAPI] Pre-match fixture lacked a verified kickoff, season, or provider-native team identity; no season aggregate was used.");
    return null;
  }

  const [homeGamesResult, awayGamesResult] = await Promise.all([
    listTeamSeasonGames(homeTeamId, league, season, targetDay, headers, ctx),
    listTeamSeasonGames(awayTeamId, league, season, targetDay, headers, ctx),
  ]);
  if (homeGamesResult.status !== "ok") {
    reportHttpFailure(ctx, homeGamesResult.status, homeGamesResult.httpStatus, "pre-match season fixture lookup");
    return null;
  }
  if (awayGamesResult.status !== "ok") {
    reportHttpFailure(ctx, awayGamesResult.status, awayGamesResult.httpStatus, "pre-match season fixture lookup");
    return null;
  }

  const historyById = new Map<string, Record<string, unknown>>();
  for (const raw of [...gameRows(homeGamesResult.data), ...gameRows(awayGamesResult.data)]) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.game_id ?? row.id);
    const homeName = teamName(fixtureTeam(row, "home"));
    const awayName = teamName(fixtureTeam(row, "away"));
    const rowKickoff = utcTimestampMs(row.starts_at ?? row.date);
    const rowSeason = seasonYear(row.season);
    const isTargetHomeFixture = fixtureHasTeam(row, "home", homeTeamId, match.homeTeam) ||
      fixtureHasTeam(row, "away", homeTeamId, match.homeTeam);
    const isTargetAwayFixture = fixtureHasTeam(row, "home", awayTeamId, match.awayTeam) ||
      fixtureHasTeam(row, "away", awayTeamId, match.awayTeam);
    if (
      !id || id === providerGame.id || !homeName || !awayName || rowKickoff === null ||
      rowKickoff >= kickoffMs || (rowSeason !== null && rowSeason !== season) ||
      !isCompletedFixture(row) || (!isTargetHomeFixture && !isTargetAwayFixture)
    ) continue;
    historyById.set(id, row);
  }

  const previousGames = [...historyById.values()];
  if (previousGames.length === 0) {
    ctx.reportFailure?.("provider-no-data");
    ctx.log(`[StrikerAPI] No completed ${season} team games were found strictly before ${new Date(kickoffMs).toISOString()}.`);
    return null;
  }

  const samples = {
    homeXg: [] as number[],
    homeXga: [] as number[],
    awayXg: [] as number[],
    awayXga: [] as number[],
  };
  let stopOnRateLimit = false;
  await mapWithConcurrency(previousGames, 3, async (fixture) => {
    if (stopOnRateLimit) return;
    const id = asString(fixture.game_id ?? fixture.id);
    const fixtureHome = fixtureTeam(fixture, "home");
    const fixtureAway = fixtureTeam(fixture, "away");
    const fixtureHomeName = teamName(fixtureHome);
    const fixtureAwayName = teamName(fixtureAway);
    const fixtureDate = asString(fixture.starts_at ?? fixture.date);
    if (!id || !fixtureHomeName || !fixtureAwayName || !fixtureDate) return;

    const gameResult = await getHistoricalGame(id, league, headers, ctx);
    if (gameResult.status !== "ok") {
      reportHttpFailure(ctx, gameResult.status, gameResult.httpStatus, `historical match ${id} boxscore`);
      if (gameResult.status === "rate-limited") stopOnRateLimit = true;
      return;
    }
    const historicalQuery: MatchStatsQuery = {
      ...match,
      eventId: `striker:${id}`,
      homeTeam: fixtureHomeName,
      awayTeam: fixtureAwayName,
      date: fixtureDate,
      state: "post",
    };
    const stats = mapTeamStats(gameResult.data, id, historicalQuery);
    if (!stats) return;

    const fixtureHomeId = teamId(fixtureHome);
    const fixtureAwayId = teamId(fixtureAway);
    const homeSide = fixtureHomeId === homeTeamId ||
      (fixtureHomeId === null && teamNamesMatch(fixtureHomeName, match.homeTeam)) ? "home"
      : fixtureAwayId === homeTeamId ||
        (fixtureAwayId === null && teamNamesMatch(fixtureAwayName, match.homeTeam)) ? "away"
        : null;
    const awaySide = fixtureHomeId === awayTeamId ||
      (fixtureHomeId === null && teamNamesMatch(fixtureHomeName, match.awayTeam)) ? "home"
      : fixtureAwayId === awayTeamId ||
        (fixtureAwayId === null && teamNamesMatch(fixtureAwayName, match.awayTeam)) ? "away"
        : null;
    const homeTeamXg = homeSide ? stats[homeSide].xg : undefined;
    const homeTeamXga = homeSide ? stats[homeSide].xga : undefined;
    const awayTeamXg = awaySide ? stats[awaySide].xg : undefined;
    const awayTeamXga = awaySide ? stats[awaySide].xga : undefined;
    if (typeof homeTeamXg === "number" && Number.isFinite(homeTeamXg)) samples.homeXg.push(homeTeamXg);
    if (typeof homeTeamXga === "number" && Number.isFinite(homeTeamXga)) samples.homeXga.push(homeTeamXga);
    if (typeof awayTeamXg === "number" && Number.isFinite(awayTeamXg)) samples.awayXg.push(awayTeamXg);
    if (typeof awayTeamXga === "number" && Number.isFinite(awayTeamXga)) samples.awayXga.push(awayTeamXga);
  });

  const payload: SourcePayload = { home: {}, away: {} };
  const sampleSizes: StatsFieldSampleSizes = { home: {}, away: {} };
  const homeXg = mean(samples.homeXg);
  const homeXga = mean(samples.homeXga);
  const awayXg = mean(samples.awayXg);
  const awayXga = mean(samples.awayXga);
  if (homeXg !== null) payload.home.xg = homeXg;
  if (homeXga !== null) payload.home.xga = homeXga;
  if (awayXg !== null) payload.away.xg = awayXg;
  if (awayXga !== null) payload.away.xga = awayXga;
  if (samples.homeXg.length > 0) sampleSizes.home.xg = samples.homeXg.length;
  if (samples.homeXga.length > 0) sampleSizes.home.xga = samples.homeXga.length;
  if (samples.awayXg.length > 0) sampleSizes.away.xg = samples.awayXg.length;
  if (samples.awayXga.length > 0) sampleSizes.away.xga = samples.awayXga.length;

  if (homeXg === null && homeXga === null && awayXg === null && awayXga === null) {
    ctx.reportFailure?.("provider-no-data");
    ctx.log(`[StrikerAPI] No usable xG/xGA rows were returned from ${previousGames.length} completed pre-kickoff games in season ${season}.`);
    return null;
  }

  ctx.reportMeasurementBasis?.("average");
  ctx.reportFieldSampleSizes?.(sampleSizes);
  ctx.log(
    `[StrikerAPI] Pre-match averages for season ${season}: ${previousGames.length} completed fixtures before kickoff; ` +
    `usable samples home xG/xGA=${samples.homeXg.length}/${samples.homeXga.length}, ` +
    `away xG/xGA=${samples.awayXg.length}/${samples.awayXga.length}.`,
  );
  return payload;
}

function requestTimeout(ctx: SourceContext): number {
  return Math.max(1, Math.min(ctx.timeoutMs, MAX_REQUEST_TIMEOUT_MS));
}

function reportHttpFailure(
  ctx: SourceContext,
  status: Exclude<Awaited<ReturnType<SourceContext["http"]>>["status"], "ok">,
  httpStatus: number | null,
  stage: string,
): void {
  if (status === "rate-limited") {
    ctx.reportRateLimit?.(`StrikerAPI HTTP ${httpStatus}`);
  } else if (status === "timeout") {
    ctx.reportFailure?.("timeout");
  } else if (status === "not-found" || status === "empty") {
    ctx.reportFailure?.("provider-no-data");
  } else {
    ctx.reportFailure?.("environment-unreachable");
  }
  ctx.log(`[StrikerAPI] ${stage} request failed (${status}${httpStatus ? ` ${httpStatus}` : ""}).`);
}

export const strikerApiSource: SourceHandler = {
  name: "StrikerAPI",
  capabilities: STRIKERAPI_CAPABILITIES,

  available: (match, ctx) => Boolean(
    getStrikerApiKey(ctx) &&
    STRIKERAPI_LEAGUE_BY_SLUG[match.leagueSlug] &&
    utcDay(match.date) &&
    (match.state !== "pre" || isFutureFixture(match.date, ctx.now())),
  ),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const apiKey = getStrikerApiKey(ctx);
    const league = STRIKERAPI_LEAGUE_BY_SLUG[match.leagueSlug];
    const day = utcDay(match.date);
    const isPreMatch = match.state === "pre";
    if (
      !apiKey || !league || !day ||
      (isPreMatch && !isFutureFixture(match.date, ctx.now()))
    ) return null;

    const headers = { "Content-Type": "application/json", "x-api-key": apiKey };
    try {
      const targetSeason = isPreMatch ? seasonStartYear(match.date, match.leagueSlug) : null;
      const listResult = await ctx.http(`${BASE}/list_games`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          league,
          date: day,
          limit: GAMES_PAGE_LIMIT,
          ...(targetSeason ? { season: Number(targetSeason) } : {}),
        }),
        timeoutMs: requestTimeout(ctx),
      });
      if (listResult.status !== "ok") {
        reportHttpFailure(ctx, listResult.status, listResult.httpStatus, "fixture lookup");
        return null;
      }
      logFirstSuccessfulApiPayload(ctx, "list_games", listResult.data);

      const providerGame = resolveStrikerApiGame(listResult.data, match);
      if (!providerGame) {
        ctx.reportFailure?.("provider-no-data");
        ctx.log(`[StrikerAPI] No unique provider fixture matched ${day} ${match.homeTeam} vs ${match.awayTeam}.`);
        return null;
      }

      if (isPreMatch) {
        return await fetchPreMatchAverages(match, providerGame, league, headers, ctx);
      }

      const gameResult = await ctx.http(`${BASE}/get_game`, {
        method: "POST",
        headers,
        body: JSON.stringify({ game_id: providerGame.id, league }),
        timeoutMs: requestTimeout(ctx),
      });
      if (gameResult.status !== "ok") {
        reportHttpFailure(ctx, gameResult.status, gameResult.httpStatus, "boxscore lookup");
        return null;
      }
      logFirstSuccessfulApiPayload(ctx, "get_game", gameResult.data);

      const payload = mapTeamStats(gameResult.data, providerGame.id, match);
      if (!payload) {
        ctx.reportFailure?.("identity-mismatch");
        ctx.log(`[StrikerAPI] Boxscore identity or team mapping failed for provider game ${providerGame.id}.`);
        return null;
      }
      ctx.reportMeasurementBasis?.("match_observation");
      return payload;
    } catch {
      ctx.reportFailure?.("environment-unreachable");
      ctx.log("[StrikerAPI] Provider request failed before a usable match-stat payload was normalized.");
      return null;
    }
  },
};
