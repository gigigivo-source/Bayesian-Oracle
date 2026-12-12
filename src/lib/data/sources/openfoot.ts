// ĞIGI GIVØ — OpenFootAPI xG source (optional, additive).
//
// OpenFootAPI has its own match IDs; an ESPN/API-Football event ID is never a
// valid substitute. Resolve the fixture through GET /v1/matches?date=YYYY-MM-DD,
// then request GET /v1/matches/{openfootMatchId}/xg. The shot-map endpoint
// requires a Developer-or-higher key and only works after kickoff. Its `shots`
// array is the provider's reported shot set; xG is supplied as team totals.
// See https://openfootapi.com/docs.

import type { SourceHandler } from "./context";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  roundTo,
  teamNamesMatch,
} from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

const BASE = "https://openfootapi.com/v1";

export const OPENFOOT_CAPABILITIES: StatField[] = ["xg", "xgPerShot", "shots", "shotsOnTarget"];

function recordId(value: unknown): string | null {
  const record = asRecord(value);
  return asString(record?.id);
}

function teamNameOf(value: unknown): string | null {
  if (typeof value === "string") return asString(value);
  const record = asRecord(value);
  return asString(record?.name) ?? asString(record?.title);
}

function responseMatches(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const root = asRecord(data);
  const rows = root?.data ?? root?.matches ?? root?.response;
  if (Array.isArray(rows)) return rows;
  const envelope = asRecord(rows);
  return asArray(envelope?.data ?? envelope?.matches ?? envelope?.response);
}

interface OpenFootMatch {
  id: string;
  homeTeamId: string | null;
  awayTeamId: string | null;
}

function findOpenFootMatch(data: unknown, match: MatchStatsQuery): OpenFootMatch | null {
  const targetDay = match.date.slice(0, 10);
  const matches: OpenFootMatch[] = [];
  for (const raw of responseMatches(data)) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.id);
    const home = row.homeTeam ?? row.home;
    const away = row.awayTeam ?? row.away;
    const homeName = teamNameOf(home);
    const awayName = teamNameOf(away);
    if (!id || !homeName || !awayName) continue;
    const kickoff = asString(row.kickoffAt ?? row.date ?? row.datetime);
    if (kickoff && kickoff.slice(0, 10) !== targetDay) continue;
    if (!teamNamesMatch(homeName, match.homeTeam) || !teamNamesMatch(awayName, match.awayTeam)) continue;
    matches.push({ id, homeTeamId: recordId(home), awayTeamId: recordId(away) });
  }

  const unique = [...new Map(matches.map((candidate) => [candidate.id, candidate])).values()];
  return unique.length === 1 ? unique[0] : null;
}

function normalizedSide(
  value: unknown,
  match: MatchStatsQuery,
  fixtureHomeId: string | null,
  fixtureAwayId: string | null,
  providerSidesReversed: boolean,
): "home" | "away" | null {
  const record = asRecord(value);
  const id = asString(record?.id ?? value);
  if (id && fixtureHomeId && id === fixtureHomeId) return "home";
  if (id && fixtureAwayId && id === fixtureAwayId) return "away";

  const text = teamNameOf(value) ?? asString(value);
  if (!text) return null;
  const key = text.toLowerCase().replace(/[^a-z]/g, "");
  if (teamNamesMatch(text, match.homeTeam)) return "home";
  if (teamNamesMatch(text, match.awayTeam)) return "away";
  if (["h", "home", "hometeam"].includes(key)) return providerSidesReversed ? "away" : "home";
  if (["a", "away", "awayteam"].includes(key)) return providerSidesReversed ? "home" : "away";
  return null;
}

interface ShotStats {
  homeShots: number | null;
  awayShots: number | null;
  homeSot: number | null;
  awaySot: number | null;
}

