/**
 * A ranking result is eligible for historical mode-performance comparison only
 * when its fixture is still pre-match and its scheduled kickoff is in the
 * future. The date check also protects write routes from stale/client-supplied
 * `state: "pre"` values for completed fixtures.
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
