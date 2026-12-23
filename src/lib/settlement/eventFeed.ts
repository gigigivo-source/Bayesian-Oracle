// ĞIGI GIVØ — Event-level feed support for settlement splits.
//
// The ESPN summary timeline (`details`) is the only in-repo source of real
// goal timestamps and the only way to derive a halftime score. This module
// turns that raw feed into the two settlement inputs the Market Registry
// declares:
//
//   · `goals`     — GoalEvent[] for the Consecutive-Goals / GBH kernels
//                   (minutes folded exactly like `eventMinute`: 45+2' → 47),
//   · `halftime`  — {home, away} first-half scores for the 1H/2H O/U lines
//                   (base minute only: a goal at 45+2' belongs to the FIRST
//                   half — stoppage time is part of the half it stops).
//
// Fail-safe contract: whenever the feed cannot be trusted — a goal without a
// parseable minute, a goal whose team cannot be attributed home/away, or a
// goal count that disagrees with the final score — `deriveEventFeed` returns
// null and the caller keeps today's behavior (pending → 24h grace → VOID
// no-data). A split is never guessed.

import type { GoalEvent } from "../engine/registry";

/** One entry of the ESPN summary `details` timeline. */
export interface EspnTimelineEvent {
  type?: { text?: string } | null;
  clock?: { displayValue?: string; value?: number } | null;
  /** Present on attributed events (goals, cards); id maps via the header teams. */
  team?: { id?: string; homeAway?: string | null; displayName?: string } | null;
}

export interface EventFeed {
  /** Goal sequence with folded minutes — registry `goalEvents` input. */
  goals: GoalEvent[];
  /** First-half score — registry `halfGoals` input (via MatchResult.halftime). */
  halftime: { home: number; away: number };
}

/** header.competitions[0].teams → side map (provider team id → home/away). */
export type TeamSideById = ReadonlyMap<string, "home" | "away">;

/**
 * Base minute of a clock value: "45+2'" → 45, "78'" → 78. Stoppage stays in
 * its own half (45+N is first half, 90+N is second half).
 */
export function parseBaseMinute(clock: EspnTimelineEvent["clock"]): number | null {
  const raw = clock?.displayValue ?? "";
  const match = raw.match(/(\d+)(?:\s*\+\s*(\d+))?/);
  if (match) {
    const base = Number(match[1]);
    if (Number.isFinite(base)) return base;
  }
  const seconds = clock?.value;
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds / 60);
  }
  return null;
}

/**
 * Folded minute used by the goal-sequence inputs — stoppage folds into the
 * running clock so ordering matches the first-5 resolver: "45+2'" → 47.
 */
export function foldMinute(clock: EspnTimelineEvent["clock"]): number | null {
  const raw = clock?.displayValue ?? "";
  const match = raw.match(/(\d+)(?:\s*\+\s*(\d+))?/);
  if (match) {
    const base = Number(match[1]);
    const stoppage = match[2] ? Number(match[2]) : 0;
    const minute = base + stoppage;
    if (Number.isFinite(minute)) return minute;
  }
  const seconds = clock?.value;
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds / 60);
  }
  return null;
}

/** True for timeline types that are real score changes (incl. scored pens). */
export function isGoalEvent(typeText: string): boolean {
  const t = typeText.toLowerCase();
  if (t.includes("goal kick")) return false;
  return t.includes("goal") || t.includes("penalty - scored");
}

/**
 * Build the settlement event feed from a raw timeline. Returns null when ANY
 * goal lacks a minute or a home/away attribution — the sequence and the
 * halftime split must both be complete or neither is published.
 */
export function deriveEventFeed(
  events: readonly EspnTimelineEvent[],
  teamSideById: TeamSideById,
): EventFeed | null {
  const goals: GoalEvent[] = [];
  let homeHalf = 0;
  let awayHalf = 0;

  for (const event of events) {
    if (!isGoalEvent(event.type?.text ?? "")) continue;
    const minute = foldMinute(event.clock);
    const base = parseBaseMinute(event.clock);
    if (minute === null || base === null) return null;

    const side = resolveTeamSide(event, teamSideById);
    if (side === null) return null;

    goals.push({ team: side, minute });
    if (base <= 45) {
      if (side === "home") homeHalf += 1;
      else awayHalf += 1;
    }
  }

  return { goals, halftime: { home: homeHalf, away: awayHalf } };
}

/** home/away for one event: inline homeAway wins, else the header team map. */
function resolveTeamSide(
  event: EspnTimelineEvent,
  teamSideById: TeamSideById,
): "home" | "away" | null {
  const inline = event.team?.homeAway;
  if (inline === "home" || inline === "away") return inline;
  const id = event.team?.id;
  if (id !== undefined && id !== null && id !== "") {
    const mapped = teamSideById.get(String(id));
    if (mapped) return mapped;
  }
  return null;
}

/**
 * True when a market's settlement needs the event feed (registry inputs
 * `goalEvents` / `halfGoals`, or the first-5 feature). Cheap name-only
 * prefilter — the registry matcher runs later, with the real result.
 */
export function marketNeedsEventFeed(market: string | null | undefined): boolean {
  if (!market) return false;
  const m = market.toLowerCase();
  return /consecutive|in a row|both halves|1st half|2nd half|first half|second half/.test(m);
}

/**
 * Validate a derived feed against the final score: the timeline must list
 * exactly as many goals as the scoreline (penalty shootouts and partial
 * feeds both fail this check → null → legacy pending/void behavior).
 */
export function feedMatchesScore(feed: EventFeed | null, homeScore: number, awayScore: number): feed is EventFeed {
  return feed !== null && feed.goals.length === homeScore + awayScore;
}
