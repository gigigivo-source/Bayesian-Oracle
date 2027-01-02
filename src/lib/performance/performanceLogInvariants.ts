/**
 * Internal SQL fragments shared by the read-only performance audit and its
 * row-level diagnostic. These are constants, not user-supplied SQL.
 */
export const PERFORMANCE_LOG_VIOLATION_CHECKS = [
  { name: "negative_total_picks", sql: "total_picks < 0" },
  { name: "negative_hits", sql: "hits < 0" },
  { name: "negative_misses", sql: "misses < 0" },
  { name: "negative_pending", sql: "pending < 0" },
  { name: "count_mismatch", sql: "hits + misses + pending <> total_picks" },
  {
    name: "invalid_accuracy",
    sql: "accuracy::text IN ('NaN', 'Infinity', '-Infinity') OR accuracy < 0 OR accuracy > 1",
  },
  {
    name: "invalid_actual_result_status",
    sql: "actual_result_status NOT IN ('pending', 'verified', 'unavailable', 'unverified')",
  },
  {
    name: "invalid_verified_result",
    sql: `actual_result_status = 'verified' AND
      (home_score IS NULL OR away_score IS NULL OR home_score < 0 OR away_score < 0
       OR actual_result_source IS NULL OR actual_result_verified_at IS NULL)`,
  },
  {
    name: "invalid_pending_result",
    sql: `actual_result_status = 'pending' AND
      (home_score IS NOT NULL OR away_score IS NOT NULL)`,
  },
] as const;

/** The exact OR-of-checks predicate used by the full V8 audit. */
export const PERFORMANCE_LOG_VIOLATION_PREDICATE = PERFORMANCE_LOG_VIOLATION_CHECKS
  .map((check) => `(${check.sql})`)
  .join("\n   OR ");
