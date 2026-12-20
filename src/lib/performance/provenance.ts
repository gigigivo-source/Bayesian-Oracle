/**
 * A ranking result is eligible for historical mode-performance comparison only
 * when its fixture is still pre-match and its scheduled kickoff is in the
 * future. The date check also protects write routes from stale/client-supplied
 * `state: "pre"` values for completed fixtures.
 *
 * Official Pre-Match Lock window: captures are additionally restricted to the
 * final `PRE_MATCH_LOCK_WINDOW_MS` (12 hours) before kickoff, so the immutable
 * record reflects fresh, near-kickoff inputs (lineups released, odds close)
 * instead of an early low-information projection. Early views still render
 * live — the window only decides whether a tracked record may be written.
 * Callers that merely confirm "is this an upcoming fixture" for display or
 * user-initiated actions (fixture feeds, user slip confirmation) opt out with
 * `{ windowMs: null }`.
 */
export const PRE_MATCH_LOCK_WINDOW_MS = 12 * 60 * 60 * 1000;

export interface PreMatchCaptureOptions {
  /**
   * Override the official-lock window. `null` disables the window entirely
   * (upcoming-check only); a number replaces the default 12-hour window.
   */
  windowMs?: number | null;
}

export function canCapturePreMatchForecast(
  state: string | null | undefined,
  kickoffAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
  options: PreMatchCaptureOptions = {},
): boolean {
  if (state !== "pre" || kickoffAt == null) return false;
  const kickoffMs = kickoffAt instanceof Date ? kickoffAt.getTime() : Date.parse(kickoffAt);
  if (!Number.isFinite(kickoffMs) || kickoffMs <= nowMs) return false;
  const windowMs = options.windowMs === undefined ? PRE_MATCH_LOCK_WINDOW_MS : options.windowMs;
  if (windowMs === null) return true;
  return kickoffMs - nowMs <= windowMs;
}

/**
 * Immutable pre-match snapshot rule — the read-side complement of
 * `canCapturePreMatchForecast`. A match display must be frozen (served from
 * the saved pre-match forecast, never recalculated) when the fixture is
 * finished:
 *
 *   · ESPN `post` state, or
 *   · a kickoff timestamp that has already passed for a fixture that is not
 *     currently in play (stale client `pre` data for a started/finished match).
 *
 * In-play (`in`) fixtures are deliberately excluded here: the match route
 * probes for an existing pre-match snapshot first and only falls back to the
 * live engine when no snapshot was ever captured (hybrid policy — a finished
 * match is always strict, an in-play match is frozen only when we hold the
 * pre-match record).
 */
export function isFinishedOrPastKickoff(
  state: string | null | undefined,
  kickoffAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (state === "post") return true;
  if (state === "in") return false;
  if (kickoffAt == null) return false;
  const kickoffMs = kickoffAt instanceof Date ? kickoffAt.getTime() : Date.parse(kickoffAt);
  return Number.isFinite(kickoffMs) && kickoffMs <= nowMs;
}