function shotStatsOf(
  input: unknown,
  match: MatchStatsQuery,
  fixtureHomeId: string | null,
  fixtureAwayId: string | null,
  providerSidesReversed: boolean,
): ShotStats {
  const shotEnvelope = asRecord(input);
  const rows = asArray(Array.isArray(input) ? input : shotEnvelope?.data ?? shotEnvelope?.shots);
  let homeShots = 0;
  let awayShots = 0;
  let homeSot = 0;
  let awaySot = 0;
  let hasHome = false;
  let hasAway = false;

  for (const raw of rows) {
    const shot = asRecord(raw);
    if (!shot) continue;
    const sideValue =
      shot.side ?? shot.h_a ?? shot.homeAway ?? shot.home_away ??
      shot.teamId ?? shot.team_id ?? shot.team;
    const side = normalizedSide(sideValue, match, fixtureHomeId, fixtureAwayId, providerSidesReversed);
    if (side === "home") {
      homeShots++;
      hasHome = true;
    } else if (side === "away") {
      awayShots++;
      hasAway = true;
    } else {
      continue;
    }

    const result = (asString(shot.result ?? shot.outcome) ?? "").toLowerCase().replace(/[^a-z]/g, "");
    const onTarget = result === "goal" || result === "savedshot" || shot.onTarget === true;
    if (onTarget && side === "home") homeSot++;
    if (onTarget && side === "away") awaySot++;
  }

  return {
    homeShots: hasHome ? homeShots : null,
    awayShots: hasAway ? awayShots : null,
    homeSot: hasHome ? homeSot : null,
    awaySot: hasAway ? awaySot : null,
  };
}

function expectedGoalsOf(node: unknown): number | null {
  const rec = asRecord(node);
  if (!rec) return asNumber(node);
  for (const key of ["xg", "xG", "homeXG", "awayXG", "expectedGoals", "expected_goals", "expGoals"]) {
    const value = asNumber(rec[key]);
    if (value !== null) return value;
  }
  return null;
}

function reportProviderFailure(
  status: string,
  httpStatus: number | null,
  ctx: Parameters<SourceHandler["fetch"]>[1],
  endpoint: string,
): void {
  if (status === "network-error") {
    ctx.log(`[OpenFootAPI] ${endpoint} host unreachable — check egress for openfootapi.com.`);
  } else if (status === "timeout") {
    ctx.log(`[OpenFootAPI] ${endpoint} timed out — check egress latency for openfootapi.com.`);
  } else if (status === "rate-limited") {
    ctx.reportRateLimit?.("OpenFootAPI HTTP 429");
    ctx.log(`[OpenFootAPI] ${endpoint} HTTP 429 — quota/rate limit; source cooldown armed.`);
  } else if (status === "http-error" && (httpStatus === 401 || httpStatus === 403)) {
    ctx.log(`[OpenFootAPI] ${endpoint} HTTP ${httpStatus} — check OPENFOOT_API_KEY and Developer-tier xG access.`);
  } else if (status === "not-found") {
    ctx.log(`[OpenFootAPI] ${endpoint} returned 404 — no published xG shot map for this match (or provider ID not found).`);
  } else {
    ctx.log(`[OpenFootAPI] ${endpoint} request failed (${status}${httpStatus === null ? "" : ` ${httpStatus}`}).`);
  }
}

