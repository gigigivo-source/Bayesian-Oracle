// PitchAPI team match-stat normalizer.
//
// Native REST contract (https://pitchapi.dev/docs):
//   GET /v1/date/{date}?status=played
//   GET /v1/matches/{providerMatchId}/stats
// Auth: X-API-KEY (PITCH_API_KEY).
//
// The canonical fixture ID is never used as a PitchAPI match ID. We resolve a
// unique ordered home/away fixture for the UTC date, then verify the returned
// match ID and team names before mapping the full-match period. Display strings
// are parsed only for recognized stat keys/titles; half-period totals are not
// mistaken for full-match observations.

import type { HttpResult } from "../http";
import type { SourceContext, SourceHandler } from "./context";
import {
  asArray,
  asNumber,
  asNumberLoose,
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

const BASE = "https://api.pitchapi.dev/v1";
const MAX_REQUEST_TIMEOUT_MS = 3_000;
const HISTORICAL_STATS_CONCURRENCY = 4;
const LEAGUE_MATCH_CACHE_TTL_MS = 10 * 60_000;
const MATCH_STATS_CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_PITCHAPI_CACHE_ENTRIES = 500;

type NumericStatField = Exclude<keyof PartialTeamStats, "cleanSheet">;

export const PITCHAPI_CAPABILITIES: StatField[] = [
  "goals",
  "goalsConceded",
  "avgCornersPerGame",
  "cleanSheet",
  "xg",
  "xga",
  "xgPerShot",
  "shots",
  "shotsOnTarget",
  "shotsOffTarget",
  "blockedShots",
  "corners",
  "goalKicks",
  "throwIns",
  "freeKicks",
  "penalties",
  "yellowCards",
  "redCards",
  "fouls",
  "offsides",
  "possession",
  "passes",
  "passAccuracy",
  "saves",
  "dribbling",
  "aerialBattlesWon",
  "interceptions",
  "tackles",
  "clearances",
];

const FIELD_BY_LABEL: Readonly<Record<string, NumericStatField>> = {
  goals: "goals",
  score: "goals",
  expectedgoals: "xg",
  expectedgoalsxg: "xg",
  teamxg: "xg",
  xg: "xg",
  expectedgoalsagainst: "xga",
  xga: "xga",
  shots: "shots",
  totalshots: "shots",
  totalshotattempts: "shots",
  shotsontarget: "shotsOnTarget",
  shotsongoal: "shotsOnTarget",
  shotsontargetgoal: "shotsOnTarget",
  shotsofftarget: "shotsOffTarget",
  shotsoffgoal: "shotsOffTarget",
  blockedshots: "blockedShots",
  corners: "corners",
  cornerkicks: "corners",
  woncorners: "corners",
  goalkicks: "goalKicks",
  throwins: "throwIns",
  freekicks: "freeKicks",
  penalties: "penalties",
  penaltykicks: "penalties",
  penaltyattempts: "penalties",
  yellowcards: "yellowCards",
  yellowcard: "yellowCards",
  redcards: "redCards",
  redcard: "redCards",
  fouls: "fouls",
  foulscommitted: "fouls",
  offsides: "offsides",
  possession: "possession",
  ballpossession: "possession",
  possessionpercentage: "possession",
  passes: "passes",
  totalpasses: "passes",
  passaccuracy: "passAccuracy",
  passingaccuracy: "passAccuracy",
  accuratepassespercentage: "passAccuracy",
  saves: "saves",
  goalkeepersaves: "saves",
  successfuldribbles: "dribbling",
  dribblescompleted: "dribbling",
  aerialswon: "aerialBattlesWon",
  aerialbattleswon: "aerialBattlesWon",
  interceptions: "interceptions",
  tackles: "tackles",
  wontackles: "tackles",
  clearances: "clearances",
};

interface ResolvedMatch {
  id: string;
}

interface ResolvedPitchApiFixture extends ResolvedMatch {
  leagueId: string;
  season: string | null;
  homeTeamId: string;
  awayTeamId: string;
  homeName: string;
  awayName: string;
  kickoffMs: number;
}

interface TimedPayload {
  payload: unknown;
  expiresAt: number;
}

const leagueMatchCache = new Map<string, TimedPayload>();
const matchStatsCache = new Map<string, TimedPayload>();

/** Clear provider subrequest caches between deterministic adapter tests. */
export function clearPitchApiCachesForTests(): void {
  leagueMatchCache.clear();
  matchStatsCache.clear();
}

function normalizedKey(value: unknown): string {
  const text = asString(value);
  return text ? text.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

const UPCOMING_FIXTURE_STATUSES = new Set([
  "scheduled", "upcoming", "notstarted", "notplayed", "notfinished", "pre", "prematch", "pending",
]);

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

function rowTeamName(value: unknown): string | null {
  const record = asRecord(value);
  return asString(record?.name) ?? asString(record?.title);
}

function matchRows(payload: unknown): { body: Record<string, unknown> | null; rows: unknown[] } {
  if (Array.isArray(payload)) return { body: {}, rows: payload };
  const root = asRecord(payload);
  if (Array.isArray(root?.data)) return { body: root, rows: root.data };
  const body = dataBody(payload);
  return { body, rows: asArray(body?.matches ?? body?.fixtures) };
}

/** Resolve a PitchAPI-native ID only when date and ordered team identity are unique. */
export function resolvePitchApiMatch(
  payload: unknown,
  match: MatchStatsQuery,
): ResolvedMatch | null {
  const targetDay = utcDay(match.date);
  const { body, rows } = matchRows(payload);
  if (!targetDay || !body) return null;
  const envelopeDay = body.date == null ? targetDay : utcDay(body.date);
  if (envelopeDay !== targetDay) return null;

  const found = new Map<string, ResolvedMatch>();
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.id ?? row.match_id);
    const homeName = rowTeamName(row.home_team ?? row.homeTeam ?? row.home);
    const awayName = rowTeamName(row.away_team ?? row.awayTeam ?? row.away);
    const rowDay = utcDay(row.time_utc ?? row.date ?? body.date ?? targetDay);
    const status = normalizedKey(row.status);
    if (
      !id || !homeName || !awayName || rowDay !== targetDay ||
      status === "notstarted" || status === "scheduled" || status === "upcoming"
    ) continue;
    if (!teamNamesMatch(homeName, match.homeTeam) || !teamNamesMatch(awayName, match.awayTeam)) continue;
    found.set(id, { id });
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

/** Resolve the target fixture plus its league/team IDs for point-in-time averages. */
export function resolvePitchApiFixtureForAverage(
  payload: unknown,
  match: MatchStatsQuery,
): ResolvedPitchApiFixture | null {
  const targetDay = utcDay(match.date);
  const { body, rows } = matchRows(payload);
  if (!targetDay || !body) return null;
  const envelopeDay = body.date == null ? targetDay : utcDay(body.date);
  if (envelopeDay !== targetDay) return null;

  const expectedKickoffMs = utcTimestampMs(match.date);
  if (expectedKickoffMs === null) return null;
  const found = new Map<string, ResolvedPitchApiFixture>();
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.id ?? row.match_id);
    const homeNode = asRecord(row.home_team ?? row.homeTeam ?? row.home);
    const awayNode = asRecord(row.away_team ?? row.awayTeam ?? row.away);
    const homeName = rowTeamName(homeNode);
    const awayName = rowTeamName(awayNode);
    const rowDay = utcDay(row.time_utc ?? row.date ?? body.date ?? targetDay);
    const kickoffMs = utcTimestampMs(row.time_utc);
    const status = normalizedKey(row.status);
    const leagueNode = asRecord(row.league) ?? asRecord(body.league);
    const leagueId = asString(leagueNode?.id ?? row.league_id);
    const homeTeamId = asString(homeNode?.id ?? homeNode?.team_id);
    const awayTeamId = asString(awayNode?.id ?? awayNode?.team_id);
    if (
      !id || !homeName || !awayName || rowDay !== targetDay || kickoffMs !== expectedKickoffMs ||
      !UPCOMING_FIXTURE_STATUSES.has(status) ||
      !leagueId || !homeTeamId || !awayTeamId ||
      !teamNamesMatch(homeName, match.homeTeam) ||
      !teamNamesMatch(awayName, match.awayTeam)
    ) continue;
    found.set(id, {
      id,
      leagueId,
      season: asString(leagueNode?.season),
      homeTeamId,
      awayTeamId,
      homeName,
      awayName,
      kickoffMs,
    });
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

function nonNegativeNumber(value: unknown): number | null {
  const parsed = asNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function parseStatValue(value: unknown, formatType: unknown, field: NumericStatField): number | null {
  if (field === "goals") return parseNonNegativeIntegerScore(value);
  if (field === "possession") {
    const text = asString(value);
    if (text) {
      const percentage = text.match(/(\d+(?:[.,]\d+)?)\s*%/);
      if (percentage) {
        const parsed = Number(percentage[1].replace(",", "."));
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      }
    }
  }

  if (normalizedKey(formatType) === "integerwithpercentage") {
    return nonNegativeNumber(asNumberLoose(value));
  }
  return nonNegativeNumber(value);
}

function isFullMatchPeriod(value: unknown): boolean {
  const period = normalizedKey(value);
  return new Set([
    "match",
    "full",
    "fullmatch",
    "fulltime",
    "fulltime90",
    "total",
    "all",
    "ft",
  ]).has(period);
}

function parseFullMatchStatsBoth(period: unknown): { home: PartialTeamStats; away: PartialTeamStats } {
  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  const groupRows = asArray(asRecord(period)?.groups);
  const xgParts: {
    openPlay?: { home: number; away: number };
    setPlay?: { home: number; away: number };
  } = {};

  for (const rawGroup of groupRows) {
    const group = asRecord(rawGroup);
    if (!group) continue;
    const groupName = normalizedKey(group.group_name);
    const isXgGroup = ["xg", "expectedgoals", "expectedgoalsxg"].includes(groupName);
    for (const rawItem of asArray(group.items)) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const key = normalizedKey(item.key);
      const title = normalizedKey(item.title);
      const field = FIELD_BY_LABEL[key] ?? FIELD_BY_LABEL[title];
      if (field) {
        const homeValue = parseStatValue(item.home, item.format_type, field);
        const awayValue = parseStatValue(item.away, item.format_type, field);
        if (homeValue !== null && home[field] === undefined) home[field] = homeValue;
        if (awayValue !== null && away[field] === undefined) away[field] = awayValue;
      }

      if (isXgGroup) {
        const descriptor = `${key}${title}`;
        const part = descriptor.includes("openplay")
          ? "openPlay"
          : descriptor.includes("setplay")
            ? "setPlay"
            : null;
        if (part) {
          const homeValue = parseStatValue(item.home, item.format_type, "xg");
          const awayValue = parseStatValue(item.away, item.format_type, "xg");
          if (homeValue !== null && awayValue !== null) {
            xgParts[part] = { home: homeValue, away: awayValue };
          }
        }
      }
    }
  }

  if (xgParts.openPlay && xgParts.setPlay) {
    if (home.xg === undefined) {
      home.xg = roundTo(xgParts.openPlay.home + xgParts.setPlay.home, 3);
    }
    if (away.xg === undefined) {
      away.xg = roundTo(xgParts.openPlay.away + xgParts.setPlay.away, 3);
    }
  }
  return { home, away };
}

function scoreValue(match: Record<string, unknown>, key: string): number | null {
  return parseNonNegativeIntegerScore(match[key]);
}

function mapPitchApiStats(
  payload: unknown,
  expectedMatchId: string,
  fixture: Record<string, unknown>,
  match: MatchStatsQuery,
): SourcePayload | null {
  const body = dataBody(payload);
  if (!body || asString(body.match_id) !== expectedMatchId) return null;

  const homeTeam = rowTeamName(body.home_team);
  const awayTeam = rowTeamName(body.away_team);
  if (
    !homeTeam || !awayTeam ||
    !teamNamesMatch(homeTeam, match.homeTeam) ||
    !teamNamesMatch(awayTeam, match.awayTeam)
  ) return null;

  const periods = asArray(body.periods);
  const fullPeriods = periods.filter((period) => isFullMatchPeriod(asRecord(period)?.period));
  if (fullPeriods.length > 1) return null;
  const fullStats = fullPeriods.length === 1
    ? parseFullMatchStatsBoth(fullPeriods[0])
    : { home: {} as PartialTeamStats, away: {} as PartialTeamStats };

  const home = fullStats.home;
  const away = fullStats.away;
  const status = normalizedKey(fixture.status);
  const scoreAllowed = !["notstarted", "scheduled", "upcoming"].includes(status);
  const homeScore = scoreAllowed ? scoreValue(fixture, "score_home") : null;
  const awayScore = scoreAllowed ? scoreValue(fixture, "score_away") : null;
  const homeGoals = homeScore ?? (typeof home.goals === "number" ? home.goals : null);
  const awayGoals = awayScore ?? (typeof away.goals === "number" ? away.goals : null);
  if (homeGoals !== null) home.goals = homeGoals;
  if (awayGoals !== null) away.goals = awayGoals;
  if (homeGoals !== null && awayGoals !== null) {
    home.goalsConceded = awayGoals;
    away.goalsConceded = homeGoals;
    home.cleanSheet = awayGoals === 0;
    away.cleanSheet = homeGoals === 0;
  }

  if (typeof home.xg === "number" && typeof away.xga !== "number") away.xga = home.xg;
  if (typeof away.xg === "number" && typeof home.xga !== "number") home.xga = away.xg;
  if (typeof home.xg === "number" && typeof home.shots === "number" && home.shots > 0) {
    home.xgPerShot = roundTo(home.xg / home.shots, 3);
  }
  if (typeof away.xg === "number" && typeof away.shots === "number" && away.shots > 0) {
    away.xgPerShot = roundTo(away.xg / away.shots, 3);
  }

  const hasAny = Object.values(home).some((value) => value !== null) ||
    Object.values(away).some((value) => value !== null);
  return hasAny ? { home, away } : null;
}

function readTimedPayload(cache: Map<string, TimedPayload>, key: string): unknown | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return structuredClone(entry.payload);
}

function writeTimedPayload(
  cache: Map<string, TimedPayload>,
  key: string,
  payload: unknown,
  ttlMs: number,
): void {
  cache.set(key, { payload: structuredClone(payload), expiresAt: Date.now() + ttlMs });
  while (cache.size > MAX_PITCHAPI_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

async function getLeagueMatches(
  leagueId: string,
  season: string | null,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<HttpResult> {
  const cacheKey = `${leagueId}:${season ?? "current"}`;
  const cached = readTimedPayload(leagueMatchCache, cacheKey);
  if (cached !== undefined) return { status: "ok", data: cached, httpStatus: 200 };
  const url = new URL(`${BASE}/leagues/${encodeURIComponent(leagueId)}/matches`);
  url.searchParams.set("status", "all");
  if (season) url.searchParams.set("season", season);
  const result = await ctx.http(url.toString(), {
    headers,
    timeoutMs: requestTimeout(ctx),
  });
  if (result.status === "ok") {
    writeTimedPayload(leagueMatchCache, cacheKey, result.data, LEAGUE_MATCH_CACHE_TTL_MS);
  }
  return result;
}

async function getMatchStats(
  matchId: string,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<HttpResult> {
  const cached = readTimedPayload(matchStatsCache, matchId);
  if (cached !== undefined) return { status: "ok", data: cached, httpStatus: 200 };
  const result = await ctx.http(`${BASE}/matches/${encodeURIComponent(matchId)}/stats`, {
    headers,
    timeoutMs: requestTimeout(ctx),
  });
  if (result.status === "ok") {
    writeTimedPayload(matchStatsCache, matchId, result.data, MATCH_STATS_CACHE_TTL_MS);
  }
  return result;
}

function leagueMatchRows(payload: unknown): { season: string | null; rows: Record<string, unknown>[] } {
  const body = dataBody(payload);
  const league = asRecord(body?.league);
  return {
    season: asString(league?.season),
    rows: asArray(body?.matches).map(asRecord).filter((row): row is Record<string, unknown> => row !== null),
  };
}

function completedMatchScore(row: Record<string, unknown>, side: "home" | "away"): number | null {
  const team = asRecord(row[`${side}_team`] ?? row[`${side}Team`] ?? row[side]);
  const score = asRecord(row.score);
  return parseNonNegativeIntegerScore(row[`score_${side}`] ?? row[`${side}_score`] ??
    team?.score ?? team?.goals ?? score?.[side]);
}

function isCompletedMatch(row: Record<string, unknown>): boolean {
  const status = normalizedKey(row.status);
  const completedStatuses = new Set([
    "played", "finished", "completed", "complete", "fulltime", "ft", "final", "aet",
    "afterextratime", "finishedafterextratime", "afterpenalties", "finishedafterpenalties",
    "penaltiesfinished", "pens",
  ]);
  return completedStatuses.has(status) &&
    completedMatchScore(row, "home") !== null &&
    completedMatchScore(row, "away") !== null;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return roundTo(values.reduce((sum, value) => sum + value, 0) / values.length, 3);
}

async function mapWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      await worker(values[index], index);
    }
  }));
}

