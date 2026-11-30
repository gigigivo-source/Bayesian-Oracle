/**
 * ─────────────────────────────────────────────────────────────────────────────
 * COMPETITION CONFIG — the only file to edit each week.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Two values the app cannot derive on its own. Both are nullable on purpose:
 * when they are `null` the UI shows an em dash rather than a made-up number,
 * because a wrong countdown is worse than no countdown.
 *
 * `deadlineIso`   ISO-8601 UTC timestamp of the competition lock. The countdown
 *                 turns orange inside 6 hours and red once it has passed.
 * `runningTotalPts` Points already banked this month, shown in the header.
 *
 * Nothing else in the app reads competition state, so a bad edit here cannot
 * affect predictions, scoring, or the engine.
 */

export const COMPETITION_CONFIG = {
  /** e.g. "2026-12-01T13:30:00Z" — MW13 first kickoff. null = hide the clock. */
  deadlineIso: "2026-12-01T19:30:00Z" as string | null,

  /** Points banked before this matchweek. null = show a dash. */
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
