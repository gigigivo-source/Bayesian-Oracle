/**
 * A ranking result is eligible for historical mode-performance comparison only
 * when its fixture is still pre-match and its scheduled kickoff is in the
 * future — anytime before kickoff. The date check also protects write routes
 * from stale/client-supplied `state: "pre"` values for completed fixtures.
 *
 * Capture timing does NOT rank records: quality alone does. Every capture is
 * appended as an immutable version and `dataCompletenessScore` strictly
 * dictates which version becomes the Official Pre-Match Lock (strictly-higher
 * gate under an advisory lock).
 */
export function canCapturePreMatchForecast(
  state: string | null | undefined,
  kickoffAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (state !== "pre" || kickoffAt == null) return false;
  const kickoffMs = kickoffAt instanceof Date ? kickoffAt.getTime() : Date.parse(kickoffAt);
  return Number.isFinite(kickoffMs) && kickoffMs > nowMs;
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
