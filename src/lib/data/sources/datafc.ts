// ĞIGI GIVØ — datafc (Sofascore scraper) normaliser.
//
// This integration is an optional HTTP sidecar contract, not a direct import
// of a Python package. Configure DATAFCC_ENDPOINT as a JSON endpoint (optionally
// containing an `{eventId}` path placeholder); the sidecar receives the source
// fixture event ID and must return home/away stats or long-form stat rows. The
// package/API that produces that JSON is operator-owned and is not bundled or
// assumed to exist. Without the endpoint this source is unavailable and is
// skipped; data is never fabricated.
//
// Normalisation accepts common home/away fields and a defensive long-form JSON
// representation (`period`, `stat_name`, `home_team_stat`, `away_team_stat`).
// The sidecar must serialize its results to JSON before returning them.

import type { SourceHandler } from "./context";
import { asNumber, asNumberLoose, asRecord, asString, getPath, roundTo, teamNamesMatch } from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatKey } from "../types";

export const DATAFCC_CAPABILITIES: StatKey[] = [
  "goals", "xg", "xgPerShot", "shots", "shotsOnTarget", "corners", "yellowCards", "redCards",
  "fouls", "possession", "passes", "saves", "throwIns", "offsides", "dribbling",
  "aerialBattlesWon", "interceptions",
];

/** Column aliases → canonical field (normalised keys). */
const FIELD_ALIASES: Record<string, StatKey> = {
  goals: "goals",
  xg: "xg",
  homexg: "xg",
  awayxg: "xg",
  expectedgoals: "xg",
  shots: "shots",
  totalshots: "shots",
  shotsontarget: "shotsOnTarget",
  corners: "corners",
  cornerkicks: "corners",
  yellowcards: "yellowCards",
  redcards: "redCards",
  cards: "yellowCards",
  fouls: "fouls",
  foulscommitted: "fouls",
  possession: "possession",
  ballpossession: "possession",
  passes: "passes",
  totalpasses: "passes",
  saves: "saves",
  goalkeepersaves: "saves",
  throwins: "throwIns",
  offsides: "offsides",
  dribbles: "dribbling",
  successfuldribbles: "dribbling",
  aerials: "aerialBattlesWon",
  aerialbattleswon: "aerialBattlesWon",
  interceptions: "interceptions",
};

const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function extractStats(node: unknown, out: PartialTeamStats, depth = 0): void {
  if (depth > 6 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) extractStats(item, out, depth + 1);
    return;
  }
  const rec = asRecord(node);
  if (!rec) return;
  for (const [key, value] of Object.entries(rec)) {
    const field = FIELD_ALIASES[normKey(key)];
    if (field) {
      const n = asNumberLoose(value);
      if (n !== null && out[field] === undefined) out[field] = n;
      continue;
    }
    if (typeof value === "object" && value !== null) extractStats(value, out, depth + 1);
  }
}

/**
 * Pure normaliser for a datafc payload. Accepts the common shapes:
 *   { home: {...}, away: {...} }  or  { home_stats, away_stats }
 *   or  { home_team: { stats: {...} }, away_team: { stats: {...} } }
 */
