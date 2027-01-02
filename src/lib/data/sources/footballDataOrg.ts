// Football-Data.org v4 free-tier results normaliser.
//
// Public endpoint family:
//   GET /v4/competitions/{code}/matches?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD
// Auth: X-Auth-Token (FOOTBALL_DATA_KEY; a free account token is required).
//
// The free tier supplies results and standings, not xG or shot maps. This
// source therefore contributes only verified finished-match goals, goals
// conceded, and clean sheets. It never fills xG/xGA/shots with proxies.
//
// The free tier is limited to 10 requests/minute. We share each competition/day
// response across fixture lookups, coalesce concurrent requests, keep a short
// cache, and decline rather than retry when the local request budget is spent.

import { diagnosticCacheMap, isDiagnosticReadOnly } from "../../diagnosticReadOnly";
import type { HttpResult } from "../http";
import type { SourceContext, SourceHandler } from "./context";
import { asArray, asNumber, asRecord, asString, teamNamesMatch } from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

const BASE = "https://api.football-data.org/v4";
const REQUEST_GAP_MS = 6_000;
const MAX_REQUESTS_PER_MINUTE = 9;
const REQUEST_WINDOW_MS = 60_000;
const RESPONSE_CACHE_TTL_MS = 15 * 60_000;
const NEGATIVE_CACHE_TTL_MS = 60_000;

/** Competition codes currently exposed by the free-tier endpoint. */
export const FOOTBALL_DATA_ORG_COMPETITIONS: Readonly<Record<string, string>> = {
  "eng.1": "PL",
  "esp.1": "PD",
  "ger.1": "BL1",
  "ita.1": "SA",
  "fra.1": "FL1",
  "ned.1": "DED",
  "por.1": "PPL",
  "eng.2": "ELC",
  "bra.1": "BSA",
  "uefa.champions": "CL",
  "uefa.europa": "EL",
  "uefa.euro": "EC",
  "fifa.world": "WC",
};

export const FOOTBALL_DATA_ORG_CAPABILITIES: StatField[] = ["goals", "goalsConceded", "cleanSheet"];

interface FdMatchRow {
  id?: unknown;
  utcDate?: unknown;
  status?: unknown;
  homeTeam?: unknown;
  awayTeam?: unknown;
  score?: unknown;
}

interface ResponseCacheEntry {
  at: number;
  result: HttpResult;
}

const responseCache = diagnosticCacheMap<string, ResponseCacheEntry>();
const pendingResponses = diagnosticCacheMap<string, Promise<HttpResult>>();
const requestTimesByToken = diagnosticCacheMap<string, number[]>();
const lastRequestAtByToken = diagnosticCacheMap<string, number>();

function endpointKey(competition: string, day: string): string {
  return `${competition}|${day}`;
}

/** Reset module-level caches/limiter for isolated tests. */
export function resetFootballDataOrgStateForTests(): void {
  responseCache.clear();
  pendingResponses.clear();
  requestTimesByToken.clear();
  lastRequestAtByToken.clear();
}

function cloneResult(result: HttpResult): HttpResult {
  return result.status === "ok" ? { ...result, data: result.data } : { ...result };
}

function ttlFor(result: HttpResult): number {
  return result.status === "ok" ? RESPONSE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
}

function cachedResponse(key: string, now: number): HttpResult | null {
  const cached = responseCache.get(key);
  if (!cached) return null;
  if (now - cached.at >= ttlFor(cached.result)) {
    responseCache.delete(key);
    return null;
  }
  return cloneResult(cached.result);
}

function consumeRequestBudget(token: string, now: number): boolean {
  if (isDiagnosticReadOnly()) return true;
  const recent = (requestTimesByToken.get(token) ?? []).filter((at) => now - at < REQUEST_WINDOW_MS);
  const last = lastRequestAtByToken.get(token);
  if (recent.length >= MAX_REQUESTS_PER_MINUTE || (last !== undefined && now - last < REQUEST_GAP_MS)) {
    requestTimesByToken.set(token, recent);
    return false;
  }
  recent.push(now);
  requestTimesByToken.set(token, recent);
  lastRequestAtByToken.set(token, now);
  return true;
}

