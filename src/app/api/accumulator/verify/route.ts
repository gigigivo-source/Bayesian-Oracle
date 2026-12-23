// ĞIGI GIVØ — Accumulator Post-Match Verification
// Checks all pending accumulator slips against real finished match results
// and settles them as WON or LOST.

import { db } from "@/db";
import { savedSlips } from "@/db/schema";
import { eq } from "drizzle-orm";
import { fetchScoreboard } from "@/lib/espn";
import { TOP_FEED_SLUGS } from "@/lib/leagues";
import type { FixtureLite } from "@/lib/espn";
import { requireSchedulerAuth } from "@/lib/apiAuth";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { evaluateLegDetailed, type MatchResult } from "@/lib/settlement/evaluate";
import { settleAccumulatorOutcomes, storedAccumulatorLegOdds } from "@/lib/settlement/accumulator";
import { settleAccumulator } from "@/db/queries/settlement";

export const dynamic = "force-dynamic";

interface AccaPick {
  matchLabel?: string;
  marketName?: string;
  selection?: string;
  hitRate?: number;
  fixtureId?: string;
  leagueSlug?: string;
  odds?: number | string;
  bookOdds?: number | string;
  oddsSource?: string;
  bookProvider?: string;
}

async function buildResultsMap(): Promise<Map<string, MatchResult>> {
  const now  = new Date();
  const from = new Date(now); from.setDate(now.getDate() - 3);
  const fmt  = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
  const range = `${fmt(from)}-${fmt(now)}`;

  const slugs = [...new Set([...TOP_FEED_SLUGS.slice(0, 15), "bra.1","arg.1","mex.1","usa.1","ksa.1","jpn.1","col.1","chi.1"])];
  const boards = await Promise.allSettled(
    slugs.map((s) => fetchScoreboard(s, range).catch(() => [] as FixtureLite[]))
  );

  const map = new Map<string, MatchResult>();
  for (const batch of boards) {
    if (batch.status !== "fulfilled") continue;
    for (const fx of batch.value) {
      if (fx.state !== "post") continue;
      const homeScore = parseNonNegativeIntegerScore(fx.home.score);
      const awayScore = parseNonNegativeIntegerScore(fx.away.score);
      if (homeScore === null || awayScore === null) continue;
      const result: MatchResult = {
        eventId: fx.id,
        leagueSlug: fx.leagueSlug,
        date: fx.date,
        homeName: fx.home.name,
        awayName: fx.away.name,
        homeScore,
        awayScore,
      };
      map.set(`${fx.home.name} vs ${fx.away.name}`.toLowerCase(), result);
      map.set(`${fx.away.name} vs ${fx.home.name}`.toLowerCase(), {
        ...result,
        homeName: fx.away.name,
        awayName: fx.home.name,
        homeScore: awayScore,
        awayScore: homeScore,
      });
      map.set(fx.id, result);
    }
  }
  return map;
}

export async function POST(request: Request) {
  const denied = requireSchedulerAuth(request);
  if (denied) return denied;
  try {
    const pending = await db.select().from(savedSlips).where(eq(savedSlips.status, "pending")).limit(50);
    if (pending.length === 0) return Response.json({ message: "No pending slips", verified: 0, settled: 0 });

    const resultsMap = await buildResultsMap();
    let verified = 0;
    let settled = 0;
    let won = 0;
    let lost = 0;
    let voided = 0;
    let manualReview = 0;

    for (const slip of pending) {
      if (!Array.isArray(slip.picks) || slip.picks.length === 0) continue;
      const picks = slip.picks as AccaPick[];
      const pickResults = picks.map((pick) => {
        const label = pick.matchLabel ?? "";
        const result = resultsMap.get(label.toLowerCase()) ?? (pick.fixtureId ? resultsMap.get(pick.fixtureId) : undefined);
        const evaluation = result
          ? evaluateLegDetailed({ marketName: pick.marketName, selection: pick.selection }, result, null)
          : { outcome: "pending" as const, push: false };
        // Binary accountability: stored leg grades are strictly HIT/MISS —
        // a kernel void (line-push or no-data) is a MISS, never a VOID.
        const outcome = evaluation.outcome === "won" ? "HIT"
          : evaluation.outcome === "lost" || evaluation.outcome === "void" ? "MISS"
            : "PENDING";
        return { pick, result, evaluation, outcome };
      });
      verified++;

      const decision = settleAccumulatorOutcomes({
        legs: pickResults.map(({ pick, evaluation }) => ({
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
        console.warn(`[Accumulator verify] Slip #${slip.id} requires manual review (${decision.reason}); left pending.`);
        continue;
      }

      const { status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake, returnAmount, pnl } = decision;
      const changed = await settleAccumulator(slip, {
        status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake,
        returnAmount, pnl,
        legResults: pickResults.map(({ pick, result, outcome }) => ({
          ...pick,
          odds: storedAccumulatorLegOdds(pick),
          outcome,
          finalScore: result ? `${result.homeScore}-${result.awayScore}` : undefined,
        })),

      });
      if (!changed) continue;
      settled++;
      if (status === "won") won++;
      else if (status === "lost") lost++;
      else voided++;
    }

    return Response.json({
      ok: true,
      slipsChecked: pending.length,
      verified,
      settled,
      won,
      lost,
      void: voided,
      manualReview,
      stillPending: pending.length - settled,
      ranAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Accumulator verify error:", err);
    return Response.json({ error: "Verification failed" }, { status: 500 });
  }
}

export async function GET(request: Request) { return POST(request); }
