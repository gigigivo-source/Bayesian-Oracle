/**
 * Canonical rollup for the mutable `performance_log.top10_detail` projection.
 *
 * The scalar columns predate explicit PUSH/VOID counters. Keep their existing
 * meanings:
 *   - hits/misses count only HIT/MISS and drive accuracy;
 *   - pending counts picks which are not terminally settled (including an
 *     invalid outcome, so bad data cannot make a row look fully settled);
 *   - PUSH/VOID are terminal refunds and are counted from the JSON detail,
 *     not folded into pending or accuracy.
 *
 * This module is deliberately pure: settlement writers and the read-only
 * diagnostic can share the contract without sharing a database connection.
 */

export const PERFORMANCE_PICK_OUTCOMES = ["HIT", "MISS", "PUSH", "VOID", "PENDING"] as const;
export type PerformancePickOutcome = (typeof PERFORMANCE_PICK_OUTCOMES)[number];
export type PerformanceRollupOutcome = PerformancePickOutcome | "INVALID";

export interface PerformanceRollup {
  totalPicks: number;
  hits: number;
  misses: number;
  /** PENDING, missing, empty, malformed, or otherwise unresolved picks. */
  pending: number;
  pushes: number;
  voids: number;
  /** Entries with an invalid shape or an unrecognised explicit outcome. */
  invalid: number;
  /** Null when there are no HIT/MISS picks; writers may preserve old accuracy. */
  accuracy: number | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Normalise only the five persisted detail states; never guess an alias. */
export function normalizePerformancePickOutcome(value: unknown): PerformanceRollupOutcome {
  if (value === null || value === undefined) return "PENDING";
  if (typeof value !== "string") return "INVALID";
  const normalized = value.trim().toUpperCase();
  if (normalized === "") return "PENDING";
  return (PERFORMANCE_PICK_OUTCOMES as readonly string[]).includes(normalized)
    ? normalized as PerformancePickOutcome
    : "INVALID";
}

/**
 * Roll up a detail array without changing it.
 *
 * `pending` is intentionally the remainder after HIT/MISS/PUSH/VOID. This
 * makes the equation `hits + misses + pending + pushes + voids = totalPicks`
 * true even when a malformed entry needs operator review. `invalid` remains
 * separate so that equation can never hide malformed data.
 */
export function rollupPerformancePicks(detail: unknown): PerformanceRollup {
  const isArray = Array.isArray(detail);
  const picks = isArray ? detail : [];
  let hits = 0;
  let misses = 0;
  let pushes = 0;
  let voids = 0;
  let invalid = isArray ? 0 : 1;

  for (const value of picks) {
    const pick = record(value);
    const outcome = normalizePerformancePickOutcome(pick?.outcome);
    if (!pick || outcome === "INVALID") invalid += 1;
    if (outcome === "HIT") hits += 1;
    else if (outcome === "MISS") misses += 1;
    else if (outcome === "PUSH") pushes += 1;
    else if (outcome === "VOID") voids += 1;
  }

  const totalPicks = picks.length;
  const pending = totalPicks - hits - misses - pushes - voids;
  const decided = hits + misses;
  return {
    totalPicks,
    hits,
    misses,
    pending,
    pushes,
    voids,
    invalid,
    accuracy: decided > 0 ? hits / decided : null,
  };
}
