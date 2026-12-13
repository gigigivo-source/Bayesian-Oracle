// PitchAPI team match-stat normalizer.
//
// Native REST contract (https://pitchapi.dev/docs):
//   GET /v1/date/{date}?status=played
//   GET /v1/matches/{providerMatchId}/stats
// Auth: X-API-KEY (PITCHAPI_API_KEY).
//
// The canonical fixture ID is never used as a PitchAPI match ID. We resolve a
// unique ordered home/away fixture for the UTC date, then verify the returned
// match ID and team names before mapping the full-match period. Display strings
// are parsed only for recognized stat keys/titles; half-period totals are not
// mistaken for full-match observations.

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
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

const BASE = "https://api.pitchapi.dev/v1";
const MAX_REQUEST_TIMEOUT_MS = 3_000;

type NumericStatField = Exclude<keyof PartialTeamStats, "cleanSheet">;

export const PITCHAPI_CAPABILITIES: StatField[] = [
  "goals",
  "goalsConceded",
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

function normalizedKey(value: unknown): string {
  const text = asString(value);
  return text ? text.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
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

function nonNegativeNumber(value: unknown): number | null {
  const parsed = asNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function parseStatValue(value: unknown, formatType: unknown, field: NumericStatField): number | null {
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
  return nonNegativeNumber(match[key]);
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
    ctx.env("PITCHAPI_API_KEY") &&
    match.state !== "pre" &&
    utcDay(match.date),
  ),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const apiKey = ctx.env("PITCHAPI_API_KEY");
    const day = utcDay(match.date);
    if (!apiKey || !day || match.state === "pre") return null;

    const headers = { "X-API-KEY": apiKey };
    try {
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

      const statsUrl = `${BASE}/matches/${encodeURIComponent(providerMatch.id)}/stats`;
      const statsResult = await ctx.http(statsUrl, {
        headers,
        timeoutMs: requestTimeout(ctx),
      });
      if (statsResult.status !== "ok") {
        reportHttpFailure(ctx, statsResult.status, statsResult.httpStatus, "match-stat lookup");
        return null;
      }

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