async function fetchSeasonToDateAverages(
  match: MatchStatsQuery,
  target: ResolvedPitchApiFixture,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<SourcePayload | null> {
  const leagueResult = await getLeagueMatches(target.leagueId, target.season, headers, ctx);
  if (leagueResult.status !== "ok") {
    reportHttpFailure(ctx, leagueResult.status, leagueResult.httpStatus, "season fixture lookup");
    return null;
  }

  const { season, rows } = leagueMatchRows(leagueResult.data);
  const availableBeforeMs = Math.min(target.kickoffMs, ctx.now());
  if (!Number.isFinite(availableBeforeMs) || availableBeforeMs >= target.kickoffMs) {
    ctx.reportFailure?.("provider-no-data");
    return null;
  }
  const targetRows = rows.filter((row) => asString(row.id ?? row.match_id) === target.id);
  const seasonTarget = targetRows.length === 1 ? targetRows[0] : null;
  const seasonTargetHome = seasonTarget && asRecord(seasonTarget.home_team);
  const seasonTargetAway = seasonTarget && asRecord(seasonTarget.away_team);
  const seasonTargetKickoff = seasonTarget && utcTimestampMs(seasonTarget.time_utc);
  if (
    !season || (target.season !== null && target.season !== season) || !seasonTarget ||
    !UPCOMING_FIXTURE_STATUSES.has(normalizedKey(seasonTarget.status)) ||
    asString(seasonTargetHome?.id) !== target.homeTeamId ||
    asString(seasonTargetAway?.id) !== target.awayTeamId ||
    seasonTargetKickoff !== target.kickoffMs ||
    !teamNamesMatch(rowTeamName(seasonTargetHome), match.homeTeam) ||
    !teamNamesMatch(rowTeamName(seasonTargetAway), match.awayTeam)
  ) {
    ctx.reportFailure?.("identity-mismatch");
    ctx.log("[PitchAPI] The target fixture was not uniquely verified inside the selected league season; season averages were skipped.");
    return null;
  }

  const previousMatchesById = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = asString(row.id ?? row.match_id);
    const home = asRecord(row.home_team);
    const away = asRecord(row.away_team);
    const homeId = asString(home?.id);
    const awayId = asString(away?.id);
    const homeName = rowTeamName(home);
    const awayName = rowTeamName(away);
    const kickoff = utcTimestampMs(row.time_utc);
    const rowSeason = asString(asRecord(row.league)?.season ?? row.season);
    const involvesTargetHome = homeId === target.homeTeamId
      ? teamNamesMatch(homeName, match.homeTeam)
      : awayId === target.homeTeamId && teamNamesMatch(awayName, match.homeTeam);
    const involvesTargetAway = homeId === target.awayTeamId
      ? teamNamesMatch(homeName, match.awayTeam)
      : awayId === target.awayTeamId && teamNamesMatch(awayName, match.awayTeam);
    if (
      !id || id === target.id || !homeId || !awayId || !homeName || !awayName ||
      kickoff === null || kickoff >= availableBeforeMs ||
      (rowSeason !== null && rowSeason !== season) || !isCompletedMatch(row) ||
      (!involvesTargetHome && !involvesTargetAway)
    ) continue;
    previousMatchesById.set(id, row);
  }
  const previousMatches = [...previousMatchesById.values()];
  if (previousMatches.length === 0) {
    ctx.reportFailure?.("provider-no-data");
    ctx.log(`[PitchAPI] No completed team fixtures were available before ${new Date(target.kickoffMs).toISOString()} in season ${season}.`);
    return null;
  }

  const homeGoals: number[] = [];
  const homeGoalsConceded: number[] = [];
  const awayGoals: number[] = [];
  const awayGoalsConceded: number[] = [];
  const homeXg: number[] = [];
  const homeXga: number[] = [];
  const awayXg: number[] = [];
  const awayXga: number[] = [];
  const homeCorners: number[] = [];
  const awayCorners: number[] = [];
  const hasUsableStat = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;

  // Fixture scores are already verified as completed-match observations and
  // can be averaged independently of the per-match stats endpoint.
  for (const fixture of previousMatches) {
    const previousHomeId = asString(asRecord(fixture.home_team)?.id);
    const previousAwayId = asString(asRecord(fixture.away_team)?.id);
    const matchHomeGoals = completedMatchScore(fixture, "home");
    const matchAwayGoals = completedMatchScore(fixture, "away");
    if (matchHomeGoals === null || matchAwayGoals === null) continue;

    if (previousHomeId === target.homeTeamId) {
      homeGoals.push(matchHomeGoals);
      homeGoalsConceded.push(matchAwayGoals);
    } else if (previousAwayId === target.homeTeamId) {
      homeGoals.push(matchAwayGoals);
      homeGoalsConceded.push(matchHomeGoals);
    }
    if (previousHomeId === target.awayTeamId) {
      awayGoals.push(matchHomeGoals);
      awayGoalsConceded.push(matchAwayGoals);
    } else if (previousAwayId === target.awayTeamId) {
      awayGoals.push(matchAwayGoals);
      awayGoalsConceded.push(matchHomeGoals);
    }
  }

  let usableXgMatchCount = 0;
  let stopOnRateLimit = false;

  await mapWithConcurrency(previousMatches, HISTORICAL_STATS_CONCURRENCY, async (fixture) => {
    if (stopOnRateLimit) return;
    const id = asString(fixture.id ?? fixture.match_id);
    const homeNode = asRecord(fixture.home_team);
    const awayNode = asRecord(fixture.away_team);
    const homeName = rowTeamName(homeNode);
    const awayName = rowTeamName(awayNode);
    const kickoff = asString(fixture.time_utc);
    if (!id || !homeName || !awayName || !kickoff) return;

    const statsResult = await getMatchStats(id, headers, ctx);
    if (statsResult.status !== "ok") {
      reportHttpFailure(ctx, statsResult.status, statsResult.httpStatus, `historical match ${id} statistics`);
      if (statsResult.status === "rate-limited") stopOnRateLimit = true;
      return;
    }

    const historicalQuery: MatchStatsQuery = {
      leagueSlug: match.leagueSlug,
      eventId: `pitch:${id}`,
      homeTeam: homeName,
      awayTeam: awayName,
      date: kickoff,
      state: "post",
    };
    const stats = mapPitchApiStats(statsResult.data, id, fixture, historicalQuery);
    const matchHomeXg = stats?.home.xg;
    const matchAwayXg = stats?.away.xg;
    const matchHomeCorners = stats?.home.corners;
    const matchAwayCorners = stats?.away.corners;
    const previousHomeId = asString(homeNode?.id);
    const previousAwayId = asString(awayNode?.id);
    if (hasUsableStat(matchHomeXg) || hasUsableStat(matchAwayXg)) usableXgMatchCount++;

    if (previousHomeId === target.homeTeamId) {
      if (hasUsableStat(matchHomeXg)) homeXg.push(matchHomeXg);
      if (hasUsableStat(matchAwayXg)) homeXga.push(matchAwayXg);
      if (hasUsableStat(matchHomeCorners)) homeCorners.push(matchHomeCorners);
    } else if (previousAwayId === target.homeTeamId) {
      if (hasUsableStat(matchAwayXg)) homeXg.push(matchAwayXg);
      if (hasUsableStat(matchHomeXg)) homeXga.push(matchHomeXg);
      if (hasUsableStat(matchAwayCorners)) homeCorners.push(matchAwayCorners);
    }
    if (previousHomeId === target.awayTeamId) {
      if (hasUsableStat(matchHomeXg)) awayXg.push(matchHomeXg);
      if (hasUsableStat(matchAwayXg)) awayXga.push(matchAwayXg);
      if (hasUsableStat(matchHomeCorners)) awayCorners.push(matchHomeCorners);
    } else if (previousAwayId === target.awayTeamId) {
      if (hasUsableStat(matchAwayXg)) awayXg.push(matchAwayXg);
      if (hasUsableStat(matchHomeXg)) awayXga.push(matchHomeXg);
      if (hasUsableStat(matchAwayCorners)) awayCorners.push(matchAwayCorners);
    }
  });

  const payload: SourcePayload = { home: {}, away: {} };
  const sampleSizes: StatsFieldSampleSizes = { home: {}, away: {} };
  const homeGoalsAverage = mean(homeGoals);
  const homeGoalsConcededAverage = mean(homeGoalsConceded);
  const awayGoalsAverage = mean(awayGoals);
  const awayGoalsConcededAverage = mean(awayGoalsConceded);
  const homeXgAverage = mean(homeXg);
  const homeXgaAverage = mean(homeXga);
  const awayXgAverage = mean(awayXg);
  const awayXgaAverage = mean(awayXga);
  const homeCornersAverage = mean(homeCorners);
  const awayCornersAverage = mean(awayCorners);
  if (homeGoalsAverage !== null) payload.home.goals = homeGoalsAverage;
  if (homeGoalsConcededAverage !== null) payload.home.goalsConceded = homeGoalsConcededAverage;
  if (awayGoalsAverage !== null) payload.away.goals = awayGoalsAverage;
  if (awayGoalsConcededAverage !== null) payload.away.goalsConceded = awayGoalsConcededAverage;
  if (homeXgAverage !== null) payload.home.xg = homeXgAverage;
  if (homeXgaAverage !== null) payload.home.xga = homeXgaAverage;
  if (awayXgAverage !== null) payload.away.xg = awayXgAverage;
  if (awayXgaAverage !== null) payload.away.xga = awayXgaAverage;
  if (homeCornersAverage !== null) payload.home.avgCornersPerGame = homeCornersAverage;
  if (awayCornersAverage !== null) payload.away.avgCornersPerGame = awayCornersAverage;

  if (homeGoals.length > 0) sampleSizes.home.goals = homeGoals.length;
  if (homeGoalsConceded.length > 0) sampleSizes.home.goalsConceded = homeGoalsConceded.length;
  if (awayGoals.length > 0) sampleSizes.away.goals = awayGoals.length;
  if (awayGoalsConceded.length > 0) sampleSizes.away.goalsConceded = awayGoalsConceded.length;
  if (homeXg.length > 0) sampleSizes.home.xg = homeXg.length;
  if (homeXga.length > 0) sampleSizes.home.xga = homeXga.length;
  if (awayXg.length > 0) sampleSizes.away.xg = awayXg.length;
  if (awayXga.length > 0) sampleSizes.away.xga = awayXga.length;
  if (homeCorners.length > 0) sampleSizes.home.avgCornersPerGame = homeCorners.length;
  if (awayCorners.length > 0) sampleSizes.away.avgCornersPerGame = awayCorners.length;

  const hasAnyAverage = homeGoalsAverage !== null || homeGoalsConcededAverage !== null ||
    awayGoalsAverage !== null || awayGoalsConcededAverage !== null ||
    homeXgAverage !== null || homeXgaAverage !== null ||
    awayXgAverage !== null || awayXgaAverage !== null ||
    homeCornersAverage !== null || awayCornersAverage !== null;
  if (!hasAnyAverage) {
    ctx.reportFailure?.("provider-no-data");
    ctx.log(`[PitchAPI] No usable goals, xG/xGA, or corner averages were available from ${previousMatches.length} completed pre-kickoff fixtures in season ${season}.`);
    return null;
  }

  ctx.reportMeasurementBasis?.("season_average");
  ctx.reportFieldSampleSizes?.(sampleSizes);
  ctx.log(
    `[PitchAPI] Pre-match season averages for ${season}: ${usableXgMatchCount}/${previousMatches.length} prior fixtures had at least one usable xG value; ` +
    `samples home goals scored/conceded=${homeGoals.length}/${homeGoalsConceded.length}, ` +
    `away goals scored/conceded=${awayGoals.length}/${awayGoalsConceded.length}; ` +
    `xG/xGA=${homeXg.length}/${homeXga.length} home, ${awayXg.length}/${awayXga.length} away; ` +
    `corners=${homeCorners.length} home, ${awayCorners.length} away.`,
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
    ctx.reportRateLimit?.(`PitchAPI HTTP ${httpStatus}`);
  } else if (status === "timeout") {
    ctx.reportFailure?.("timeout");
  } else if (status === "not-found" || status === "empty") {
    ctx.reportFailure?.("provider-no-data");
  } else {
    ctx.reportFailure?.("environment-unreachable");
  }
  ctx.log(`[PitchAPI] ${stage} request failed (${status}${httpStatus ? ` ${httpStatus}` : ""}).`);
}

