// ĞIGI GIVØ — Understat normaliser (scraped xG for the Big 5 leagues).
//
// Endpoints:
//   · https://understat.com/league/{League}/{season}  — season schedule
//   · https://understat.com/match/{understatMatchId}  — match page
//
// Match pages embed the shot-by-shot xG timeline as `shotsData`; league pages
// embed season fixtures/results as `datesData`. Pre-match requests derive only
// team goals/xG/xGA averages from completed rows before kickoff (never the
// target match's shots or xG). Completed-match requests retain event xG/shots.
//
// ─── Match id resolution ────────────────────────────────────────────────────
// Understat uses its OWN numeric match ids; ESPN event ids do not exist there.
// The match id is resolved via the match-page URL pattern:
//   1. fetch the league schedule page for the season (date → season year)
//   2. find the row whose team pair fuzzy-matches homeTeam/awayTeam AND whose
//      DD.MM.YY date matches the query date
//   3. extract the /match/{id} link
// Only Big-5 league matches are queried (Understat only covers them). A
// `understat:{id}` namespaced event id bypasses the lookup.

import type { SourceHandler } from "./context";
import { reportSourceHttpFailure } from "./httpDiagnostics";
import {
  asArray, asBoolean, asNumber, asRecord, asString, namesMatch, normalizeName, roundTo, teamNamesMatch,
} from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatKey } from "../types";

const BASE = "https://understat.com";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

export const UNDERSTAT_CAPABILITIES: StatKey[] = ["goals", "xg", "xga", "xgPerShot", "shots"];

/** ESPN slug → Understat league slug (Big 5 only). */
export const UNDERSTAT_LEAGUE_SLUGS: Readonly<Record<string, string>> = {
  "eng.1": "EPL",
  "esp.1": "La_liga",
  "ger.1": "Bundesliga",
  "ita.1": "Serie_A",
  "fra.1": "Ligue_1",
};

/**
 * Understat short names → normalised full names. Understat labels teams
 * "Man City", "Wolves", "Spurs", "Villa", which the generic namesMatch does
 * not bridge to "Manchester City" / "Wolverhampton" / … .
 */
const TEAM_ALIASES: Record<string, string> = {
  mancity: "manchestercity",
  manutd: "manchesterunited",
  wolves: "wolverhampton",
  spurs: "tottenham",
  villa: "astonvilla",
  newcastle: "newcastleunited",
  inter: "internazionale",
  juve: "juventus",
  psg: "paris",
  barca: "barcelona",
};

function alias(s: string): string {
  const n = normalizeName(s);
  return TEAM_ALIASES[n] ?? n;
}

/** Team-name match with Understat short-name aliases applied to both sides. */
function understatNamesMatch(pageName: string, queryName: string): boolean {
  if (teamNamesMatch(pageName, queryName) || namesMatch(pageName, queryName)) return true;
  const p = alias(pageName);
  const q = alias(queryName);
  if (p.length >= 4 && q.length >= 4 && (p === q || p.startsWith(q) || q.startsWith(p))) return true;
  return false;
}

/** Football season start year for a date (Aug 2026 → 2026, Mar 2026 → 2025). */
export function understatSeasonFor(date: string): number {
  const inputDate = date.slice(0, 10);
  const parsed = new Date(`${inputDate}T00:00:00Z`);
  const d = Number.isFinite(parsed.getTime()) ? parsed : new Date();
  const year = d.getUTCFullYear();
  // Understat seasons begin in August. July fixtures still belong to the
  // season that just ended, so do not advance the page year on July 1.
  return d.getUTCMonth() >= 7 ? year : year - 1;
}

