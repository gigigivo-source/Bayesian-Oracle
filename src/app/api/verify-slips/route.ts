import { db } from "@/db";
import { savedSlips } from "@/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { fetchScoreboard, type FixtureLite } from "@/lib/espn";
import { TOP_FEED_SLUGS } from "@/lib/leagues";
import { requireSchedulerAuth } from "@/lib/apiAuth";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";

export const dynamic = "force-dynamic";

/** Auto-verify pending accumulator slips by checking if all legs have finished */
export async function POST(request: Request) {
  const denied = requireSchedulerAuth(request);
  if (denied) return denied;
  try {
    const pending = await db
      .select()
      .from(savedSlips)
      .where(eq(savedSlips.status, "pending"))
      .limit(20);

    if (pending.length === 0) {
      return Response.json({ message: "No pending slips", verified: 0 });
    }

    // Fetch recent finished matches across top leagues
    const slugs = TOP_FEED_SLUGS.slice(0, 15);
    const boards = await Promise.all(
      slugs.map((s) => fetchScoreboard(s).catch(() => [] as FixtureLite[])),
    );
    const finished = boards.flat().filter((fixture) =>
      fixture.state === "post" &&
      parseNonNegativeIntegerScore(fixture.home.score) !== null &&
      parseNonNegativeIntegerScore(fixture.away.score) !== null,
    );

    // Build lookup: "teamA vs teamB" → { home, away }
    const scoreMap = new Map<string, { home: number; away: number }>();
    for (const f of finished) {
      const hGoals = parseNonNegativeIntegerScore(f.home.score)!;
      const aGoals = parseNonNegativeIntegerScore(f.away.score)!;
      scoreMap.set(`${f.home.name} vs ${f.away.name}`.toLowerCase(), { home: hGoals, away: aGoals });
      scoreMap.set(`${f.away.name} vs ${f.home.name}`.toLowerCase(), { home: aGoals, away: hGoals });
    }

    let verified = 0;

    for (const slip of pending) {
      if (!Array.isArray(slip.picks) || slip.picks.length === 0) continue;
      const picks = slip.picks as Array<{
        matchLabel:  string;
        marketName?: string;
        selection:   string;
        hitRate:     number;
      }>;

      let allSettled = true;
      let allHit     = true;

      for (const pick of picks) {
        if (!pick?.matchLabel) { allSettled = false; continue; }

        const score = scoreMap.get(pick.matchLabel.toLowerCase());
        if (!score) { allSettled = false; continue; }

        const total = score.home + score.away;
        const line  = parseFloat((pick.marketName ?? "").split("O/U ")[1] ?? "");

        if (!isNaN(line)) {
          const isOver = pick.selection.startsWith("Over");
          if (isOver ? total <= line : total >= line) allHit = false;
        }
        // Non O/U markets without a line: conservatively treated as hit
      }

      if (allSettled) {
        const stakeSnapshot = slip.stake === null
          ? isNull(savedSlips.stake)
          : eq(savedSlips.stake, slip.stake);
        const updated = await db
          .update(savedSlips)
          .set({ status: allHit ? "won" : "lost" })
          .where(and(
            eq(savedSlips.id, slip.id),
            eq(savedSlips.status, "pending"),
            eq(savedSlips.name, slip.name),
            eq(savedSlips.slipType, slip.slipType),
            eq(savedSlips.combinedOdds, slip.combinedOdds),
            stakeSnapshot,
            sql`${savedSlips.picks} = ${JSON.stringify(slip.picks)}::jsonb`,
          ))
          .returning({ id: savedSlips.id });
        if (updated[0]) verified++;
      }
    }

    return Response.json({ verified, totalPending: pending.length });
  } catch {
    return Response.json({ error: "Slip verification failed", verified: 0 }, { status: 500 });
  }
}
