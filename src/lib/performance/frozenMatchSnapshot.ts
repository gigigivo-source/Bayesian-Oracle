import { and, asc, desc, eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { predictions, rankingForecastSnapshots } from "@/db/schema";
import type { RankingMode } from "@/lib/engine/selector";
import type { EngineResult } from "@/lib/engine/types";
import { provisionalMarkets } from "@/lib/engine/degradation";

/**
 * Read-only loader for the immutable pre-match view of a match.
 *
 * Finished (and, when a record exists, in-play) matches are served from data
 * that was persisted BEFORE kickoff — never from a fresh engine run. Two
 * sources are consulted, in order, per ranking mode:
 *
 *   1. `ranking_forecast_snapshots` — the canonical immutable lock
 *      (forecast_snapshot_id target; UPDATE/DELETE are rejected by a DB
 *      trigger, so the payload can never be rewritten after the fact).
 *   2. `predictions` — the learning-log row written by an earlier pre-kickoff
 *      request, used only when no snapshot exists for that mode. Rows written
 *      at or after kickoff are excluded so a post-match recalculation can
 *      never be served as if it were pre-match data.
 *
 * `performance_log` is not queried here: it is the mutable settlement
 * projection whose pick definitions are copied from the snapshot this loader
 * already reads directly.
 */

/** Where a frozen prediction came from. */
export type FrozenMatchSourceKind = "snapshot" | "prediction-log";

export interface FrozenMatchSource {
  mode: RankingMode;
  /** Exact EngineResult as stored before kickoff (never re-derived here). */
  prediction: EngineResult;
  /** When the record was written — pre-kickoff by construction. */
  capturedAt: Date;
  source: FrozenMatchSourceKind;
  /** Immutable snapshot id when the source is the snapshot table. */
  snapshotId: number | null;
  /** Quality score of the frozen record (0..100); 0 for learning-log rows. */
  dataCompletenessScore: number;
}

function asEngineResult(value: unknown): EngineResult | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<EngineResult>;
  return Array.isArray(candidate.markets) && Array.isArray(candidate.top10)
    ? (candidate as EngineResult)
    : null;
}

function snapshotPrediction(row: typeof rankingForecastSnapshots.$inferSelect): EngineResult | null {
  const payload = row.forecastPayload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  return asEngineResult((payload as Record<string, unknown>).prediction);
}

/**
 * Rank E is the Vault shortlist: at most three candidates (VAULT_MAX_PICKS in
 * selector.ts). A stored E record carrying a full Top-10 predates the Vault
 * contract — serving it would let stale data masquerade as the Vault, so it is
 * rejected here and the caller falls through to the next source (prediction-log
 * fallback, otherwise an explicit missing-mode panel).
 */
const RANK_E_MAX_PICKS = 3;

function isServableFrozenSource(
  mode: RankingMode,
  prediction: EngineResult,
  eventId: string,
  origin: FrozenMatchSourceKind,
): boolean {
  if (provisionalMarkets(prediction).length > 0) {
    console.warn(
      `[frozen] Rejected degraded ${origin} record for event ${eventId}: ` +
        "informational A–D fallback picks are not qualified pre-match forecasts.",
    );
    return false;
  }
  if (mode === "E" && prediction.top10.length > RANK_E_MAX_PICKS) {
    console.warn(
      `[frozen] Rejected Rank E ${origin} record for event ${eventId}: ` +
        `${prediction.top10.length} picks exceeds the Vault shortlist maximum of ` +
        `${RANK_E_MAX_PICKS} — stale pre-Vault payload, not serving it.`,
    );
    return false;
  }
  return true;
}

/**
 * Load the frozen pre-match prediction for each requested ranking mode.
 *
 * Snapshots win over learning-log rows; among learning-log rows the most
 * recent pre-kickoff write per mode wins (rows arrive newest-first). Modes
 * with no pre-kickoff record are simply absent from the returned map — the
 * caller decides whether a missing mode is an error (finished match) or a
 * fall-through to the live engine (in-play match with no prior record).
 *
 * Throws when the database is unreachable so the caller can refuse to
 * recalculate instead of silently serving live data.
 */
export async function loadFrozenMatchSources(
  eventId: string,
  kickoffAt: string | null | undefined,
  modes: readonly RankingMode[],
): Promise<Map<RankingMode, FrozenMatchSource>> {
  const wanted = new Set<string>(modes);
  const byMode = new Map<RankingMode, FrozenMatchSource>();

  // ── 1. Immutable pre-match snapshots (all modes for the event) ─────────────
  // Rows arrive oldest-first; a (event, mode) can hold an improving version
  // chain, so the Official Pre-Match Lock is the HIGHEST quality score with
  // the earliest capture winning ties — matching the writer's strictly-higher
  // append gate.
  const snapshotRows = await db
    .select()
    .from(rankingForecastSnapshots)
    .where(eq(rankingForecastSnapshots.eventId, eventId))
    .orderBy(asc(rankingForecastSnapshots.id))
    .limit(50);

  for (const row of snapshotRows) {
    const mode = row.rankingMode as RankingMode;
    if (!wanted.has(mode)) continue;
    const existing = byMode.get(mode);
    if (existing && row.dataCompletenessScore <= existing.dataCompletenessScore) continue;
    const prediction = snapshotPrediction(row);
    if (!prediction) continue;
    if (!isServableFrozenSource(mode, prediction, eventId, "snapshot")) continue;
    byMode.set(mode, {
      mode,
      prediction,
      capturedAt: row.capturedAt,
      source: "snapshot",
      snapshotId: row.id,
      dataCompletenessScore: row.dataCompletenessScore,
    });
  }

  // ── 2. Pre-kickoff prediction-log fallback (legacy / capture-missed runs) ──
  // Without a parseable kickoff there is no safe cutoff, so learning-log rows
  // are skipped rather than risking a post-kickoff recalculation.
  const kickoffMs = kickoffAt == null ? Number.NaN : Date.parse(kickoffAt);
  if (!Number.isFinite(kickoffMs)) return byMode;

  const missing = modes.filter((mode) => !byMode.has(mode));
  if (missing.length === 0) return byMode;

  const predictionRows = await db
    .select({
      rankingMode: predictions.rankingMode,
      createdAt: predictions.createdAt,
      result: predictions.result,
      dataCompleteness: predictions.dataCompleteness,
    })
    .from(predictions)
    .where(and(
      eq(predictions.eventId, eventId),
      lt(predictions.createdAt, new Date(kickoffMs)),
    ))
    .orderBy(desc(predictions.createdAt))
    .limit(50);

  for (const row of predictionRows) {
    if (row.rankingMode == null || !wanted.has(row.rankingMode)) continue;
    const mode = row.rankingMode as RankingMode;
    if (byMode.has(mode)) continue;
    // Belt and suspenders: the SQL predicate already excludes at/after-kickoff
    // writes; re-check here so a post-match recalculation can never be served
    // as pre-match data even if a future query change widens the result set.
    if (row.createdAt.getTime() >= kickoffMs) continue;
    const prediction = asEngineResult(row.result);
    if (!prediction) continue;
    if (!isServableFrozenSource(mode, prediction, eventId, "prediction-log")) continue;
    byMode.set(mode, {
      mode,
      prediction,
      capturedAt: row.createdAt,
      source: "prediction-log",
      snapshotId: null,
      dataCompletenessScore: row.dataCompleteness,
    });
  }

  return byMode;
}
