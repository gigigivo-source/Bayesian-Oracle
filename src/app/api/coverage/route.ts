// ĞIGI GIVØ — Settlement coverage metrics (Phase 2 provenance).
//
// Aggregates every stamped `settledBy` label across the two per-pick stores:
//   · performance_log.settled_by_breakdown — row rollups maintained by the
//     settlement refresh pass (ranking-mode detail picks),
//   · daily_picks.picks — per-pick settledBy inside the JSONB array.
// Returns the exact breakdown the Visionary asked to see, e.g.
//   { total: 1000, bySource: [{ source: "SportScore", count: 870, pct: 87 }, …],
//     noDataMissPct: 4 }.

import { db } from "@/db";
import { dailyPicks, performanceLog } from "@/db/schema";
import { isNotNull } from "drizzle-orm";

export const dynamic = "force-dynamic";

interface CoverageRow {
  source: string;
  count: number;
  pct: number;
}

export async function GET(): Promise<Response> {
  const totals: Record<string, number> = {};
  const add = (source: unknown, count = 1): void => {
    if (typeof source !== "string" || source.length === 0) return;
    if (!Number.isFinite(count) || count <= 0) return;
    totals[source] = (totals[source] ?? 0) + count;
  };

  // 1) Ranking-mode rows: per-row rollups maintained at settle time.
  const rows = await db
    .select({ breakdown: performanceLog.settledByBreakdown })
    .from(performanceLog)
    .where(isNotNull(performanceLog.settledByBreakdown));
  for (const row of rows) {
    const breakdown = row.breakdown as Record<string, unknown> | null;
    if (!breakdown || typeof breakdown !== "object") continue;
    for (const [source, count] of Object.entries(breakdown)) {
      add(source, typeof count === "number" ? count : 0);
    }
  }

  // 2) Daily picks: settledBy lives on each pick inside the JSONB array.
  const daily = await db.select({ picks: dailyPicks.picks }).from(dailyPicks);
  for (const row of daily) {
    if (!Array.isArray(row.picks)) continue;
    for (const pick of row.picks) {
      const provenance = (pick as { settledBy?: unknown }).settledBy;
      if (typeof provenance === "string") add(provenance);
    }
  }

  const stamped = Object.values(totals).reduce((sum, n) => sum + n, 0);
  const pct = (n: number): number => (stamped > 0 ? Math.round((n * 1000) / stamped) / 10 : 0);
  const bySource: CoverageRow[] = Object.entries(totals)
    .map(([source, count]) => ({ source, count, pct: pct(count) }))
    .sort((a, b) => b.count - a.count);

  const noData = (totals["no-data"] ?? 0) + (totals["void:no-data"] ?? 0);
  return Response.json({
    generatedAt: new Date().toISOString(),
    total: stamped,
    bySource,
    noDataMissPct: pct(noData),
  });
}
