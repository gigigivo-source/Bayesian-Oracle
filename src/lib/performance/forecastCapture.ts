import { and, eq, isNull } from "drizzle-orm";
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

function compatibilityValues(snapshot: typeof rankingForecastSnapshots.$inferSelect) {
  const payload = record(snapshot.forecastPayload) ?? {};
  const fixture = record(payload.fixture) ?? {};
  const detail = Array.isArray(payload.top10Detail)
    ? payload.top10Detail.map((pick) => ({ ...(record(pick) ?? {}), outcome: "PENDING" }))
    : [];
  if (detail.length === 0) throw new Error("Frozen forecast has no Top-10 detail");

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

/**
 * Freeze a pre-kickoff A–E forecast and create its mutable performance_log
 * projection in one transaction. Empty Top-10s (including a valid no-pick E)
 * produce no snapshot or performance row. Replays are idempotent on event + mode, and
 * an existing legacy projection is never retroactively assigned invented
 * forecast provenance.
 */
export async function captureRankingForecast(input: ForecastSnapshotInput): Promise<ForecastCaptureResult> {
  const candidate = buildForecastSnapshotCandidate(input);
  if (!candidate) {
    return { captured: false, alreadyExists: false, performanceLogId: null, snapshotId: null };
  }

  return db.transaction(async (tx) => {
    const existingProjection = await tx
      .select({ id: performanceLog.id, forecastSnapshotId: performanceLog.forecastSnapshotId })
      .from(performanceLog)
      .where(and(
        eq(performanceLog.eventId, candidate.eventId),
        eq(performanceLog.rankingMode, candidate.rankingMode),
        eq(performanceLog.isPreMatch, true),
        isNull(performanceLog.feature),
      ))
      .limit(1);
    if (existingProjection[0]) {
      return {
        captured: false,
        alreadyExists: true,
        performanceLogId: existingProjection[0].id,
        snapshotId: existingProjection[0].forecastSnapshotId,
      };
    }

    const insertedSnapshots = await tx
      .insert(rankingForecastSnapshots)
      .values(candidate)
      .onConflictDoNothing()
      .returning();
    let snapshot = insertedSnapshots[0];
    if (!snapshot) {
      const existingSnapshot = await tx
        .select()
        .from(rankingForecastSnapshots)
        .where(and(
          eq(rankingForecastSnapshots.eventId, candidate.eventId),
          eq(rankingForecastSnapshots.rankingMode, candidate.rankingMode),
        ))
        .limit(1);
      snapshot = existingSnapshot[0];
    }
    if (!snapshot) throw new Error("Forecast snapshot conflict could not be resolved");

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
        snapshotId: insertedProjection[0].forecastSnapshotId,
      };
    }

    // A concurrent writer won the compatibility-row unique index. Read it back
    // rather than reporting a false capture. The unique snapshot has already
    // been committed by this transaction only when the row can also commit.
    const racedProjection = await tx
      .select({ id: performanceLog.id, forecastSnapshotId: performanceLog.forecastSnapshotId })
      .from(performanceLog)
      .where(and(
        eq(performanceLog.eventId, candidate.eventId),
        eq(performanceLog.rankingMode, candidate.rankingMode),
        eq(performanceLog.isPreMatch, true),
        isNull(performanceLog.feature),
      ))
      .limit(1);
    if (racedProjection[0]) {
      return {
        captured: false,
        alreadyExists: true,
        performanceLogId: racedProjection[0].id,
        snapshotId: racedProjection[0].forecastSnapshotId,
      };
    }
    throw new Error("Forecast projection conflict could not be resolved");
  });
}

