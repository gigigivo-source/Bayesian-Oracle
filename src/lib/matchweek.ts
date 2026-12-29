/**
 * Live matchweek derivation from the season fixture list.
 *
 * Lives in `src/lib` rather than inside the API route because a Next.js
 * `route.ts` may only export HTTP handlers and route-segment config. Anything
 * else in the export list is rejected by the generated route validator, which
 * is what failed the webpack build with:
 *
 *   "deriveWeek" is not a valid Route export field.
 *
 * Keeping it here means the logic is testable without importing an API route.
 *
 * ── Why the season schedule, not the results CSV ──────────────────────────────
 *
 * The results CSV only contains matches that have already been played, so it
 * can never name the *upcoming* round. The season fixture list contains all 380
 * matches, played and future, which is the only way to know what is next.
 *
 * ── Why a 36-hour grace ───────────────────────────────────────────────────────
 *
 * The openfootball feed collapses every round onto a single date: it lists all
 * ten MW13 fixtures as 2026-12-02, when the real round spans 1–3 December. A
 * window measured from the last kickoff therefore has to tolerate that
 * under-reporting. Tested against the real calendar:
 *
 *   · 6h grace  → 2 December resolves to MW14, abandoning MW13 mid-round
 *   · 48h grace → 30 November still shows the finished MW12
 *   · 36h grace → correct at every point tested, and self-corrects via the
 *                 walk-forward in the route when a round yields no fixtures
 *
 * When ESPN is reachable it supplies per-match dates and this buffer stops
 * mattering.
 */

import { seasonCodes } from "@/lib/data/historical";

const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Last-resort week when every fixture source is unreachable AND the results
 * CSV cannot be read either.
 *
 * This used to be `11`, which silently lied: when the schedule fetch failed for
 * any reason (timeout, 403, DNS) the app announced "Matchweek 11" as if it were
 * fact, and the UI pinned that value into the URL, making the lie permanent.
 *
 * It is now `null`: "unknown". Callers must handle the absence of a week rather
 * than render a confident wrong one. `deriveWeek` prefers the live schedule and
 * falls back to the last round with a recorded result before giving up.
 */
export const FALLBACK_WEEK = null;

/** The last season round that has at least one recorded result, or null. */
export async function lastCompletedRound(now = new Date()): Promise<number | null> {
  const season = seasonCodes(now, 1)[0];
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json")
    .replace(/^\/+|\/+$/g, "");
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repo}/contents/${season}/en.1.json`,
      {
        headers: {
          Accept: "application/vnd.github.raw+json",
          "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
        },
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const data: unknown = await response.json();
    const rows = Array.isArray(data)
      ? (data as (ScheduleRow & { score?: { ft?: [number, number] } })[])
      : ((data as { matches?: (ScheduleRow & { score?: { ft?: [number, number] } })[] })
          .matches ?? []);
    let best: number | null = null;
    for (const row of rows) {
      const scored = Array.isArray(row.score?.ft) && row.score!.ft!.length >= 2;
      if (!scored) continue;
      const round = parseScheduleRound(row.round);
      if (round === null) continue;
      if (best === null || round > best) best = round;
    }
    return best;
  } catch {
    return null;
  }
}

export interface ScheduleRow {
  round?: string;
  date?: string;
  team1?: string;
  team2?: string;
}

const ROUND_GRACE_MS = 36 * 60 * 60 * 1000;

let cachedSchedule: { at: number; rows: ScheduleRow[] } | null = null;
const SCHEDULE_TTL_MS = 30 * 60_000;

/** The season's full fixture list (played and upcoming), or null when offline. */
export async function loadSeasonSchedule(): Promise<ScheduleRow[] | null> {
  if (cachedSchedule && Date.now() - cachedSchedule.at < SCHEDULE_TTL_MS) {
    return cachedSchedule.rows;
  }
  const season = seasonCodes(new Date(), 1)[0];
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json")
    .replace(/^\/+|\/+$/g, "");
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repo}/contents/${season}/en.1.json`,
      {
        headers: {
          Accept: "application/vnd.github.raw+json",
          "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
        },
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const data: unknown = await response.json();
    const rows = Array.isArray(data)
      ? (data as ScheduleRow[])
      : ((data as { matches?: ScheduleRow[] }).matches ?? []);
    if (rows.length === 0) return null;
    cachedSchedule = { at: Date.now(), rows };
    return rows;
  } catch {
    return null;
  }
}

/** "Matchday 13" → 13, rejecting anything outside a 38-round season. */
export function parseScheduleRound(round: string | undefined): number | null {
  if (!round) return null;
  const match = /(\d+)/.exec(round);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isInteger(n) && n > 0 && n <= 38 ? n : null;
}

/**
 * The round currently being played, or the next one if this round is over.
 *
 * Collapses the schedule into one [first, last] span per round and returns the
 * earliest round whose last fixture has not yet passed plus the grace window.
 * Past the final round, returns the last round of the season.
 *
 * Returns `null` when the week genuinely cannot be determined: the live
 * schedule is unreadable AND no completed results exist to anchor on. It never
 * invents a week — announcing a confident wrong round is worse than admitting
 * the week is unknown, because the UI then pins the wrong value.
 */
export async function deriveWeek(now = new Date()): Promise<number | null> {
  const schedule = await loadSeasonSchedule();
  if (!schedule || schedule.length === 0) return lastCompletedRound(now);

  const byRound = new Map<number, { first: number; last: number }>();
  for (const row of schedule) {
    const round = parseScheduleRound(row.round);
    const when = Date.parse(`${row.date?.trim()}T00:00:00Z`);
    if (round === null || !Number.isFinite(when)) continue;
    const cur = byRound.get(round);
    if (!cur) byRound.set(round, { first: when, last: when });
    else {
      cur.first = Math.min(cur.first, when);
      cur.last = Math.max(cur.last, when);
    }
  }
  if (byRound.size === 0) return lastCompletedRound(now);

  const rounds = [...byRound.entries()].sort((a, b) => a[0] - b[0]);
  for (const [round, span] of rounds) {
    if (span.last + ROUND_GRACE_MS > now.getTime()) return round;
  }
  return rounds[rounds.length - 1][0];
}
