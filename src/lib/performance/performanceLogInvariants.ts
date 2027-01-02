/**
 * Internal SQL fragments shared by the read-only performance audit and its
 * row-level diagnostic. These are constants, not user-supplied SQL.
 *
 * Counter contract for top10_detail:
 *   total_picks = number of JSON entries
 *   hits        = number of HIT entries
 *   misses      = number of MISS entries
 *   pending     = entries not terminally settled by HIT/MISS/PUSH/VOID
 *   PUSH/VOID   = terminal refunds; they are deliberately absent from the
 *                 scalar hits/misses/pending columns and from accuracy.
 *
 * The actual rollup aliases are prefixed with `actual_`. That keeps the
 * unqualified outer counter names unambiguous inside the correlated subquery,
 * while allowing the predicate to be used with the existing audit queries.
 */

const DETAIL_JSON = `(CASE WHEN jsonb_typeof(top10_detail) = 'array'
  THEN top10_detail ELSE '[]'::jsonb END)`;
const DETAIL_ELEMENTS = `jsonb_array_elements(${DETAIL_JSON}) AS rollup_pick(value)`;
const DETAIL_OUTCOME = `upper(btrim(rollup_pick.value->>'outcome'))`;

function detailOutcomeCount(outcome: "HIT" | "MISS" | "PUSH" | "VOID"): string {
  return `(count(*) FILTER (
    WHERE jsonb_typeof(rollup_pick.value) = 'object'
      AND ${DETAIL_OUTCOME} = '${outcome}'
  ))::int`;
}

const DETAIL_ROLLUP = `SELECT
  count(*)::int AS actual_total_picks,
  ${detailOutcomeCount("HIT")} AS actual_hits,
  ${detailOutcomeCount("MISS")} AS actual_misses,
  (count(*)::int
    - ${detailOutcomeCount("HIT")}
    - ${detailOutcomeCount("MISS")}
    - ${detailOutcomeCount("PUSH")}
    - ${detailOutcomeCount("VOID")}) AS actual_pending
FROM ${DETAIL_ELEMENTS}`;

export const PERFORMANCE_LOG_VIOLATION_CHECKS = [
  { name: "negative_total_picks", sql: "total_picks < 0" },
  { name: "negative_hits", sql: "hits < 0" },
  { name: "negative_misses", sql: "misses < 0" },
  { name: "negative_pending", sql: "pending < 0" },
  {
    name: "count_mismatch",
    sql: `EXISTS (
      SELECT 1 FROM (${DETAIL_ROLLUP}) AS actual
      WHERE actual.actual_total_picks IS DISTINCT FROM total_picks
         OR actual.actual_hits IS DISTINCT FROM hits
         OR actual.actual_misses IS DISTINCT FROM misses
         OR actual.actual_pending IS DISTINCT FROM pending
    )`,
  },
  {
    name: "invalid_top10_detail",
    sql: "jsonb_typeof(top10_detail) IS DISTINCT FROM 'array'",
  },
  {
    name: "invalid_pick_outcome",
    sql: `EXISTS (
      SELECT 1 FROM ${DETAIL_ELEMENTS}
      WHERE jsonb_typeof(rollup_pick.value) <> 'object'
         OR (
           rollup_pick.value->>'outcome' IS NOT NULL
           AND btrim(rollup_pick.value->>'outcome') <> ''
           AND ${DETAIL_OUTCOME} NOT IN ('HIT', 'MISS', 'PUSH', 'VOID', 'PENDING')
         )
    )`,
  },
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
