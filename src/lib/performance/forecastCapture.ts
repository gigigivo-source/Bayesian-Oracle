import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { performanceLog, rankingForecastSnapshots } from "@/db/schema";
import type { ForecastSnapshotInput } from "./forecastSnapshot";
import { buildForecastSnapshotCandidate } from "./forecastSnapshot";

export interface ForecastCaptureResult {
  captured: boolean;
  alreadyExists: boolean;
  performanceLogId: number | null;
  snapshotId: number | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Frozen Top-10 rows for the mutable performance_log projection copy. */
function top10DetailFromPayload(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const detail = Array.isArray(payload.top10Detail)
    ? payload.top10Detail.map((pick) => ({ ...(record(pick) ?? {}), outcome: "PENDING" }))
    : [];
  if (detail.length === 0) throw new Error("Frozen forecast has no Top-10 detail");
  return detail;
}

function compatibilityValues(snapshot: typeof rankingForecastSnapshots.$inferSelect) {
  const payload = record(snapshot.forecastPayload) ?? {};
  const fixture = record(payload.fixture) ?? {};
  const detail = top10DetailFromPayload(payload);

  const requiredString = (value: unknown, fallback = "") =>
    typeof value === "string" && value.trim() ? value : fallback;

  return {
    eventId: snapshot.eventId,
    matchLabel: requiredString(fixture.matchLabel, "Unknown fixture"),
    homeTeam: requiredString(fixture.homeTeam, "Unknown home team"),
    awayTeam: requiredString(fixture.awayTeam, "Unknown away team"),
    league: requiredString(fixture.league, "Unknown competition"),
    leagueSlug: typeof fixture.leagueSlug === "string" ? fixture.leagueSlug : null,
    competitionName: requiredString(fixture.competitionName, "Unknown competition"),
    matchDate: requiredString(fixture.matchDate, snapshot.kickoffAt.toISOString().slice(0, 10)),
    homeScore: null,
    awayScore: null,
    actualResultStatus: "pending",
    actualResultSource: null,
    actualResultVerifiedAt: null,
    actualResultReason: null,
    totalPicks: detail.length,
    hits: 0,
    misses: 0,
    pending: detail.length,
    accuracy: 0,
    top10Detail: detail,
    lowConfidence: payload.lowConfidence === true,
    rankingMode: snapshot.rankingMode,
    isPreMatch: true,
    forecastSnapshotId: snapshot.id,
  };
}

/** Best current version for (event, mode): highest quality, earliest wins ties. */
async function currentBestSnapshot(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  eventId: string,
  rankingMode: string,
): Promise<typeof rankingForecastSnapshots.$inferSelect | undefined> {
  const rows = await tx
    .select()
    .from(rankingForecastSnapshots)
    .where(and(
      eq(rankingForecastSnapshots.eventId, eventId),
      eq(rankingForecastSnapshots.rankingMode, rankingMode),
    ))
    .orderBy(desc(rankingForecastSnapshots.dataCompletenessScore), asc(rankingForecastSnapshots.id))
    .limit(1);
  return rows[0];
}

async function loadProjection(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  eventId: string,
  rankingMode: string,
): Promise<{ id: number; forecastSnapshotId: number | null } | undefined> {
  const rows = await tx
    .select({
      id: performanceLog.id,
      forecastSnapshotId: performanceLog.forecastSnapshotId,
    })
    .from(performanceLog)
    .where(and(
      eq(performanceLog.eventId, eventId),
      eq(performanceLog.rankingMode, rankingMode),
      eq(performanceLog.isPreMatch, true),
      isNull(performanceLog.feature),
    ))
    .limit(1);
  return rows[0];
}

/**
 * Freeze a pre-kickoff A–E forecast and keep its mutable performance_log
 * projection in one transaction. Empty Top-10s (including a valid no-pick E)
 * produce no snapshot or performance row.
 *
 * Append-only quality versioning (never an overwrite — the snapshot table's
 * trigger rejects UPDATE/DELETE):
 *
 *   · A `pg_advisory_xact_lock` keyed on (event, mode) serializes writers, so
 *     the quality gate below is race-free.
 *   · A new immutable row is appended only when the candidate's
 *     dataCompletenessScore is STRICTLY higher than the current best for that
 *     (event, mode). Equal or lower quality aborts with `alreadyExists` — the
 *     official lock is never downgraded.
 *   · On append, the mutable performance_log projection is repointed to the
 *     new version (pick definitions refreshed; settlement fields untouched —
 *     this only ever runs pre-kickoff, before any outcome exists).
 *   · A legacy projection without a snapshot link is never retroactively
 *     assigned snapshot provenance.
 */
export async function captureRankingForecast(input: ForecastSnapshotInput): Promise<ForecastCaptureResult> {
  const candidate = buildForecastSnapshotCandidate(input);
  if (!candidate) {
    return { captured: false, alreadyExists: false, performanceLogId: null, snapshotId: null };
  }

  return db.transaction(async (tx) => {
    // Serialize concurrent captures for this fixture + mode. The lock is held
    // until commit/rollback, making the strictly-higher gate atomic.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${candidate.eventId} || ':' || ${candidate.rankingMode}))`);

    const projection = await loadProjection(tx, candidate.eventId, candidate.rankingMode);

    // Legacy projection from before immutable snapshots existed: keep the
    // historical behaviour of never attaching invented forecast provenance.
    if (projection && projection.forecastSnapshotId == null) {
      return { captured: false, alreadyExists: true, performanceLogId: projection.id, snapshotId: null };
    }

    const best = await currentBestSnapshot(tx, candidate.eventId, candidate.rankingMode);

    if (best && candidate.dataCompletenessScore <= best.dataCompletenessScore) {
      // Never downgrade. If the projection pointer somehow drifted from the
      // best version, repair it while we hold the lock.
      if (projection && projection.forecastSnapshotId !== best.id) {
        const payload = record(best.forecastPayload) ?? {};
        const detail = top10DetailFromPayload(payload);
        await tx
          .update(performanceLog)
          .set({
            forecastSnapshotId: best.id,
            top10Detail: detail,
            totalPicks: detail.length,
            pending: detail.length,
            lowConfidence: payload.lowConfidence === true,
          })
          .where(eq(performanceLog.id, projection.id));
      }
      return {
        captured: false,
        alreadyExists: true,
        performanceLogId: projection?.id ?? null,
        snapshotId: best.id,
      };
    }

    // First capture, or strictly better quality: append a new immutable version.
    const insertedSnapshots = await tx
      .insert(rankingForecastSnapshots)
      .values(candidate)
      .returning();
    const snapshot = insertedSnapshots[0];
    if (!snapshot) throw new Error("Forecast snapshot insert returned no row");

    const payload = record(snapshot.forecastPayload) ?? {};
    const detail = top10DetailFromPayload(payload);

    if (projection) {
      // Repoint the mutable projection to the new official version. Only the
      // snapshot-derived pick fields change; settlement columns are preserved
      // (and are still all pending — captures cannot run after kickoff).
      await tx
        .update(performanceLog)
        .set({
          forecastSnapshotId: snapshot.id,
          top10Detail: detail,
          totalPicks: detail.length,
          pending: detail.length,
          lowConfidence: payload.lowConfidence === true,
        })
        .where(eq(performanceLog.id, projection.id));
      return {
        captured: true,
        alreadyExists: false,
        performanceLogId: projection.id,
        snapshotId: snapshot.id,
      };
    }

    const insertedProjection = await tx
      .insert(performanceLog)
      .values(compatibilityValues(snapshot))
      .onConflictDoNothing()
      .returning({ id: performanceLog.id, forecastSnapshotId: performanceLog.forecastSnapshotId });
    if (insertedProjection[0]) {
      return {
        captured: true,
        alreadyExists: false,
        performanceLogId: insertedProjection[0].id,
        snapshotId: snapshot.id,
      };
    }

    // A writer outside this lock claimed the projection unique slot. Read it
    // back rather than reporting a false capture.
    const racedProjection = await loadProjection(tx, candidate.eventId, candidate.rankingMode);
    if (racedProjection) {
      return {
        captured: true,
        alreadyExists: false,
        performanceLogId: racedProjection.id,
        snapshotId: snapshot.id,
      };
    }
    throw new Error("Forecast projection conflict could not be resolved");
  });
}