async function fetchCompetitionDay(
  ctx: SourceContext,
  competition: string,
  day: string,
  token: string,
): Promise<HttpResult> {
  const key = endpointKey(competition, day);
  const now = ctx.now();
  const cached = isDiagnosticReadOnly() ? null : cachedResponse(key, now);
  if (cached) return cached;
  const pending = isDiagnosticReadOnly() ? undefined : pendingResponses.get(key);
  if (pending) return pending;
  if (!consumeRequestBudget(token, now)) {
    return { status: "rate-limited", httpStatus: 429 };
  }

  const params = new URLSearchParams({ dateFrom: day, dateTo: day });
  const url = `${BASE}/competitions/${encodeURIComponent(competition)}/matches?${params.toString()}`;
  const request = ctx.http(url, {
    headers: { "X-Auth-Token": token },
    timeoutMs: ctx.timeoutMs,
  });
  pendingResponses.set(key, request);
  try {
    const result = await request;
    if (result.status === "ok" || result.status === "not-found" || result.status === "empty") {
      responseCache.set(key, { at: ctx.now(), result: cloneResult(result) });
    }
    return result;
  } finally {
    pendingResponses.delete(key);
  }
}

function parseFinishedResult(payload: unknown, match: MatchStatsQuery): SourcePayload | null {
  const root = asRecord(payload);
  const rows = asArray(root?.matches)
    .map(asRecord)
    .filter((row): row is Record<string, unknown> => row !== null) as FdMatchRow[];
  const candidates = rows.filter((row) => {
    const homeTeam = asString(asRecord(row.homeTeam)?.name);
    const awayTeam = asString(asRecord(row.awayTeam)?.name);
    const date = asString(row.utcDate);
    return Boolean(
      homeTeam && awayTeam && date && date.slice(0, 10) === match.date.slice(0, 10) &&
      teamNamesMatch(homeTeam, match.homeTeam) && teamNamesMatch(awayTeam, match.awayTeam),
    );
  });
  if (candidates.length !== 1) return null;

  const row = candidates[0];
  if (asString(row.status) !== "FINISHED") return null;
  const score = asRecord(row.score);
  const fullTime = asRecord(score?.fullTime);
  const homeGoals = parseNonNegativeIntegerScore(fullTime?.home);
  const awayGoals = parseNonNegativeIntegerScore(fullTime?.away);
  if (homeGoals === null || awayGoals === null) return null;

  const home: PartialTeamStats = {
    goals: homeGoals,
    goalsConceded: awayGoals,
    cleanSheet: awayGoals === 0,
  };
  const away: PartialTeamStats = {
    goals: awayGoals,
    goalsConceded: homeGoals,
    cleanSheet: homeGoals === 0,
  };
  return { home, away };
}

export const footballDataOrgSource: SourceHandler = {
  name: "Football-Data.org",
  capabilities: FOOTBALL_DATA_ORG_CAPABILITIES,

  available: (match, ctx) => Boolean(
    ctx.env("FOOTBALL_DATA_KEY") && FOOTBALL_DATA_ORG_COMPETITIONS[match.leagueSlug],
  ),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const competition = FOOTBALL_DATA_ORG_COMPETITIONS[match.leagueSlug];
    const token = ctx.env("FOOTBALL_DATA_KEY");
    if (!competition || !token) return null;

    const day = match.date.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || match.state === "pre") return null;

    const response = await fetchCompetitionDay(ctx, competition, day, token);
    if (response.status === "rate-limited") {
      ctx.reportRateLimit?.("Football-Data.org free-tier quota (10 requests/minute)");
      ctx.log("[Football-Data.org] Request budget exhausted; no retry issued.");
      return null;
    }
    if (response.status === "http-error" && (response.httpStatus === 401 || response.httpStatus === 403)) {
      ctx.reportFailure?.("environment-unreachable");
      ctx.log(`[Football-Data.org] HTTP ${response.httpStatus} — token rejected or competition unavailable on this free tier.`);
      return null;
    }
    if (response.status !== "ok") {
      ctx.log(`[Football-Data.org] ${competition} results request failed (${response.status}).`);
      return null;
    }

    const parsed = parseFinishedResult(response.data, match);
    if (parsed) ctx.reportMeasurementBasis?.("match_observation");
    return parsed;
  },
};
