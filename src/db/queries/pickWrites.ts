import { sql } from "drizzle-orm";
import { db } from "@/db";
import { dailyPicks, performanceLog, type NewPerformance } from "@/db/schema";

/**
 * Atomically persist one daily-pick row per fixture event.
 *
 * Event IDs are the canonical identity shared by /api/daily-picks and the
 * daily-picks cron. The database's partial unique index protects concurrent
 * writers; this insert reports whether this call won the race.
 */
export async function insertDailyPickIfAbsent(
  row: typeof dailyPicks.$inferInsert,
): Promise<boolean> {
  const inserted = await db
    .insert(dailyPicks)
    .values(row)
    .onConflictDoNothing({
      target: dailyPicks.eventId,
      where: sql`${dailyPicks.eventId} IS NOT NULL`,
    })
    .returning({ id: dailyPicks.id });
  return inserted.length > 0;
}

/**
 * Atomically persist one feature pick per event, feature, market and selection.
 * Feature rows are written by scans that can overlap, so the matching partial
 * unique index—not a read-before-insert check—is the idempotency boundary.
 */
export async function insertFeaturePerformancePickIfAbsent(
  row: NewPerformance,
): Promise<boolean> {
  const inserted = await db
    .insert(performanceLog)
    .values(row)
    .onConflictDoNothing({
      target: [
        performanceLog.eventId,
        performanceLog.feature,
        performanceLog.market,
        performanceLog.selection,
      ],
      where: sql`
        ${performanceLog.feature} IS NOT NULL
        AND ${performanceLog.market} IS NOT NULL
        AND ${performanceLog.selection} IS NOT NULL
      `,
    })
    .returning({ id: performanceLog.id });
  return inserted.length > 0;
}
