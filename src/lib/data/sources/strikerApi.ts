// StrikerAPI match-stat normalizer.
//
// Native REST contract (https://strikerapi.com/docs):
//   POST https://mcp.strikerapi.com/v1/list_games
//   POST https://mcp.strikerapi.com/v1/get_game
// Auth: x-api-key (STRIKER_API_KEY).
//
// The canonical fixture ID is never sent as a StrikerAPI ID. We resolve one
// provider-native game ID by UTC date, mapped competition, and strict ordered
// team identity before requesting the boxscore. Odds in get_game are ignored;
// this handler contributes match statistics only.

import type { SourceContext, SourceHandler } from "./context";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  roundTo,
  teamNamesMatch,
} from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

const BASE = "https://mcp.strikerapi.com/v1";
const MAX_REQUEST_TIMEOUT_MS = 3_000;
const GAMES_PAGE_LIMIT = 50;

/** Read the operator-configured StrikerAPI key without exposing it in diagnostics. */
export function getStrikerApiKey(ctx: SourceContext): string {
  return ctx.env("STRIKER_API_KEY").trim();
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
  xg: ["xg"],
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

function teamName(value: unknown): string | null {
  return asString(asRecord(value)?.name);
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
    const homeName = teamName(row.home);
    const awayName = teamName(row.away);
    const rowDay = utcDay(row.starts_at ?? row.date);
    if (!id || !homeName || !awayName || rowDay !== targetDay) continue;
    if (!teamNamesMatch(homeName, match.homeTeam) || !teamNamesMatch(awayName, match.awayTeam)) continue;
    found.set(id, { id });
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
    const id = asString(row.team_id);
    const homeFlag = typeof row.home === "boolean" ? row.home : null;
    let side: "home" | "away" | null = null;
    if (id && homeId && id === homeId) side = "home";
    else if (id && awayId && id === awayId) side = "away";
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
    const homeValue = numberField(homeRow, keys);
    const awayValue = numberField(awayRow, keys);
    if (homeValue !== null) home[field] = homeValue;
    if (awayValue !== null) away[field] = awayValue;
  }

  // Score is a match observation too; use the game score only when a team-stat
  // row did not carry its own goals value. Zero is a valid observed value.
  const homeGoals = numberField(homeRow, ["goals"]) ?? numberField(asRecord(game.home) ?? {}, ["score"]);
  const awayGoals = numberField(awayRow, ["goals"]) ?? numberField(asRecord(game.away) ?? {}, ["score"]);
  if (homeGoals !== null) home.goals = homeGoals;
  if (awayGoals !== null) away.goals = awayGoals;
  if (homeGoals !== null && awayGoals !== null) {
    home.goalsConceded = awayGoals;
    away.goalsConceded = homeGoals;
    home.cleanSheet = awayGoals === 0;
    away.cleanSheet = homeGoals === 0;
  }

  const homeXg = numberField(homeRow, ["xg"]);
  const awayXg = numberField(awayRow, ["xg"]);
  if (homeXg !== null && awayXg !== null) {
    home.xga = awayXg;
    away.xga = homeXg;
  }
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
    match.state !== "pre" &&
    utcDay(match.date),
  ),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const apiKey = getStrikerApiKey(ctx);
    const league = STRIKERAPI_LEAGUE_BY_SLUG[match.leagueSlug];
    const day = utcDay(match.date);
    if (!apiKey || !league || !day || match.state === "pre") return null;

    const headers = { "Content-Type": "application/json", "x-api-key": apiKey };
    try {
      const listResult = await ctx.http(`${BASE}/list_games`, {
        method: "POST",
        headers,
        body: JSON.stringify({ league, date: day, limit: GAMES_PAGE_LIMIT }),
        timeoutMs: requestTimeout(ctx),
      });
      if (listResult.status !== "ok") {
        reportHttpFailure(ctx, listResult.status, listResult.httpStatus, "fixture lookup");
        return null;
      }

      const providerGame = resolveStrikerApiGame(listResult.data, match);
      if (!providerGame) {
        ctx.reportFailure?.("provider-no-data");
        ctx.log(`[StrikerAPI] No unique provider fixture matched ${day} ${match.homeTeam} vs ${match.awayTeam}.`);
        return null;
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
