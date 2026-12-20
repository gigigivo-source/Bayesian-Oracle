// ĞIGI GIVØ — Stats debug endpoint (Part 6).
//
//   GET /api/stats/{leagueSlug}/{eventId}
//
// Returns the aggregator's current cache state for the match, or triggers a
// fresh multi-source fetch. Essential for validating that REAL data is flowing
// into the prediction and settlement pipelines.
//
// Query params:
//   home / away / date   team names + ISO date — required to run a fresh fetch
//   refresh=1            bypass the cache and force a fresh multi-source walk
//   source=API-Football  prioritize one source for validation (other eligible sources still run)
//   state=pre|in|post   pass the fixture's availability state to source gates
//   debug=1              include the per-source attempt trace + capability matrix
//
// A cache hit is returned instantly (fromCache: true). A cache miss without
// home/away/date returns the capability matrix + a hint (no network).

import { requireAppAuth } from "@/lib/apiAuth";
import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import {
  fetchOracleStats,
  oracleSourceCooldownSnapshot,
  oracleSourcePriority,
  oracleSourceReadiness,
  oracleStatsCacheKey,
  peekOracleStats,
} from "@/lib/data/oracleStatsService";
import { REGISTERED_SOURCES, SOURCE_CAPABILITIES, STAT_SOURCES } from "@/lib/data/sources";
import type { MatchStatsQuery } from "@/lib/data/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface StatsRouteParams {
  slug: string[];
}

function json<T>(body: T, status = 200): Response {
  return Response.json(body, { status });
}

async function handle(params: StatsRouteParams, req: Request): Promise<Response> {
  const [leagueSlug, eventId] = params.slug ?? [];
  if (!leagueSlug || !eventId) {
    return json({
      error: "Expected /api/stats/{leagueSlug}/{eventId}",
      sourceRegistryUrl: "/api/stats/sources",
      capabilities: SOURCE_CAPABILITIES,
      statSources: STAT_SOURCES,
    }, 400);
  }

  const url = new URL(req.url);
  const home = url.searchParams.get("home")?.trim() ?? "";
  const away = url.searchParams.get("away")?.trim() ?? "";
  const date = url.searchParams.get("date")?.trim() ?? "";
  const refresh = url.searchParams.get("refresh") === "1";
  const debug = url.searchParams.get("debug") === "1";
  const source = url.searchParams.get("source")?.trim() ?? "";
  const stateParam = url.searchParams.get("state");
  const state: MatchStatsQuery["state"] = stateParam === "pre" || stateParam === "in" || stateParam === "post"
    ? stateParam
    : undefined;

  // Settle-on-arrival: a `state=post` request means post-match stats are
  // being consumed — schedule an idempotent settle of that match's pending
  // performance rows after the response is sent (never blocks this request).
  if (state === "post") scheduleEnsureSettled(eventId);

  const query = {
    leagueSlug,
    eventId,
    homeTeam: home,
    awayTeam: away,
    date: date || new Date().toISOString().slice(0, 10),
    ...(state ? { state } : {}),
  };
  const priority = source
    ? [source, ...REGISTERED_SOURCES.filter((registered) => registered !== source)]
    : undefined;
  const cacheOptions = priority ? { priority } : {};
  const cacheKey = oracleStatsCacheKey(query, cacheOptions);

  const cached = peekOracleStats(query, cacheOptions);
  if (cached && !refresh) {
    return json({
      cacheKey,
      sourceRegistryUrl: "/api/stats/sources",
      fromCache: true,
      stats: cached.stats,
      source: cached.stats?.metadata.source ?? null,
      fetchedAt: cached.stats?.metadata.fetchedAt ?? new Date().toISOString(),
      fieldSources: cached.fieldSources,
      lifecycle: cached.lifecycle,
      ...(debug ? {
        capabilities: SOURCE_CAPABILITIES,
        sourcePriority: oracleSourcePriority(priority),
        sourceReadiness: oracleSourceReadiness(query, priority),
        cooldowns: oracleSourceCooldownSnapshot(),
      } : {}),
    });
  }

  // Fresh fetch requires team names + date.
  if (!home || !away || !date) {
    return json({
      cacheKey,
      sourceRegistryUrl: "/api/stats/sources",
      fromCache: false,
      stats: null,
      hint: "Cache miss. Provide ?home=&away=&date= (ISO date) to trigger a fresh fetch.",
      capabilities: SOURCE_CAPABILITIES,
      sourcePriority: oracleSourcePriority(priority),
      sourceReadiness: oracleSourceReadiness(query, priority),
      cooldowns: oracleSourceCooldownSnapshot(),
    });
  }

  // The network path is authenticated. Universal Ask schedules eligible
  // source adapters with bounded timeouts: each HTTP request stays under the
  // 3000 ms ceiling, while StrikerAPI and PitchAPI pre-match history fan-outs
  // may take up to 10000 ms in aggregate. Refresh bypasses cache, not access controls.
  // Cache hits above stay public because they are memory reads only.
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const result = await fetchOracleStats(query, { force: refresh, priority });
  const { stats } = result;

  return json({
    cacheKey: result.cacheKey,
    sourceRegistryUrl: "/api/stats/sources",
    fromCache: result.from_cache,
    stats,
    source: stats?.metadata.source ?? null,
    fetchedAt: stats?.metadata.fetchedAt ?? new Date().toISOString(),
    attempts: result.attempts,
    fieldSources: result.fieldSources,
    lifecycle: result.lifecycle,
    requestedFields: result.requested_fields,
    version: result.version,
    initialDeadlineExpired: result.initial_deadline_expired,
    capabilities: SOURCE_CAPABILITIES,
    sourcePriority: oracleSourcePriority(priority),
    sourceReadiness: oracleSourceReadiness(query, priority),
    cooldowns: oracleSourceCooldownSnapshot(),
  });
}

export async function GET(req: Request, ctx: { params: Promise<StatsRouteParams> }) {
  const params = await ctx.params;
  return handle(params, req);
}

export async function POST(req: Request, ctx: { params: Promise<StatsRouteParams> }) {
  const params = await ctx.params;
  return handle(params, req);
}
