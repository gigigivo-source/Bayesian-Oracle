import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/db";
import { performanceLog, type PerformanceRow } from "@/db/schema";
import type { FixtureLite } from "@/lib/espn";
import {
  earlyObservationFromFixture,
  gradeEarlyPicks,
} from "./early";

export interface EarlySettlementResult {
  /** True only when Postgres confirmed this exact row version was updated. */
  updated: boolean;
  /** True when another writer changed the row before this CAS write. */
  conflict: boolean;
  /** Number of newly proved picks, not the number of database rows. */
  resolved: number;
  hits: number;
  misses: number;
  pending: number;
}

const UNCHANGED: EarlySettlementResult = {
  updated: false,
  conflict: false,
  resolved: 0,
  hits: 0,
  misses: 0,
  pending: 0,
};

/**
 * Apply mathematically proved live outcomes to one mutable performance row.
 *
 * This function intentionally has no provider fetch and no engine run. The
 * caller must supply a provider-normalised in-play fixture for the same event.
 * It never writes homeScore, awayScore, actualResultStatus, actual result
 * provenance, row outcome, or an immutable forecast snapshot.
 */
export async function settleEarlyPerformanceRow(
  row: PerformanceRow,
  fixture: FixtureLite,
): Promise<EarlySettlementResult> {
  // Early grading is for verified pre-match projections only. Legacy or
  // feature rows remain under the existing final-settlement passes.
  if (row.feature != null || row.isPreMatch !== true || row.pending <= 0) return UNCHANGED;
  // A verified final result belongs to the final reconciliation pass, never
  // to the live partial-score writer.
  if (row.actualResultStatus === "verified") return UNCHANGED;
  if (fixture.id !== row.eventId) return UNCHANGED;

  const observation = earlyObservationFromFixture(fixture);
  if (!observation) return UNCHANGED;
  const graded = gradeEarlyPicks(row.top10Detail, observation, row.homeTeam, row.awayTeam);
  if (graded.resolved === 0) return UNCHANGED;

  const updated = await db
    .update(performanceLog)
    .set({
      top10Detail: graded.detail,
      hits: graded.hits,
      misses: graded.misses,
      pending: graded.pending,
      accuracy: graded.accuracy ?? row.accuracy,
    })
    .where(and(
      eq(performanceLog.id, row.id),
      gt(performanceLog.pending, 0),
      eq(performanceLog.pending, row.pending),
      eq(performanceLog.hits, row.hits),
      eq(performanceLog.misses, row.misses),
      eq(performanceLog.actualResultStatus, row.actualResultStatus),
      // The provider calls and the previous read may overlap another resolver.
      // Never overwrite a newer JSON detail, even if the scalar counters match.
      sql`${performanceLog.top10Detail} = ${JSON.stringify(row.top10Detail)}::jsonb`,
    ))
    .returning({ id: performanceLog.id });

  return {
    updated: updated.length === 1,
    conflict: updated.length === 0,
    resolved: updated.length === 1 ? graded.resolved : 0,
    hits: graded.hits,
    misses: graded.misses,
    pending: graded.pending,
  };
}
