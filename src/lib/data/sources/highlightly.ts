// ĞIGI GIVØ — Highlightly match-statistics normaliser.
//
// Native API contract (https://highlightly.net/football-api/documentation/):
//   1. GET https://soccer.highlightly.net/matches?date=...&homeTeamName=...&awayTeamName=...
//   2. Strictly match the fixture and use Highlightly's numeric match ID.
//   3. GET https://soccer.highlightly.net/statistics/{matchId}
// Authentication is `x-rapidapi-key`; ESPN/API-Football event IDs are never
// sent as Highlightly IDs. Match statistics are not queried for pre-match rows.

import type { SourceHandler } from "./context";
import {
  asArray,
  asNumberLoose,
  asRecord,
  asString,
  roundTo,
  teamNamesMatch,
} from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatKey } from "../types";

const BASE = "https://soccer.highlightly.net";
const LOOKUP_LIMIT = 100;

export const HIGHLIGHTLY_CAPABILITIES: StatKey[] = [
  "goals", "xg", "xgPerShot", "shots", "shotsOnTarget", "possession",
];

const FIELD_ALIASES: Record<string, StatKey> = {
  xg: "xg",
  expectedgoals: "xg",
  expectedgoalsxg: "xg",
  shots: "shots",
  totalshots: "shots",
  totalshotattempts: "shots",
  shotsontarget: "shotsOnTarget",
  possession: "possession",
  ballpossession: "possession",
  goals: "goals",
  score: "goals",
};

const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function matchRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  return asArray(root?.data ?? root?.matches ?? root?.response);
}

function rowTeamName(value: unknown): string | null {
  if (typeof value === "string") return asString(value);
  const record = asRecord(value);
  return asString(record?.name) ?? asString(record?.title);
}

function rowTeamId(value: unknown): string | null {
  return asString(asRecord(value)?.id);
}

interface HighlightlyMatch {
  id: string;
  homeTeamId: string | null;
  awayTeamId: string | null;
}

function findHighlightlyMatch(payload: unknown, match: MatchStatsQuery): HighlightlyMatch | null {
  const targetDay = match.date.slice(0, 10);
  const found: HighlightlyMatch[] = [];
  for (const raw of matchRows(payload)) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = asString(row.id);
    const homeTeam = row.homeTeam ?? row.home_team ?? row.home;
    const awayTeam = row.awayTeam ?? row.away_team ?? row.away;
    const homeName = rowTeamName(homeTeam);
    const awayName = rowTeamName(awayTeam);
    const date = asString(row.date ?? row.kickoffAt);
    if (!id || !homeName || !awayName || !date || date.slice(0, 10) !== targetDay) continue;
    if (!teamNamesMatch(homeName, match.homeTeam) || !teamNamesMatch(awayName, match.awayTeam)) continue;
    found.push({ id, homeTeamId: rowTeamId(homeTeam), awayTeamId: rowTeamId(awayTeam) });
  }
  const unique = [...new Map(found.map((candidate) => [candidate.id, candidate])).values()];
  return unique.length === 1 ? unique[0] : null;
}

function statTeams(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];
  const rows = root.data ?? root.statistics ?? root.response ?? root.teams;
  if (Array.isArray(rows)) return rows;
  return [];
}

function parseTeamStats(node: unknown): { name: string | null; id: string | null; stats: Partial<Record<StatKey, number>> } {
  const row = asRecord(node) ?? {};
  const team = row.team ?? row;
  const teamRecord = asRecord(team);
  const stats: Partial<Record<StatKey, number>> = {};
  const values = asArray(row.statistics ?? row.stats);
  for (const rawStat of values) {
    const stat = asRecord(rawStat);
    if (!stat) continue;
    const label = asString(stat.displayName ?? stat.name ?? stat.type);
    const field = label ? FIELD_ALIASES[normKey(label)] : undefined;
    if (!field) continue;
    const value = asNumberLoose(stat.value ?? stat.displayValue);
    if (value !== null && stats[field] === undefined) stats[field] = value;
  }
  return {
    name: asString(teamRecord?.name) ?? asString(teamRecord?.title),
    id: asString(teamRecord?.id),
    stats,
  };
}

