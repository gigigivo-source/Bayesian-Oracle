import { db } from "@/db";
import { performanceLog } from "@/db/schema";
import { and, eq, gt, sql } from "drizzle-orm";
import { requireAppAuth } from "@/lib/apiAuth";

export const dynamic = "force-dynamic";

interface ResolveBody {
  performanceId: number;
  pickIndex:     number;
  outcome:       "HIT" | "MISS";
}

/** User manually resolves a PENDING market as HIT or MISS */
export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  let body: ResolveBody;
  try {
    body = await req.json() as ResolveBody;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { performanceId, pickIndex, outcome } = body;

  if (
    !Number.isInteger(performanceId) ||
    performanceId <= 0 ||
    !Number.isInteger(pickIndex) ||
    (outcome !== "HIT" && outcome !== "MISS")
  ) {
    return Response.json(
      { error: "Missing performanceId, pickIndex, or valid outcome (HIT/MISS)" },
      { status: 400 },
    );
  }

  try {
    const rows = await db
      .select()
      .from(performanceLog)
      .where(eq(performanceLog.id, performanceId))
      .limit(1);

    if (rows.length === 0) {
      return Response.json({ error: "Record not found" }, { status: 404 });
    }

    const record = rows[0];
    const storedDetail = Array.isArray(record.top10Detail)
      ? record.top10Detail as Array<{
          name: string;
          selection: string;
          hitRate: number;
          outcome: string;
          family: string;
        }>
      : [];
    const detail = storedDetail.map((pick) => ({ ...pick }));

    if (pickIndex < 0 || pickIndex >= detail.length) {
      return Response.json({ error: "Invalid pickIndex" }, { status: 400 });
    }
    if (
      record.pending <= 0 ||
      !["PENDING", ""].includes((detail[pickIndex].outcome ?? "PENDING").toUpperCase())
    ) {
      return Response.json({ error: "Pick is no longer pending; reload the performance record." }, { status: 409 });
    }

    // Recalculate against a copy, then compare-and-set the complete JSON
    // snapshot. This prevents a concurrent settlement/verifier from being
    // overwritten after the row was selected above.
    detail[pickIndex].outcome = outcome;
    let hits = 0, misses = 0, pending = 0;
    for (const pick of detail) {
      const status = (pick.outcome ?? "PENDING").toUpperCase();
      if      (status === "HIT")  hits++;
      else if (status === "MISS") misses++;
      else                              pending++;
    }
    const verified = hits + misses;
    const accuracy = verified > 0 ? hits / verified : 0;

    const updated = await db
      .update(performanceLog)
      .set({ top10Detail: detail, hits, misses, pending, accuracy })
      .where(and(
        eq(performanceLog.id, performanceId),
        gt(performanceLog.pending, 0),
        sql`${performanceLog.top10Detail} = ${JSON.stringify(record.top10Detail)}::jsonb`,
      ))
      .returning({ id: performanceLog.id });

    if (!updated[0]) {
      return Response.json({ error: "Performance record changed during resolution; reload and retry." }, { status: 409 });
    }

    return Response.json({ success: true, hits, misses, pending, accuracy });
  } catch (e) {
    console.error("resolve error", e);
    return Response.json({ error: "Failed to update" }, { status: 500 });
  }
}
