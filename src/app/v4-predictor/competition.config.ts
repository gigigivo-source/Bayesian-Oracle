/**
 * ─────────────────────────────────────────────────────────────────────────────
 * COMPETITION CONFIG — the only file to edit each week.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Two values the app cannot derive on its own. Both are nullable on purpose:
 * when they are `null` the UI shows an em dash rather than a made-up number,
 * because a wrong countdown is worse than no countdown.
 *
 * `deadlineIso`   ISO-8601 UTC timestamp of the competition lock — the first
 *                 kickoff of the round. The countdown turns orange inside 6
 *                 hours and red once it has passed.
 * `runningTotalPts` CUMULATIVE season points banked before this matchweek, shown
 *                 in the header. This is NOT a monthly figure. The Monthly
 *                 Leaderboard resets at the start of each month, so a season
 *                 running total and a month-to-date total are different numbers
 *                 and must never be conflated. Verified against the backtest:
 *                 880 is the MW1-12 season sum (840 for MW1-10, plus 40 for
 *                 MW11-12).
 *
 * Nothing else in the app reads competition state, so a bad edit here cannot
 * affect predictions, scoring, or the engine.
 */

export const COMPETITION_CONFIG = {
  /**
   * MW13 first kickoff: 2026-12-02 20:00 UK time. December is GMT (UTC+0), so
   * the wall-clock kickoff openfootball publishes is already UTC. All ten MW13
   * fixtures are 20:00 on 2026-12-02. null = hide the clock.
   */
  deadlineIso: "2026-12-02T20:00:00Z" as string | null,

  /** Cumulative season points banked before this matchweek. null = show a dash. */
  runningTotalPts: 880 as number | null,

  /** Matchweeks in the scoring month; drives the "week 1 of 6" label. */
  monthWeeks: 6,

  /** First matchweek of the month. */
  monthStartWeek: 13,
} as const;

/** True when a config value is real enough to render. */
export function isSet<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}