export const pitchApiSource: SourceHandler = {
  name: "PitchAPI",
  capabilities: PITCHAPI_CAPABILITIES,

  available: (match, ctx) => Boolean(
    ctx.env("PITCH_API_KEY") &&
    utcDay(match.date) &&
    (match.state !== "pre" || isFutureFixture(match.date, ctx.now())),
  ),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const apiKey = ctx.env("PITCH_API_KEY");
    const day = utcDay(match.date);
    if (!apiKey || !day) return null;

    const headers = { "X-API-KEY": apiKey };
    try {
      if (match.state === "pre") {
        if (!isFutureFixture(match.date, ctx.now())) return null;
        const preMatchDateUrl = new URL(`${BASE}/date/${encodeURIComponent(day)}`);
        preMatchDateUrl.searchParams.set("status", "all");
        const preMatchDateResult = await ctx.http(preMatchDateUrl.toString(), {
          headers,
          timeoutMs: requestTimeout(ctx),
        });
        if (preMatchDateResult.status !== "ok") {
          reportHttpFailure(ctx, preMatchDateResult.status, preMatchDateResult.httpStatus, "pre-match fixture lookup");
          return null;
        }
        const target = resolvePitchApiFixtureForAverage(preMatchDateResult.data, match);
        if (!target) {
          ctx.reportFailure?.("provider-no-data");
          ctx.log(`[PitchAPI] No unique upcoming/played fixture with league and team IDs matched ${day} ${match.homeTeam} vs ${match.awayTeam}.`);
          return null;
        }
        return await fetchSeasonToDateAverages(match, target, headers, ctx);
      }

      const dateUrl = new URL(`${BASE}/date/${encodeURIComponent(day)}`);
      dateUrl.searchParams.set("status", "played");
      const dateResult = await ctx.http(dateUrl.toString(), {
        headers,
        timeoutMs: requestTimeout(ctx),
      });
      if (dateResult.status !== "ok") {
        reportHttpFailure(ctx, dateResult.status, dateResult.httpStatus, "fixture lookup");
        return null;
      }

      const providerMatch = resolvePitchApiMatch(dateResult.data, match);
      if (!providerMatch) {
        ctx.reportFailure?.("provider-no-data");
        ctx.log(`[PitchAPI] No unique played fixture matched ${day} ${match.homeTeam} vs ${match.awayTeam}.`);
        return null;
      }

      const statsResult = await getMatchStats(providerMatch.id, headers, ctx);
      if (statsResult.status !== "ok") {
        reportHttpFailure(ctx, statsResult.status, statsResult.httpStatus, "match-stat lookup");
        return null;
      }

      const rawResponseObject = asRecord(statsResult.data);
      const rawResponseKeys = rawResponseObject ? Object.keys(rawResponseObject).sort() : [];
      const dataPayloadObject = asRecord(rawResponseObject?.data);
      const dataPayloadKeys = dataPayloadObject ? Object.keys(dataPayloadObject).sort() : [];
      ctx.log(
        `[PitchAPI] Match-stat raw response top-level keys: ${rawResponseKeys.join(", ") || "(none)"}` +
        (dataPayloadObject
          ? `; data payload top-level keys: ${dataPayloadKeys.join(", ") || "(none)"}`
          : "") +
        ".",
      );

      const fixture = matchRows(dateResult.data).rows
        .map(asRecord)
        .find((row) => asString(row?.id ?? row?.match_id) === providerMatch.id);
      if (!fixture) {
        ctx.reportFailure?.("provider-no-data");
        return null;
      }

      const payload = mapPitchApiStats(statsResult.data, providerMatch.id, fixture, match);
      if (!payload) {
        ctx.reportFailure?.("identity-mismatch");
        ctx.log(`[PitchAPI] Match-stat identity or full-match payload validation failed for ${providerMatch.id}.`);
        return null;
      }

      ctx.reportMeasurementBasis?.("match_observation");
      return payload;
    } catch {
      ctx.reportFailure?.("environment-unreachable");
      ctx.log("[PitchAPI] Provider request failed before a usable match-stat payload was normalized.");
      return null;
    }
  },
};