/** Extract the JSON payload of `var NAME = JSON.parse('…')` from an HTML page. */
function extractJsonVar(html: string, name: string): unknown | null {
  const re = new RegExp(`var\\s+${name}\\s*=\\s*JSON\\.parse\\('(.*?)'\\)`, "s");
  const m = html.match(re);
  if (!m) return null;
  try {
    return JSON.parse(m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
  } catch {
    return null;
  }
}

interface UnderstatShot {
  h_a?: string;         // "h" | "a"
  xG?: number;
  result?: string;
  shotType?: string;
}

/**
 * Find the Understat match id in a league schedule page for the team pair +
 * date. Rows look like:
 *   <td>21.08.16</td> <td><a href="/match/17638">Arsenal</a> - <a href="/match/17638">Chelsea</a></td>
 */
function understatDateKey(day: string, month: string, shortYear: string): string | null {
  const year = 2000 + Number(shortYear);
  const key = `${year}-${month}-${day}`;
  const parsed = new Date(`${key}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === key
    ? key
    : null;
}

function understatTargetDateKeys(date: string): Set<string> {
  const keys = new Set<string>();
  const explicitDay = date.slice(0, 10);
  const explicit = new Date(`${explicitDay}T00:00:00Z`);
  if (Number.isFinite(explicit.getTime()) && explicit.toISOString().slice(0, 10) === explicitDay) {
    keys.add(explicitDay);
  }

  // Only add the parsed UTC day when the caller supplied a numeric timezone
  // offset. A Z timestamp is already the authoritative fixture day; blindly
  // checking adjacent days would match a different same-pair fixture.
  if (/[+-]\d{2}:?\d{2}$/.test(date)) {
    const timestamp = Date.parse(date);
    if (Number.isFinite(timestamp)) {
      keys.add(new Date(timestamp).toISOString().slice(0, 10));
    }
  }
  return keys;
}

/**
 * Find the Understat match id in a league schedule page by ordered team pair
 * and calendar day. When the query has an explicit numeric timezone offset,
 * accept both its written day and parsed UTC day; ambiguous candidates are
 * rejected instead of silently selecting another fixture.
 */
export function findUnderstatMatchId(
  scheduleHtml: string,
  match: MatchStatsQuery,
): string | null {
  const targetDates = understatTargetDateKeys(match.date);
  if (!targetDates.size) return null;

  const candidates: Array<{ id: string; exactDay: boolean }> = [];
  const rows = scheduleHtml.split("<tr>").slice(1);
  for (const row of rows) {
    const end = row.indexOf("</tr>");
    const body = end === -1 ? row : row.slice(0, end);
    const idMatch = body.match(/href="\/match\/(\d+)"/);
    if (!idMatch) continue;

    const teamLinks = [...body.matchAll(/<a[^>]*href="\/match\/\d+"[^>]*>([^<]+)<\/a>/g)]
      .map((m) => m[1].trim())
      .filter(Boolean);
    if (teamLinks.length < 2) continue;
    const [homeName, awayName] = teamLinks;
    if (!understatNamesMatch(homeName, match.homeTeam) || !understatNamesMatch(awayName, match.awayTeam)) continue;

    const dateMatch = body.match(/(\d{2})\.(\d{2})\.(\d{2})/);
    if (!dateMatch) continue;
    const rowDate = understatDateKey(dateMatch[1], dateMatch[2], dateMatch[3]);
    if (!rowDate || !targetDates.has(rowDate)) continue;
    candidates.push({ id: idMatch[1], exactDay: rowDate === match.date.slice(0, 10) });
  }

  const exact = [...new Set(candidates.filter((candidate) => candidate.exactDay).map((candidate) => candidate.id))];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const near = [...new Set(candidates.map((candidate) => candidate.id))];
  return near.length === 1 ? near[0] : null;
}

interface UnderstatLeagueFixture {
  isResult?: unknown;
  h?: unknown;
  a?: unknown;
  goals?: unknown;
  xG?: unknown;
  h_goals?: unknown;
  a_goals?: unknown;
  h_xG?: unknown;
  a_xG?: unknown;
  datetime?: unknown;
  date?: unknown;
}

interface TeamSeasonAverage {
  goals: number;
  goalsGames: number;
  xg: number;
  xgGames: number;
  xga: number;
  xgaGames: number;
}

function understatTimestamp(value: unknown): number | null {
  const text = asString(value);
  if (!text) return null;
  // Understat's league page uses `YYYY-MM-DD HH:mm:ss` without a timezone.
  const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    ? text
    : `${text.replace(" ", "T")}Z`;
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function understatTeamName(value: unknown): string | null {
  const team = asRecord(value);
  return asString(team?.title) ?? asString(team?.short_title) ?? asString(value);
}

function addTeamSeasonAverage(
  totals: TeamSeasonAverage,
  goals: number | null,
  xg: number | null,
  xga: number | null,
): void {
  if (goals !== null) {
    totals.goals += goals;
    totals.goalsGames++;
  }
  if (xg !== null) {
    totals.xg += xg;
    totals.xgGames++;
  }
  if (xga !== null) {
    totals.xga += xga;
    totals.xgaGames++;
  }
}

/**
 * Convert Understat's league-page `datesData` into point-in-time team rates.
 * Only completed rows before kickoff are included; this lets Understat support
 * upcoming Big-Five fixtures without using the target match or future results.
 */
export function normaliseUnderstatPreMatchHistory(
  html: string,
  match: MatchStatsQuery,
): SourcePayload | null {
  const targetKickoff = understatTimestamp(match.date);
  if (targetKickoff === null) return null;
  const rows = asArray(extractJsonVar(html, "datesData"))
    .map(asRecord)
    .filter((row): row is Record<string, unknown> => row !== null) as UnderstatLeagueFixture[];
  if (!rows.length) return null;

  const homeTotals: TeamSeasonAverage = {
    goals: 0, goalsGames: 0, xg: 0, xgGames: 0, xga: 0, xgaGames: 0,
  };
  const awayTotals: TeamSeasonAverage = {
    goals: 0, goalsGames: 0, xg: 0, xgGames: 0, xga: 0, xgaGames: 0,
  };

  for (const row of rows) {
    const timestamp = understatTimestamp(row.datetime ?? row.date);
    if (timestamp === null || timestamp >= targetKickoff) continue;

    const goals = asRecord(row.goals);
    const xg = asRecord(row.xG);
    const homeGoals = parseNonNegativeIntegerScore(goals?.h ?? row.h_goals);
    const awayGoals = parseNonNegativeIntegerScore(goals?.a ?? row.a_goals);
    const homeXg = asNumber(xg?.h ?? row.h_xG);
    const awayXg = asNumber(xg?.a ?? row.a_xG);
    const hasCompletedScore = homeGoals !== null && awayGoals !== null;
    const resultFlag = asBoolean(row.isResult);
    if (resultFlag === false || (resultFlag !== true && !hasCompletedScore)) continue;

    const homeName = understatTeamName(row.h);
    const awayName = understatTeamName(row.a);
    if (!homeName || !awayName) continue;

    if (understatNamesMatch(homeName, match.homeTeam)) {
      addTeamSeasonAverage(homeTotals, homeGoals, homeXg, awayXg);
    } else if (understatNamesMatch(awayName, match.homeTeam)) {
      addTeamSeasonAverage(homeTotals, awayGoals, awayXg, homeXg);
    }
    if (understatNamesMatch(homeName, match.awayTeam)) {
      addTeamSeasonAverage(awayTotals, homeGoals, homeXg, awayXg);
    } else if (understatNamesMatch(awayName, match.awayTeam)) {
      addTeamSeasonAverage(awayTotals, awayGoals, awayXg, homeXg);
    }
  }

  const home: PartialTeamStats = {};
  const away: PartialTeamStats = {};
  if (homeTotals.goalsGames > 0) home.goals = roundTo(homeTotals.goals / homeTotals.goalsGames, 2);
  if (homeTotals.xgGames > 0) home.xg = roundTo(homeTotals.xg / homeTotals.xgGames, 2);
  if (homeTotals.xgaGames > 0) home.xga = roundTo(homeTotals.xga / homeTotals.xgaGames, 2);
  if (awayTotals.goalsGames > 0) away.goals = roundTo(awayTotals.goals / awayTotals.goalsGames, 2);
  if (awayTotals.xgGames > 0) away.xg = roundTo(awayTotals.xg / awayTotals.xgGames, 2);
  if (awayTotals.xgaGames > 0) away.xga = roundTo(awayTotals.xga / awayTotals.xgaGames, 2);

  const hasAny = Object.keys(home).length > 0 || Object.keys(away).length > 0;
  return hasAny ? { home, away } : null;
}

export const understatSource: SourceHandler = {
  name: "Understat",
  capabilities: UNDERSTAT_CAPABILITIES,

  // Completed Big-Five fixtures use match-event xG/shots. Upcoming fixtures
  // can use only season-to-date xG/xGA/goals from completed rows before kickoff.
  available: (match) =>
    (match.state === "pre" || match.state === "post") && UNDERSTAT_LEAGUE_SLUGS[match.leagueSlug] !== undefined,

  async fetch(match, ctx): Promise<SourcePayload | null> {
    if (match.state === "pre") {
      ctx.reportMeasurementBasis?.("season_average");
      const leagueSlug = UNDERSTAT_LEAGUE_SLUGS[match.leagueSlug];
      if (!leagueSlug) {
        ctx.log(`[Understat] League ${match.leagueSlug} not in the Big-5 map — skipping.`);
        return null;
      }
      const season = understatSeasonFor(match.date);
      const scheduleUrl = `${BASE}/league/${leagueSlug}/${season}`;
      const page = await ctx.http(scheduleUrl, {
        timeoutMs: ctx.timeoutMs,
        text: true,
        userAgent: BROWSER_UA,
        headers: { Referer: "https://understat.com/" },
      });
      if (page.status !== "ok") {
        reportSourceHttpFailure(ctx, "Understat", `${leagueSlug} ${season} season-history fetch`, page);
        return null;
      }
      if (typeof page.data !== "string") {
        ctx.reportFailure?.("provider-no-data", `Understat ${leagueSlug} ${season} returned a non-text schedule page.`);
        ctx.log(`[Understat] ${leagueSlug} ${season} season-history returned no readable schedule — skipping.`);
        return null;
      }
      const payload = normaliseUnderstatPreMatchHistory(page.data, match);
      if (!payload) {
        ctx.log(`[Understat] No completed ${leagueSlug} season-to-date xG history before ${match.date.slice(0, 10)} — skipping.`);
        return null;
      }
      ctx.log(`[Understat] Used only completed ${leagueSlug} matches before kickoff for pre-match team xG/xGA/goals averages.`);
      return payload;
    }

    // Resolve the Understat match id. ESPN numeric ids are NOT Understat ids,
    // so only a `understat:{id}` namespaced event id bypasses the schedule
    // lookup (search by date + teams).
    const namespaced = match.eventId.match(/^understat:(\d+)$/i);
    let matchId: string | null = namespaced ? namespaced[1] : null;

    if (!matchId) {
      const leagueSlug = UNDERSTAT_LEAGUE_SLUGS[match.leagueSlug];
      if (!leagueSlug) {
        ctx.log(`[Understat] League ${match.leagueSlug} not in the Big-5 map — skipping.`);
        return null;
      }
      const season = understatSeasonFor(match.date);
      const scheduleUrl = `${BASE}/league/${leagueSlug}/${season}`;
      const sched = await ctx.http(scheduleUrl, {
        timeoutMs: ctx.timeoutMs,
        text: true,
        userAgent: BROWSER_UA,
        headers: { Referer: "https://understat.com/" },
      });
      if (sched.status === "not-found") {
        reportSourceHttpFailure(ctx, "Understat", `${leagueSlug} ${season} schedule lookup`, sched);
        ctx.log(`[Understat] No ${leagueSlug} ${season} schedule page (404) — skipping.`);
        return null;
      }
      if (sched.status !== "ok") {
        reportSourceHttpFailure(ctx, "Understat", `${leagueSlug} ${season} schedule lookup`, sched);
        return null;
      }
      if (typeof sched.data !== "string") {
        ctx.reportFailure?.("provider-no-data", `Understat ${leagueSlug} ${season} returned a non-text schedule page.`);
        ctx.log(`[Understat] Schedule lookup returned no readable page — skipping.`);
        return null;
      }
      matchId = findUnderstatMatchId(sched.data, match);
      if (!matchId) {
        ctx.log(`[Understat] Match not found on schedule for ${match.date.slice(0, 10)} ${match.homeTeam} vs ${match.awayTeam} — skipping.`);
        return null;
      }
      ctx.log(`[Understat] Resolved match id ${matchId} for ${match.homeTeam} vs ${match.awayTeam} (${match.date.slice(0, 10)})`);
    }

    const res = await ctx.http(`${BASE}/match/${matchId}`, {
      timeoutMs: ctx.timeoutMs,
      text: true,
      userAgent: BROWSER_UA,
      headers: { Referer: "https://understat.com/" },
    });
    if (res.status === "not-found") {
      reportSourceHttpFailure(ctx, "Understat", `match page ${matchId}`, res);
      ctx.log(`[Understat] Match page ${matchId} not found (404) — skipping.`);
      return null;
    }
    if (res.status !== "ok") {
      reportSourceHttpFailure(ctx, "Understat", `match page ${matchId}`, res);
      return null;
    }
    if (typeof res.data !== "string") {
      ctx.reportFailure?.("provider-no-data", `Understat match page ${matchId} returned a non-text response.`);
      ctx.log(`[Understat] Match page ${matchId} returned no readable content — skipping.`);
      return null;
    }

    const teams = extractJsonVar(res.data, "teamsData") as
      | { h?: { title?: string }; a?: { title?: string } }
      | null;
    const shotsRaw = extractJsonVar(res.data, "shotsData");

    // Verify the fixture (when team names are available).
    const hTitle = asString(teams?.h?.title);
    const aTitle = asString(teams?.a?.title);
    if (!hTitle || !aTitle) {
      ctx.reportFailure?.("provider-no-data");
      ctx.log(`[Understat] Match page ${matchId} omitted team names — refusing to attribute its shots.`);
      return null;
    }
    if (!(understatNamesMatch(hTitle, match.homeTeam) && understatNamesMatch(aTitle, match.awayTeam))) {
      ctx.reportFailure?.("identity-mismatch");
      ctx.log(`[Understat] Match page ${matchId} is a different fixture (${hTitle} vs ${aTitle}) — skipping.`);
      return null;
    }

    const shots = asArray(shotsRaw) as UnderstatShot[];
    const home = { goals: 0, xg: 0, shots: 0 };
    const away = { goals: 0, xg: 0, shots: 0 };
    for (const s of shots) {
      const side = s.h_a === "h" ? home : s.h_a === "a" ? away : null;
      if (!side) continue;
      side.shots++;
      side.xg += asNumber(s.xG) ?? 0;
      if (s.result === "Goal") side.goals++;
    }

    const homeOut: PartialTeamStats = {
      goals: home.goals,
      xg: roundTo(home.xg, 2),
      xga: roundTo(away.xg, 2),
      xgPerShot: home.shots > 0 ? roundTo(home.xg / home.shots, 3) : null,
      shots: home.shots,
    };
    const awayOut: PartialTeamStats = {
      goals: away.goals,
      xg: roundTo(away.xg, 2),
      xga: roundTo(home.xg, 2),
      xgPerShot: away.shots > 0 ? roundTo(away.xg / away.shots, 3) : null,
      shots: away.shots,
    };

    const hasAny = home.shots > 0 || away.shots > 0;
    if (!hasAny) {
      ctx.log(`[Understat] Match ${matchId} page carried no shotsData — skipping.`);
      return null;
    }
    ctx.reportMeasurementBasis?.("match_observation");
    return { home: homeOut, away: awayOut };
  },
};