export function normaliseDatafc(payload: unknown, homeName: string, awayName: string): SourcePayload {
  const root = asRecord(payload) ?? {};
  const body = asRecord(root.data) ?? root;
  const homeRaw =
    body.home ?? body.home_stats ?? body.home_team ?? getPath(body, "home.stats") ??
    root.home ?? root.home_stats ?? root.home_team ?? getPath(payload, "home.stats") ?? {};
  const awayRaw =
    body.away ?? body.away_stats ?? body.away_team ?? getPath(body, "away.stats") ??
    root.away ?? root.away_stats ?? root.away_team ?? getPath(payload, "away.stats") ?? {};

  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  extractStats(homeRaw, home);
  extractStats(awayRaw, away);

  // datafc.match_stats_data returns a long-form table (one row per stat) with
  // `period`, `stat_name`, `home_team_stat`, and `away_team_stat` columns. Sidecar
  // adapters commonly serialize that DataFrame as either a bare array or
  // `{ data: [...] }`; use only the ALL-period row so half-time rows are never
  // mistaken for full-match totals.
  const tableRows = Array.isArray(payload)
    ? payload
    : Array.isArray(root.data)
      ? root.data
      : Array.isArray(root.rows)
        ? root.rows
        : Array.isArray(root.stats)
          ? root.stats
          : [];
  for (const rawRow of tableRows) {
    const row = asRecord(rawRow);
    if (!row) continue;
    const period = asString(row.period);
    if (period && normKey(period) !== "all") continue;
    const label = asString(row.stat_name ?? row.statName ?? row.displayName ?? row.name ?? row.type);
    const field = label ? FIELD_ALIASES[normKey(label)] : undefined;
    if (!field) continue;
    const homeValue = asNumberLoose(row.home_team_stat ?? row.homeTeamStat ?? row.home);
    const awayValue = asNumberLoose(row.away_team_stat ?? row.awayTeamStat ?? row.away);
    if (homeValue !== null && home[field] === undefined) home[field] = homeValue;
    if (awayValue !== null && away[field] === undefined) away[field] = awayValue;
  }

  // datafc returns home_xg / away_xg as top-level keys in some versions.
  const hxg = asNumber(body.home_xg ?? body.homeXg ?? root.home_xg ?? root.homeXg);
  const axg = asNumber(body.away_xg ?? body.awayXg ?? root.away_xg ?? root.awayXg);
  if (hxg !== null && home.xg == null) home.xg = hxg;
  if (axg !== null && away.xg == null) away.xg = axg;

  // xG per shot, when both are present (including top-level xG variants).
  if (home.xg != null && home.shots != null && home.shots > 0) {
    home.xgPerShot = roundTo(home.xg / home.shots, 3);
  }
  if (away.xg != null && away.shots != null && away.shots > 0) {
    away.xgPerShot = roundTo(away.xg / away.shots, 3);
  }

  // Verify the payload is actually for this fixture (best-effort).
  const firstRow = asRecord(tableRows[0]);
  const homeTitle = asString(
    getPath(homeRaw, "name") ?? body.home_name ?? body.homeName ?? body.home_team_name ??
    root.home_name ?? root.homeName ?? root.home_team_name ?? firstRow?.home_team ?? firstRow?.homeTeam,
  );
  const awayTitle = asString(
    getPath(awayRaw, "name") ?? body.away_name ?? body.awayName ?? body.away_team_name ??
    root.away_name ?? root.awayName ?? root.away_team_name ?? firstRow?.away_team ?? firstRow?.awayTeam,
  );
  if (homeTitle && awayTitle && !(teamNamesMatch(homeTitle, homeName) && teamNamesMatch(awayTitle, awayName))) {
    return { home: {}, away: {} };
  }

  const hasAny =
    Object.values(home).some((v) => v !== null) ||
    Object.values(away).some((v) => v !== null);
  return hasAny ? { home, away } : { home: {}, away: {} };
}

export const datafcSource: SourceHandler = {
  name: "datafc",
  capabilities: DATAFCC_CAPABILITIES,

  available: (_match, ctx) => ctx.env("DATAFCC_ENDPOINT").length > 0,

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const endpoint = ctx.env("DATAFCC_ENDPOINT");
    if (!endpoint) return null;
    const url = endpoint.includes("{eventId}")
      ? endpoint.replace("{eventId}", encodeURIComponent(match.eventId))
      : `${endpoint}${endpoint.includes("?") ? "&" : "?"}eventId=${encodeURIComponent(match.eventId)}`;
    const res = await ctx.http(url, { timeoutMs: ctx.timeoutMs });
    if (res.status !== "ok") return null;
    const payload = normaliseDatafc(res.data, match.homeTeam, match.awayTeam);
    const hasAny =
      Object.values(payload.home).some((v) => v !== null) ||
      Object.values(payload.away).some((v) => v !== null);
    return hasAny ? payload : null;
  },
};
