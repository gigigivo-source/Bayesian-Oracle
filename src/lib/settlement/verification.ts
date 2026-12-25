import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { performanceLog, type PerformanceRow } from "@/db/schema";
import { requireAppAuth } from "@/lib/apiAuth";
import { hasEarlyProof } from "./early";

const MODES = new Set(["A", "B", "C", "D", "E"]);
const NO_STORE = { "Cache-Control": "no-store" } as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function outcome(value: unknown): string {
  return typeof value === "string" ? value.toUpperCase() : "PENDING";
}

async function storedRow(eventId: string, rankingMode: string): Promise<PerformanceRow | null> {
  const regular = [eq(performanceLog.eventId, eventId), eq(performanceLog.rankingMode, rankingMode), isNull(performanceLog.feature)];
  // The pre-match projection is preferred. The fallback keeps legacy rows
  // visible without ever selecting a feature row or another ranking mode.
  const preMatch = await db
    .select()
    .from(performanceLog)
    .where(and(...regular, eq(performanceLog.isPreMatch, true)))
    .orderBy(desc(performanceLog.id))
    .limit(1);
  if (preMatch[0]) return preMatch[0];
  const legacy = await db
    .select()
    .from(performanceLog)
    .where(and(...regular))
    .orderBy(desc(performanceLog.id))
    .limit(1);
  return legacy[0] ?? null;
}

/** Read-only stored verification; no provider fetch or settlement call. */
export async function getStoredVerification(req: Request): Promise<Response> {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const eventId = (url.searchParams.get("eventId") ?? "").trim();
  const rankingMode = (url.searchParams.get("rankingMode") ?? "B").trim().toUpperCase();
  if (!eventId || eventId.length > 200) {
    return Response.json({ error: "A valid eventId is required." }, { status: 400, headers: NO_STORE });
  }
  if (!MODES.has(rankingMode)) {
    return Response.json({ error: "rankingMode must be A, B, C, D, or E." }, { status: 400, headers: NO_STORE });
  }

  try {
    const row = await storedRow(eventId, rankingMode);
    if (!row) {
      return Response.json(
        { error: "No stored verification row for this event and mode." },
        { status: 404, headers: NO_STORE },
      );
    }

    const detail = Array.isArray(row.top10Detail)
      ? row.top10Detail.map(record).filter((pick): pick is Record<string, unknown> => pick !== null)
      : [];
    let hits = 0;
    let misses = 0;
    let push = 0;
    let voided = 0;
    let unresolved = 0;
    let early = false;
    let provisional = false;
    for (const pick of detail) {
      const value = outcome(pick.outcome);
      if (value === "HIT") hits += 1;
      else if (value === "MISS") misses += 1;
      else if (value === "PUSH") push += 1;
      else if (value === "VOID") voided += 1;
      else unresolved += 1;
      if (hasEarlyProof(pick)) {
        early = true;
        // An early proof remains provisional until the final pass attaches
        // source provenance. A verified score column alone is not enough.
        if (typeof pick.settledBy !== "string" || !pick.settledBy) provisional = true;
      }
    }
    const total = detail.length;
    // Keep the established verify-pending vocabulary: pending is everything
    // not graded HIT/MISS. unresolved separately identifies truly undecided
    // picks, while push/void remain visible to operators.
    const pending = total - hits - misses;
    const decided = hits + misses;
    const final = row.actualResultStatus === "verified" && !provisional && unresolved === 0;
    const status = provisional ? "provisional" : final ? "final" : "pending";

    return Response.json({
      eventId,
      rankingMode,
      total,
      hits,
      misses,
      pending,
      unresolved,
      push,
      void: voided,
      accuracy: decided > 0 ? hits / decided : 0,
      status,
      early,
      provisional,
      actualResultStatus: row.actualResultStatus,
      picks: detail.map((pick) => ({
        name: typeof pick.name === "string" ? pick.name : "",
        selection: typeof pick.selection === "string" ? pick.selection : "",
        outcome: outcome(pick.outcome),
        early: hasEarlyProof(pick),
      })),
    }, { headers: NO_STORE });
  } catch (error) {
    console.error(`[match-verification] failed for ${eventId}/${rankingMode}:`, error);
    return Response.json(
      { error: "Verification failed; settlement may still be running. Retry." },
      { status: 500, headers: NO_STORE },
    );
  }
}
