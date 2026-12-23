import { db } from "@/db";
import { savedSlips } from "@/db/schema";
import { eq } from "drizzle-orm";
import { fetchScoreboard, type FixtureLite } from "@/lib/espn";
import { TOP_FEED_SLUGS } from "@/lib/leagues";
import { requireSchedulerAuth } from "@/lib/apiAuth";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { evaluateLegDetailed, type MatchResult } from "@/lib/settlement/evaluate";
import { settleAccumulatorOutcomes, storedAccumulatorLegOdds } from "@/lib/settlement/accumulator";
import { settleAccumulator } from "@/db/queries/settlement";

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

    // Build lookup: "teamA vs teamB" → the shared settlement result shape.
    const scoreMap = new Map<string, MatchResult>();
    for (const f of finished) {
      const homeScore = parseNonNegativeIntegerScore(f.home.score)!;
      const awayScore = parseNonNegativeIntegerScore(f.away.score)!;
      const result: MatchResult = {
        eventId: f.id,
        leagueSlug: f.leagueSlug,
        date: f.date,
        homeName: f.home.name,
        awayName: f.away.name,
        homeScore,
        awayScore,
      };
      scoreMap.set(`${f.home.name} vs ${f.away.name}`.toLowerCase(), result);
      scoreMap.set(`${f.away.name} vs ${f.home.name}`.toLowerCase(), {
        ...result,
        homeName: f.away.name,
        awayName: f.home.name,
        homeScore: awayScore,
        awayScore: homeScore,
      });
      scoreMap.set(f.id, result);
    }

    let verified = 0;
    let settled = 0;
    let manualReview = 0;

    for (const slip of pending) {
      if (!Array.isArray(slip.picks) || slip.picks.length === 0) continue;
      const picks = slip.picks as Array<{
        matchLabel?: string;
        marketName?: string;
        selection?: string;
        odds?: number | string;
        bookOdds?: number | string;
        oddsSource?: string;
        bookProvider?: string;
        fixtureId?: string;
      }>;
      const evaluated = picks.map((pick) => {
        const result = pick.matchLabel
          ? scoreMap.get(pick.matchLabel.toLowerCase())
          : undefined;
        const matched = result ?? (pick.fixtureId ? scoreMap.get(pick.fixtureId) : undefined);
        const evaluation = matched
          ? evaluateLegDetailed({ marketName: pick.marketName, selection: pick.selection }, matched, null)
          : { outcome: "pending" as const, push: false };
        // Binary accountability: stored leg grades are strictly HIT/MISS —
        // a kernel void (line-push or no-data) is a MISS, never a VOID.
        const outcome = evaluation.outcome === "won" ? "HIT"
          : evaluation.outcome === "lost" || evaluation.outcome === "void" ? "MISS"
            : "PENDING";
        return { pick, matched, evaluation, outcome };
      });

      const decision = settleAccumulatorOutcomes({
        legs: evaluated.map(({ pick, evaluation }) => ({
          // Binary: a void/push leg is a losing leg for slip settlement.
          outcome: evaluation.outcome === "void" ? "lost" : evaluation.outcome,
          odds: storedAccumulatorLegOdds(pick),
          oddsSource: pick.oddsSource,
          bookProvider: pick.bookProvider,
        })),
        combinedOdds: slip.combinedOdds,
        stake: slip.stake,
        trackingKey: slip.trackingKey,
      });
      if (decision.kind === "pending") continue;
      if (decision.kind === "manual_review") {
        manualReview++;
        console.warn(`[Verify slips] Slip #${slip.id} requires manual review (${decision.reason}); left pending.`);
        continue;
      }

      const { status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake, returnAmount, pnl } = decision;
      const changed = await settleAccumulator(slip, {
        status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake,
        returnAmount, pnl,
        legResults: evaluated.map(({ pick, matched, outcome }) => ({
          ...pick,
          odds: storedAccumulatorLegOdds(pick),
          outcome,
          finalScore: matched ? `${matched.homeScore}-${matched.awayScore}` : undefined,
        })),

      });
      if (changed) {
        verified++;
        settled++;
      }
    }

    return Response.json({ verified, settled, manualReview, totalPending: pending.length });
  } catch {
    return Response.json({ error: "Slip verification failed", verified: 0 }, { status: 500 });
  }
}