/** Parse the provider's team-array response and map each team by identity. */
export function normaliseHighlightlyStats(payload: unknown, match: MatchStatsQuery): SourcePayload {
  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  for (const raw of statTeams(payload)) {
    const parsed = parseTeamStats(raw);
    let side: "home" | "away" | null = null;
    if (parsed.name && teamNamesMatch(parsed.name, match.homeTeam)) side = "home";
    else if (parsed.name && teamNamesMatch(parsed.name, match.awayTeam)) side = "away";
    if (!side) continue;
    const out = side === "home" ? home : away;
    for (const key of Object.keys(parsed.stats) as StatKey[]) {
      const value = parsed.stats[key];
      if (value !== undefined && out[key] === undefined) out[key] = value;
    }
  }

  // Older sidecar/test shapes can still be normalized, but only when they
  // label both sides so values cannot silently be assigned to the wrong team.
  if (!Object.keys(home).length && !Object.keys(away).length) {
    const root = asRecord(payload);
    const body = asRecord(root?.data) ?? root;
    const homeNode = asRecord(body?.home ?? body?.home_team);
    const awayNode = asRecord(body?.away ?? body?.away_team);
    const homeLabel = asString(homeNode?.name ?? body?.home_name);
    const awayLabel = asString(awayNode?.name ?? body?.away_name);
    if (homeLabel && awayLabel) {
      const direct = teamNamesMatch(homeLabel, match.homeTeam) && teamNamesMatch(awayLabel, match.awayTeam);
      const reversed = teamNamesMatch(homeLabel, match.awayTeam) && teamNamesMatch(awayLabel, match.homeTeam);
      if (direct || reversed) {
        const first: PartialTeamStats = {};
        const second: PartialTeamStats = {};
        const extract = (node: unknown, out: PartialTeamStats) => {
          const record = asRecord(node) ?? {};
          for (const [key, value] of Object.entries(record)) {
            const field = FIELD_ALIASES[normKey(key)];
            const number = field ? asNumberLoose(value) : null;
            if (field && number !== null && out[field] === undefined) out[field] = number;
          }
        };
        extract(homeNode, first);
        extract(awayNode, second);
        Object.assign(direct ? home : away, first);
        Object.assign(direct ? away : home, second);
      }
    }
  }

  if (home.xg != null && home.shots != null && home.shots > 0) {
    home.xgPerShot = roundTo(home.xg / home.shots, 3);
  }
  if (away.xg != null && away.shots != null && away.shots > 0) {
    away.xgPerShot = roundTo(away.xg / away.shots, 3);
  }

  const hasAny = Object.values(home).some((value) => value !== null) ||
    Object.values(away).some((value) => value !== null);
  return hasAny ? { home, away } : { home: {}, away: {} };
}

function reportFailure(
  status: string,
  httpStatus: number | null,
  ctx: Parameters<SourceHandler["fetch"]>[1],
  endpoint: string,
): void {
  if (status === "network-error") {
    ctx.log("[Highlightly] Host unreachable — check network allowlist for soccer.highlightly.net.");
  } else if (status === "timeout") {
    ctx.log(`[Highlightly] ${endpoint} timed out after ${ctx.timeoutMs}ms — check egress latency for soccer.highlightly.net.`);
  } else if (status === "rate-limited") {
    ctx.reportRateLimit?.("Highlightly HTTP 429");
    ctx.log(`[Highlightly] ${endpoint} HTTP 429 — quota/rate limit; source cooldown armed.`);
  } else if (status === "http-error" && (httpStatus === 401 || httpStatus === 403)) {
    ctx.log(`[Highlightly] HTTP ${httpStatus} — HIGHLIGHTLY_KEY was rejected or lacks this endpoint's plan access; check the key and subscription.`);
  } else {
    ctx.log(`[Highlightly] ${endpoint} request failed (${status}${httpStatus === null ? "" : ` ${httpStatus}`} ).`);
  }
}

export const highlightlySource: SourceHandler = {
  name: "Highlightly",
  capabilities: HIGHLIGHTLY_CAPABILITIES,

  available: (match, ctx) => ctx.env("HIGHLIGHTLY_KEY").length > 0 && match.state !== "pre",

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const key = ctx.env("HIGHLIGHTLY_KEY");
    if (!key) return null;
    if (match.state === "pre") {
      ctx.log("[Highlightly] Match statistics are unavailable before kickoff — skipping fixture.");
      return null;
    }

    const params = new URLSearchParams({
      date: match.date.slice(0, 10),
      homeTeamName: match.homeTeam,
      awayTeamName: match.awayTeam,
      limit: String(LOOKUP_LIMIT),
    });
    const lookupUrl = `${BASE}/matches?${params.toString()}`;
    const headers = { "x-rapidapi-key": key, Accept: "application/json" };
    const lookup = await ctx.http(lookupUrl, { headers, timeoutMs: ctx.timeoutMs });
    if (lookup.status !== "ok") {
      reportFailure(lookup.status, "httpStatus" in lookup ? lookup.httpStatus : null, ctx, "fixture lookup");
      return null;
    }

    const fixture = findHighlightlyMatch(lookup.data, match);
    if (!fixture) {
      ctx.log(`[Highlightly] No unique Highlightly fixture matched ${match.date.slice(0, 10)} ${match.homeTeam} vs ${match.awayTeam}.`);
      return null;
    }

    const statsUrl = `${BASE}/statistics/${encodeURIComponent(fixture.id)}`;
    const result = await ctx.http(statsUrl, { headers, timeoutMs: ctx.timeoutMs });
    if (result.status !== "ok") {
      reportFailure(result.status, "httpStatus" in result ? result.httpStatus : null, ctx, "statistics lookup");
      return null;
    }

    const payload = normaliseHighlightlyStats(result.data, match);
    const hasAny = Object.values(payload.home).some((value) => value !== null) ||
      Object.values(payload.away).some((value) => value !== null);
    if (!hasAny) return null;

    ctx.log(`[Highlightly] Used statistics for ${match.homeTeam} vs ${match.awayTeam} (Highlightly match ${fixture.id}).`);
    return payload;
  },
};