export const openfootSource: SourceHandler = {
  name: "OpenFootAPI",
  capabilities: OPENFOOT_CAPABILITIES,

  // OpenFootAPI rejects xG requests before kickoff. Do not make a request for
  // pre-match fixtures or claim shot-map values as a pre-match prediction.
  available: (match: MatchStatsQuery, ctx) =>
    ctx.env("OPENFOOT_API_KEY").length > 0 && (match.state === "in" || match.state === "post"),

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const apiKey = ctx.env("OPENFOOT_API_KEY");
    if (!apiKey) return null;
    if (match.state !== "in" && match.state !== "post") {
      ctx.log("[OpenFootAPI] xG is only available after kickoff — skipping this fixture state.");
      return null;
    }

    const headers = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
    const namespacedId = match.eventId.match(/^openfoot:(.+)$/i)?.[1] ?? null;
    let matchId = namespacedId;
    let providerHomeId: string | null = null;
    let providerAwayId: string | null = null;

    if (!matchId) {
      const lookupUrl = `${BASE}/matches?date=${encodeURIComponent(match.date.slice(0, 10))}`;
      const lookup = await ctx.http(lookupUrl, { headers, timeoutMs: ctx.timeoutMs });
      if (lookup.status !== "ok") {
        reportProviderFailure(lookup.status, "httpStatus" in lookup ? lookup.httpStatus : null, ctx, "fixture lookup");
        return null;
      }
      const fixture = findOpenFootMatch(lookup.data, match);
      if (!fixture) {
        ctx.log(`[OpenFootAPI] No unique provider fixture matched ${match.date.slice(0, 10)} ${match.homeTeam} vs ${match.awayTeam}.`);
        return null;
      }
      matchId = fixture.id;
      providerHomeId = fixture.homeTeamId;
      providerAwayId = fixture.awayTeamId;
    }

    const url = `${BASE}/matches/${encodeURIComponent(matchId)}/xg`;
    const res = await ctx.http(url, {
      headers,
      timeoutMs: Math.min(ctx.timeoutMs, 15_000),
    });
    if (res.status !== "ok") {
      reportProviderFailure(res.status, "httpStatus" in res ? res.httpStatus : null, ctx, "xG lookup");
      return null;
    }

    const root = asRecord(res.data);
    if (!root) return null;
    const body = asRecord(root.data) ?? asRecord(root.match) ?? root;

    const homeNode: unknown = body.homeStats ?? body.home_stats ?? body.home;
    const awayNode: unknown = body.awayStats ?? body.away_stats ?? body.away;
    let homeXg: number | null = expectedGoalsOf(homeNode) ?? asNumber(body.homeXG ?? body.homeXg ?? body.home_xg);
    let awayXg: number | null = expectedGoalsOf(awayNode) ?? asNumber(body.awayXG ?? body.awayXg ?? body.away_xg);
    let explicitHomeShots: number | null = asNumber(asRecord(homeNode)?.shots ?? body.homeShots ?? body.home_shots);
    let explicitAwayShots: number | null = asNumber(asRecord(awayNode)?.shots ?? body.awayShots ?? body.away_shots);
    let explicitHomeSot: number | null = asNumber(asRecord(homeNode)?.shotsOnTarget ?? body.homeShotsOnTarget ?? body.home_shots_on_target);
    let explicitAwaySot: number | null = asNumber(asRecord(awayNode)?.shotsOnTarget ?? body.awayShotsOnTarget ?? body.away_shots_on_target);

    const teams = asArray(body.teams);
    const homeTeam = body.homeTeam ?? body.home_team ?? teams[0] ?? asRecord(homeNode)?.team ?? homeNode;
    const awayTeam = body.awayTeam ?? body.away_team ?? teams[1] ?? asRecord(awayNode)?.team ?? awayNode;
    const responseHomeName = teamNameOf(homeTeam);
    const responseAwayName = teamNameOf(awayTeam);
    let providerSidesReversed = false;
    if (responseHomeName && responseAwayName) {
      const direct = teamNamesMatch(responseHomeName, match.homeTeam) && teamNamesMatch(responseAwayName, match.awayTeam);
      const reversed = teamNamesMatch(responseHomeName, match.awayTeam) && teamNamesMatch(responseAwayName, match.homeTeam);
      if (!direct && !reversed) return null;
      if (reversed) {
        providerSidesReversed = true;
        [homeXg, awayXg] = [awayXg, homeXg];
        [explicitHomeShots, explicitAwayShots] = [explicitAwayShots, explicitHomeShots];
        [explicitHomeSot, explicitAwaySot] = [explicitAwaySot, explicitHomeSot];
        providerHomeId = recordId(awayTeam);
        providerAwayId = recordId(homeTeam);
      } else {
        providerHomeId = recordId(homeTeam) ?? providerHomeId;
        providerAwayId = recordId(awayTeam) ?? providerAwayId;
      }
    }

    // OpenFoot's documented xG shape has team totals and a shot array. Count
    // shots from rows only when their team can be attributed unambiguously.
    const shots = shotStatsOf(
      body.shots ?? root.shots,
      match,
      providerHomeId,
      providerAwayId,
      providerSidesReversed,
    );
    const homeShots = explicitHomeShots ?? shots.homeShots;
    const awayShots = explicitAwayShots ?? shots.awayShots;
    const homeSot = explicitHomeSot ?? shots.homeSot;
    const awaySot = explicitAwaySot ?? shots.awaySot;

    if (homeXg === null && awayXg === null && homeShots === null && awayShots === null) return null;

    const home: PartialTeamStats = {};
    const away: PartialTeamStats = {};
    if (homeXg !== null) home.xg = homeXg;
    if (awayXg !== null) away.xg = awayXg;
    if (homeShots !== null) home.shots = homeShots;
    if (awayShots !== null) away.shots = awayShots;
    if (homeSot !== null) home.shotsOnTarget = homeSot;
    if (awaySot !== null) away.shotsOnTarget = awaySot;

    if (homeXg !== null && homeShots !== null && homeShots > 0) {
      home.xgPerShot = roundTo(homeXg / homeShots, 3);
    }
    if (awayXg !== null && awayShots !== null && awayShots > 0) {
      away.xgPerShot = roundTo(awayXg / awayShots, 3);
    }

    ctx.log(`[OpenFootAPI] Used reported xG/shot-map fields for ${match.homeTeam} vs ${match.awayTeam} (OpenFoot match ${matchId}).`);
    return { home, away };
  },
};
