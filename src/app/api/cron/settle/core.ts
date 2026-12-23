// ĞIGI GIVØ — All-league settlement cron.
//
// In addition to the settlement engine (ESPN-based), this job:
//   1. settles EVERY pending tracked item across ALL competitions — including
//      matches sourced from TheSportsDB / OpenLigaDB / API-Football, via the
//      live fixture-feed catalogue plus the multi-source result lookup;
//   2. settles the dedicated feature picks (performance_log rows whose
//      `feature` column is not NULL):
//        · feature = 'corners' — Sure Bet Corners picks, resolved from real
//          corner counts via the same evaluator the verification endpoint uses;
//        · feature = 'first5'  — First 5 Minutes picks, resolved from real
//          first-5-minute event data (minute-stamped goal / corner / card /
//          penalty events, with the aggregator's full-match totals as the
//          zero-event proof);
//   3. refreshes performance_log rows whose stat markets were still pending
//      (boxscore arrives later than the final whistle) — resolving them from
//      the FULL multi-source boxscore. BINARY ACCOUNTABILITY (Visionary
//      mandate): every pick ends HIT or MISS; a market no source can provide
//      finalizes as MISS once the match is older than the 24h settlement
//      grace window (never VOID, never a refund), so finished matches never
//      keep markets stuck in PENDING indefinitely. This pass is
//      feature-agnostic: it sweeps every row with unsettled markets, regular
//      ranking-mode rows (feature IS NULL) included — the `feature` column
//      never gates which rows get processed;
//   4. backfills leagueSlug / competitionName on legacy performance rows so
//      the league dashboard has full transparency across old + new data.
//
// POST /api/cron/settle?force=true manually runs an immediate uncapped sweep.
// Fail-soft: a broken league or provider never aborts the whole job.

import { db } from "@/db";
import { dailyPicks, performanceLog, savedSlips, valueBetLog, vaTickets } from "@/db/schema";
import { and, count, eq, isNull, isNotNull, gt, inArray, lte, or, sql } from "drizzle-orm";
import { requireCronAuth } from "@/lib/apiAuth";
import { settleVaTickets } from "@/lib/va/settlement";
import { runSettlementEngine, settlementStatusLabel } from "@/lib/settlement/engine";
import {
  getPendingSettlementItems,
  settleAccumulator,
  settleDailyPick,
  settleValueBet,
} from "@/db/queries/settlement";
import {
  evaluateLegDetailed, statsGraceElapsed, matchFinishedAtMs, STATS_SETTLEMENT_GRACE_HOURS, type MatchResult,
} from "@/lib/settlement/evaluate";
import { resolveSureCornerOutcome } from "@/lib/settlement/sureCornerOutcomes";
import {
  deriveEventFeed,
  feedMatchesScore,
  marketNeedsEventFeed,
  type EspnTimelineEvent,
  type EventFeed,
} from "@/lib/settlement/eventFeed";
import { settledByFor } from "@/lib/settlement/provenance";
import { resolveMarketDefinition } from "@/lib/engine/registry";
import type { CanonicalMatchStats } from "@/lib/data/types";
import { resilientJson } from "@/lib/httpClient";
import {
  lookupMultiSourceResult,
  resultFromFixture,
  statsToBoxscore,
} from "../daily-picks/core";
import { GET as fixturesGET } from "@/app/api/fixtures/core";
import { fetchOracleStats, peekOracleStats } from "@/lib/data/oracleStatsService";
import {
  fetchSettlementResults,
  getSettlementBoxscore,
  type ResultsProvider,
  type SettlementQueues,
} from "@/lib/settlement/results";
import { canonicalLeagueSlug } from "@/lib/leaguePriority";
import { captureError } from "@/lib/monitoring";
import { evaluateFinishedMatch } from "@/lib/engine";
import { toMode } from "@/lib/performance/modeAnalytics";
import { verifiedActualScore } from "@/lib/performance/resultState";
import { settleAccumulatorOutcomes, storedAccumulatorLegOdds } from "@/lib/settlement/accumulator";
import { runOracleWithStandings } from "@/lib/engine/oracle";
import type { RankingMode } from "@/lib/engine/selector";
import { LEAGUE_MAP } from "@/lib/leagues";
import type { FixtureLite } from "@/lib/espn";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const env = (name: string): string => (process.env[name] ?? "").trim();
/** Optional cap; by default every pending row is swept (bounded by maxDuration). */
const SWEEP_LIMIT = (force = false) => {
  if (force) return 100_000;
  const raw = Number(env("CRON_SETTLE_SWEEP_LIMIT"));
  return Number.isFinite(raw) && raw > 0 ? raw : 100_000;
};

/**
 * Max number of individual per-row failures captured to error_log in a single
 * backfill pass. Past this, failures are still counted but not persisted —
 * a broken database must not be amplified into thousands of write attempts.
 */
const CAPTURE_LIMIT = 5;

// ─── Fixture reconstruction for performance_log refresh ─────────────────────

function fixtureFromPerformanceRow(row: typeof performanceLog.$inferSelect): FixtureLite | null {
  const score = verifiedActualScore(row);
  if (!row.leagueSlug || !score) return null;
  return {
    id:          row.eventId,
    leagueSlug:  row.leagueSlug,
    leagueName:  row.competitionName ?? row.league,
    date:        `${row.matchDate}T00:00:00Z`,
    state:       "post",
    statusDetail: "Match Finished",
    venue:       null,
    neutralSite: false,
    home: {
      id: "", name: row.homeTeam, shortName: row.homeTeam, abbrev: row.homeTeam.slice(0, 3),
      logo: null, color: null, score: String(score.homeScore), homeAway: "home",
    },
    away: {
      id: "", name: row.awayTeam, shortName: row.awayTeam, abbrev: row.awayTeam.slice(0, 3),
      logo: null, color: null, score: String(score.awayScore), homeAway: "away",
    },
    odds: null,
  };
}

/**
 * Rebuild a post-match fixture from a summary-first lookup result, for legacy
 * rows whose own `leagueSlug` is NULL / namespaced / stale. The summary-first
 * provider (PR #103/#104) indexes the match by event id AND "Home vs Away" and
 * derives the ESPN slug FROM THE MATCH, so it can supply the slug the row is
 * missing — dropping such a row on the floor would leave its markets pending
 * forever, which is exactly what the 24h grace pass exists to prevent.
 */
function fixtureFromResult(
  row: typeof performanceLog.$inferSelect,
  lookedUp: MatchResult,
): FixtureLite {
  const homeName = lookedUp.homeName || row.homeTeam;
  const awayName = lookedUp.awayName || row.awayTeam;
  return {
    id:          lookedUp.eventId || row.eventId,
    leagueSlug:  lookedUp.leagueSlug,
    leagueName:  row.competitionName ?? row.league,
    date:        `${lookedUp.date || row.matchDate}T00:00:00Z`,
    state:       "post",
    statusDetail: "Match Finished",
    venue:       null,
    neutralSite: false,
    home: {
      id: "", name: homeName, shortName: homeName, abbrev: homeName.slice(0, 3),
      logo: null, color: null, score: String(lookedUp.homeScore), homeAway: "home",
    },
    away: {
      id: "", name: awayName, shortName: awayName, abbrev: awayName.slice(0, 3),
      logo: null, color: null, score: String(lookedUp.awayScore), homeAway: "away",
    },
    odds: null,
  };
}

// ─── Task 1: refresh performance_log rows with still-pending stat markets ────

export interface PerformanceRefreshResult {
  /** Markets newly resolved (PENDING → any final status) this run. */
  resolved: number;
  /**
   * Always 0 under the binary mandate — no-data markets finalize as MISS,
   * never VOID. Kept so the run-summary math stays shape-compatible.
   */
  voided: number;
  /** Newly HIT / newly MISS / newly PUSH entries, for the run summary line. */
  win: number;
  loss: number;
  push: number;
  /** Matches touched by the refresh. */
  matches: number;
}

/** Stored top10Detail outcome → canonical per-market label for the log line. */
function performanceStatusLabel(outcome: string): string {
  switch (outcome) {
    case "HIT": return "WIN";
    case "MISS": return "LOSS";
    case "PUSH": return "PUSH";
    case "VOID": return "VOID (no stats)";
    default: return "PENDING";
  }
}

/**
 * Row-level outcome for a fully settled performance_log row, derived from its
 * hits vs misses counters. Returns null while the row must stay 'pending'
 * (still has unsettled markets, or nothing was ever decided).
 */
function performanceRowOutcome(
  hits: number,
  misses: number,
): "win" | "loss" | "push" | null {
  if (hits + misses === 0) return null;
  if (hits > misses) return "win";
  if (misses > hits) return "loss";
  return hits > 0 ? "push" : null;
}

/**
 * Binary-accountability row grade (Visionary mandate): every pick is HIT or
 * MISS, so a fully decided row is graded straight from the hit/miss split —
 * there is no VOID and no all-void special case any more.
 *
 *   · ranking rows (feature IS NULL) → lowercase win/loss (+ an even split
 *     grades "push" as the row-level aggregate — a row grade, never a pick
 *     grade);
 *   · feature rows ('corners' / 'first5') → UPPERCASE WIN/LOSS — the
 *     first-5 / corners analytics read `outcome IN ('WIN','LOSS','PUSH',
 *     'VOID')`, so a feature row must carry their vocabulary;
 *   · a legacy row whose detail still holds only VOID/PUSH labels (hits =
 *     misses = 0, pending = 0) grades "loss"/"LOSS": under binary
 *     accountability an unverifiable pick is a MISS, so its row is a loss.
 *
 * Returns null only when there is nothing decided yet (empty detail), so the
 * row keeps waiting instead of being mis-graded.
 */
function rowGradeFor(
  feature: string | null,
  hits: number,
  misses: number,
  detailLength: number,
): "win" | "loss" | "push" | "WIN" | "LOSS" | "PUSH" | null {
  if (detailLength === 0) return null;
  if (feature != null) {
    if (hits > misses) return "WIN";
    if (misses > hits) return "LOSS";
    return hits + misses === 0 ? null : "PUSH";
  }
  if (hits + misses === 0) return "loss";
  return performanceRowOutcome(hits, misses);
}

/**
 * How long a late-but-plausible feed still gets before the watchdog gives up.
 * Distinct from STATS_SETTLEMENT_GRACE_HOURS (24h from the final whistle): that
 * one measures "how long after the match may stats still arrive", this one
 * measures "how long after the match may the row still be repaired", i.e. the
 * grace window plus one full day of repair attempts.
 */
const STUCK_PENDING_MAX_AGE_HOURS = STATS_SETTLEMENT_GRACE_HOURS + 24;

/**
 * Repair pass for rows that have been stuck at outcome='pending' long after the
 * match finished.
 *
 * WHY THIS EXISTS
 * `backfillStalePerformanceOutcomes` handles rows the engine already evaluated
 * (pending = 0, hits/misses populated) but never stamped. It does NOT cover the
 * other two ways a row can strand:
 *
 *   · the stamp itself keeps failing (dead connection, transient DB error) —
 *     the row is re-selected every sweep and never moves;
 *   · the engine never evaluated the row at all — hits = misses = 0 and
 *     `pending` still counts unsettled markets, so the backfill's
 *     `pending = 0` predicate skips it and the refresh pass cannot resolve the
 *     markets either.
 *
 * Neither state blocks the sweep: both selects are LIMITed with no ORDER BY, so
 * a stuck row cannot occupy a fixed slot and starve fresh rows. What it does do
 * is accumulate: it inflates `totalPending`, it is re-walked (and re-logged)
 * every two hours forever, and on the dashboards it renders as a permanent
 * pending pick.
 *
 * BINARY ACCOUNTABILITY (Visionary mandate)
 * An abandoned row's pending picks are finalized as MISS — never VOID. Every
 * pick is either a HIT or a MISS; a pick no source could verify within the
 * watchdog window is unverifiable, and unverifiable defaults to MISS. The row
 * is graded with `rowGradeFor` from the recounted hit/miss split (uppercase
 * WIN/LOSS for feature rows, lowercase for ranking rows), so it lands in the
 * settled sets every analytics consumer already reads instead of stranding at
 * 'pending' forever. The full pre-finalization state stays auditable in
 * `top10Detail` (previous outcome per pick + the abandonment marker).
 *
 * Idempotent: only rows still 'pending' are touched, and the update is guarded
 * on the id AND the 'pending' predicate, so concurrent runs cannot double-
 * finalize.
 */
export async function voidAbandonedPendingRows(
  nowMs: number = Date.now(),
  scope?: { eventId?: string },
): Promise<{ finalized: number; failed: number }> {
  const tallies = { finalized: 0, failed: 0 };
  // Coarse pre-filter in SQL, exact age check in JS. `match_date` is TEXT
  // ('YYYY-MM-DD'), so the comparison is a string range — only rows from this
  // day or earlier can possibly be old enough. `scope.eventId` narrows the
  // watchdog to one match for the settle-on-arrival path. Binary accountability
  // removed the old feature-row gate: EVERY row stuck at outcome='pending'
  // past the window is finalized (pending picks → MISS), so no captured pick
  // can rot in PENDING forever.
  const cutoffDay = new Date(nowMs - STUCK_PENDING_MAX_AGE_HOURS * 3_600_000)
    .toISOString()
    .slice(0, 10);

  let abandoned: Array<typeof performanceLog.$inferSelect>;
  try {
    abandoned = await db
      .select()
      .from(performanceLog)
      .where(
        and(
          eq(performanceLog.outcome, "pending"),
          lte(performanceLog.matchDate, cutoffDay),
          ...(scope?.eventId ? [eq(performanceLog.eventId, scope.eventId)] : []),
        ),
      )
      .limit(SWEEP_LIMIT(true));
  } catch (err) {
    await captureError("cron/settle:voidAbandonedPendingRows:select", err, {
      context: { cutoffDay },
    });
    return tallies;
  }

  for (const row of abandoned) {
    // Exact check: a TEXT match_date can be malformed, and the SQL pre-filter
    // is deliberately coarse. statsGraceElapsed returns false for an
    // unparseable date, so a garbage date never finalizes a row by accident.
    if (!statsGraceElapsed({ date: row.matchDate }, nowMs)) continue;
    const ageHours = Math.round(
      (nowMs - (matchFinishedAtMs({ date: row.matchDate }) ?? nowMs)) / 3_600_000,
    );
    const detail = Array.isArray(row.top10Detail) ? (row.top10Detail as unknown[]) : [];
    // Binary finalization: every pick entry (PENDING, and any legacy
    // VOID/PUSH label) becomes MISS; already-final HIT/MISS is untouched.
    // Non-pick audit markers already in the array pass through unchanged.
    let pickCount = 0;
    let hits = 0;
    let misses = 0;
    const finalizedDetail = detail.map((entry) => {
      const isPick = !!entry && typeof entry === "object"
        && ("name" in entry || "selection" in entry || "market" in entry)
        && !("settlementAbandoned" in entry);
      if (!isPick) return entry;
      pickCount++;
      const outcome = String((entry as { outcome?: string }).outcome ?? "PENDING").toUpperCase();
      const label = outcome === "HIT" ? "HIT" : "MISS";
      if (label === "HIT") hits++; else misses++;
      return outcome === "HIT" ? entry : { ...(entry as object), outcome: "MISS" };
    });
    if (pickCount === 0) continue;
    const grade = rowGradeFor(row.feature, hits, misses, finalizedDetail.length);
    if (!grade) continue;
    try {
      const changed = await db
        .update(performanceLog)
        .set({
          outcome: grade,
          hits,
          misses,
          accuracy: hits + misses > 0 ? hits / (hits + misses) : row.accuracy,
          settledAt: new Date(nowMs),
          // Keep the original state auditable — the row is no longer 'pending'
          // but nothing about what it held is destroyed.
          top10Detail: [
            ...finalizedDetail,
            {
              settlementAbandoned: true,
              abandonedAfterHours: ageHours,
              previousOutcome: "pending",
              previousPendingMarkets: row.pending,
              reason:
                "Row remained outcome='pending' past the settlement watchdog window; " +
                "no source could resolve it. Every pending pick finalized as MISS " +
                "under binary accountability so it stops being re-swept.",
            },
          ],
        })
        .where(and(
          eq(performanceLog.id, row.id),
          eq(performanceLog.outcome, "pending"),
          eq(performanceLog.pending, row.pending),
          sql`${performanceLog.top10Detail} = ${JSON.stringify(row.top10Detail)}::jsonb`,
        ))
        .returning({ id: performanceLog.id });
      if (!changed[0]) continue;
      tallies.finalized++;
      console.warn(
        `[Settle][watchdog] FINALIZED ${row.matchLabel} — ${row.market ?? "unknown market"} ` +
          `(feature=${row.feature}, pending ${ageHours}h after the match) as ${grade}: ` +
          `pending picks → MISS, no source resolved them within ${STUCK_PENDING_MAX_AGE_HOURS}h.`,
      );
    } catch (err) {
      tallies.failed++;
      if (tallies.failed <= CAPTURE_LIMIT) {
        await captureError("cron/settle:voidAbandonedPendingRows:update", err, {
          context: { performanceLogId: row.id, eventId: row.eventId, ageHours },
        });
      }
    }
  }

  if (tallies.finalized > 0 || tallies.failed > 0) {
    console.warn(
      `[Settle][watchdog] ${tallies.finalized} abandoned row(s) finalized as MISS, ` +
        `${tallies.failed} could not be finalized.`,
    );
  }
  return tallies;
}

/**
 * One-time backfill for stale row-level outcomes: rows the settlement engine
 * already evaluated (pending = 0, hits/misses populated) but whose `outcome`
 * column never moved off the 'pending' default — the UI reads `outcome`, so
 * those finished matches wrongly display as PENDING. Idempotent: re-runs find
 * zero stale rows once every settled row is stamped.
 *
 * Exported for tests — the cron sweeps it through runAllLeagueSettlement().
 */
export async function backfillStalePerformanceOutcomes(
  force = false,
  scope?: { eventId?: string },
): Promise<{ stamped: number; win: number; loss: number; push: number; VOID: number; failed: number }> {
  const tallies = { stamped: 0, win: 0, loss: 0, push: 0, VOID: 0, failed: 0 };
  const stale = await db
    .select()
    .from(performanceLog)
    .where(and(
      eq(performanceLog.outcome, "pending"),
      eq(performanceLog.pending, 0),
      // Settle-on-arrival scope: repair only one match's stranded stamps.
      // Unscoped calls (the cron sweep) keep the identical two-predicate WHERE.
      ...(scope?.eventId ? [eq(performanceLog.eventId, scope.eventId)] : []),
    ))
    .limit(SWEEP_LIMIT(force));
  for (const row of stale) {
    const detail = Array.isArray(row.top10Detail)
      ? (row.top10Detail as Array<{ outcome?: string }>)
      : [];
    // Binary accountability: recount the hit/miss split from the detail
    // (the stored columns can be stale — legacy VOID/PUSH picks counted
    // neither) and stamp the row's grade from it — uppercase WIN/LOSS for
    // feature rows (the corners/first5 analytics read that vocabulary),
    // lowercase for ranking rows. A legacy row whose picks were all VOID/PUSH
    // (no source ever had the stats) grades as a loss: unverifiable picks are
    // MISSes, so its row is a loss — it stops stranding at outcome='pending'
    // with pending=0.
    let hits = 0;
    let misses = 0;
    for (const p of detail) {
      const label = String(p.outcome ?? "PENDING").toUpperCase();
      if (label === "HIT") hits++;
      else if (label !== "PENDING") misses++; // MISS/VOID/PUSH → binary MISS
    }
    const outcome = rowGradeFor(row.feature, hits, misses, detail.length);
    if (!outcome) continue;
    try {
      const countersChanged = hits !== row.hits || misses !== row.misses;
      // Guarded write: only stamp rows still 'pending' so a concurrent run
      // can never settle the same row twice.
      const changed = await db
        .update(performanceLog)
        .set({
          outcome,
          ...(countersChanged
            ? { hits, misses, accuracy: hits + misses > 0 ? hits / (hits + misses) : row.accuracy }
            : {}),
        })
        .where(and(
          eq(performanceLog.id, row.id),
          eq(performanceLog.outcome, "pending"),
          eq(performanceLog.pending, 0),
          eq(performanceLog.hits, row.hits),
          eq(performanceLog.misses, row.misses),
          sql`${performanceLog.top10Detail} = ${JSON.stringify(row.top10Detail)}::jsonb`,
        ))
        .returning({ id: performanceLog.id });
      if (!changed[0]) continue;
      tallies.stamped++;
      tallies[outcome.toLowerCase() as "win" | "loss" | "push"]++;
    } catch (err) {
      // This used to be a silent catch. The consequence was silent data
      // corruption, not a lost log line: the row's outcome column never moved
      // off 'pending', and every UI reads `outcome`, so a finished match kept
      // displaying as PENDING forever with no trace of why the stamp failed.
      // The failure is counted and reported in the run summary below.
      //
      // The capture is CAPPED deliberately. The sweep limit defaults to 100,000
      // rows, so a persistent failure (dead connection, revoked grant) would
      // otherwise attempt 100,000 more writes into error_log — each of which
      // would also fail — and turn a partial failure into a maxDuration timeout.
      // The first few are recorded; the rest are counted and reported.
      tallies.failed++;
      if (tallies.failed <= CAPTURE_LIMIT) {
        await captureError("cron/settle:backfillStaleOutcomes", err, {
          context: { performanceLogId: row.id, eventId: row.eventId, outcome },
        });
      }
    }
  }
  console.log(
    `[Settle][backfill] Stamped ${tallies.stamped} stale outcome rows ` +
      `(${tallies.win} win, ${tallies.loss} loss, ${tallies.push} push, ` +
      `${tallies.failed} FAILED).`,
  );
  if (tallies.failed > 0) {
    console.error(
      `[Settle][backfill] ${tallies.failed} row(s) could NOT be stamped and are still ` +
        `showing as PENDING. ${Math.min(tallies.failed, CAPTURE_LIMIT)} recorded in error_log` +
        `${tallies.failed > CAPTURE_LIMIT ? `, ${tallies.failed - CAPTURE_LIMIT} suppressed to avoid a write storm` : ""}.`,
    );
  }
  return tallies;
}

/**
 * Historical normalization to BINARY outcomes (Visionary mandate).
 *
 * Picks settled before the mandate stored VOID and PUSH labels; the mandate
 * says every pick is either a HIT or a MISS, with unverifiable → MISS. This
 * idempotent pass rewrites the stored history so no VOID/PUSH survives:
 *
 *   · performance_log: VOID/PUSH picks in top10_detail → MISS (row recounted
 *     and re-graded with rowGradeFor; settled_by_breakdown key
 *     "void:no-data" → "no-data"; per-pick settledBy label renamed too),
 *   · daily_picks: VOID/PICKS picks → MISS (hits/misses recounted; settledBy
 *     "void:no-data" → "no-data"),
 *   · value_bet_log: outcome "void" → "lost" (the refund is reversed:
 *     actualReturn 0, pnl = −stake).
 *
 * Saved-slip (accumulator) HISTORY is deliberately untouched: those statuses
 * were settled as financial records under the old refund rules — going
 * forward, processAccumulator maps void legs to lost, so no new slip can
 * settle with a void leg.
 *
 * Selects only rows that still contain a legacy label, so re-runs find zero
 * work once normalized.
 */
export async function normalizeBinaryOutcomes(force = false): Promise<{
  performanceRows: number;
  dailyRows: number;
  valueBets: number;
  failed: number;
}> {
  const tallies = { performanceRows: 0, dailyRows: 0, valueBets: 0, failed: 0 };
  const CAP = CAPTURE_LIMIT;

  // ── performance_log ────────────────────────────────────────────────────────
  const legacyDetail = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${performanceLog.top10Detail}) AS pick WHERE pick->>'outcome' IN ('VOID','PUSH'))`;
  const legacyBreakdown = sql`EXISTS (SELECT 1 FROM jsonb_each_text(${performanceLog.settledByBreakdown}) AS entry WHERE entry.key = 'void:no-data')`;
  const legacyGrade = inArray(performanceLog.outcome, ["VOID", "void", "PUSH", "push"]);
  let perfRows: Array<typeof performanceLog.$inferSelect> = [];
  try {
    perfRows = await db
      .select()
      .from(performanceLog)
      .where(or(legacyDetail, legacyBreakdown, legacyGrade))
      .limit(SWEEP_LIMIT(force));
  } catch (err) {
    await captureError("cron/settle:normalizeBinaryOutcomes:select", err, {});
    return tallies;
  }

  for (const row of perfRows) {
    try {
      const detail = Array.isArray(row.top10Detail)
        ? (row.top10Detail as Array<Record<string, unknown>>)
        : [];
      let detailChanged = false;
      let hits = 0;
      let misses = 0;
      let pendingCount = 0;
      const mapped = detail.map((entry) => {
        const isPick = !!entry && typeof entry === "object"
          && ("name" in entry || "selection" in entry || "market" in entry)
          && !("settlementAbandoned" in entry);
        if (!isPick) return entry;
        let next = entry;
        if (next.settledBy === "void:no-data") {
          next = { ...next, settledBy: "no-data" };
          detailChanged = true;
        }
        const label = String(next.outcome ?? "PENDING").toUpperCase();
        if (label === "HIT") {
          hits++;
          return next;
        }
        if (label === "PENDING") {
          pendingCount++;
          return next;
        }
        // VOID / PUSH / anything else non-binary → MISS.
        detailChanged = true;
        misses++;
        return { ...next, outcome: "MISS" };
      });

      let breakdown = row.settledByBreakdown as Record<string, number> | null;
      let breakdownChanged = false;
      if (breakdown && typeof breakdown === "object" && breakdown["void:no-data"] != null) {
        const { ["void:no-data"]: noData, ...rest } = breakdown;
        breakdown = { ...rest, "no-data": (rest["no-data"] ?? 0) + noData };
        breakdownChanged = true;
      }

      const grade = pendingCount === 0
        ? rowGradeFor(row.feature, hits, misses, mapped.length)
        : null;
      if (!detailChanged && !breakdownChanged && (grade ?? row.outcome) === row.outcome) {
        continue;
      }
      const changed = await db
        .update(performanceLog)
        .set({
          top10Detail: mapped,
          ...(pendingCount === 0
            ? {
                hits,
                misses,
                accuracy: hits + misses > 0 ? hits / (hits + misses) : row.accuracy,
                ...(grade && grade !== row.outcome ? { outcome: grade } : {}),
              }
            : {}),
          ...(breakdownChanged ? { settledByBreakdown: breakdown } : {}),
        })
        .where(and(
          eq(performanceLog.id, row.id),
          sql`${performanceLog.outcome} IS NOT DISTINCT FROM ${row.outcome}`,
          sql`${performanceLog.top10Detail} = ${JSON.stringify(row.top10Detail)}::jsonb`,
        ))
        .returning({ id: performanceLog.id });
      if (changed[0]) tallies.performanceRows++;
    } catch (err) {
      tallies.failed++;
      if (tallies.failed <= CAP) {
        await captureError("cron/settle:normalizeBinaryOutcomes:performance", err, {
          context: { performanceLogId: row.id, eventId: row.eventId },
        });
      }
    }
  }

  // ── daily_picks ────────────────────────────────────────────────────────────
  const legacyDaily = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${dailyPicks.picks}) AS pick WHERE pick->>'outcome' IN ('VOID','PUSH') OR pick->>'settledBy' = 'void:no-data')`;
  let dailyRows: Array<typeof dailyPicks.$inferSelect> = [];
  try {
    dailyRows = await db.select().from(dailyPicks).where(legacyDaily).limit(SWEEP_LIMIT(force));
  } catch (err) {
    await captureError("cron/settle:normalizeBinaryOutcomes:dailySelect", err, {});
    return tallies;
  }
  for (const row of dailyRows) {
    try {
      const picks = Array.isArray(row.picks) ? (row.picks as Array<Record<string, unknown>>) : [];
      let hits = 0;
      let misses = 0;
      const mapped = picks.map((pick) => {
        let next = pick;
        if (next.settledBy === "void:no-data") next = { ...next, settledBy: "no-data" };
        const label = String(next.outcome ?? "PENDING").toUpperCase();
        if (label === "HIT") {
          hits++;
          return next;
        }
        if (label === "PENDING") return next;
        misses++;
        return { ...next, outcome: "MISS" };
      });
      const changed = await db
        .update(dailyPicks)
        .set({ picks: mapped, hits, misses })
        .where(and(
          eq(dailyPicks.id, row.id),
          sql`${dailyPicks.picks} = ${JSON.stringify(row.picks)}::jsonb`,
        ))
        .returning({ id: dailyPicks.id });
      if (changed[0]) tallies.dailyRows++;
    } catch (err) {
      tallies.failed++;
      if (tallies.failed <= CAP) {
        await captureError("cron/settle:normalizeBinaryOutcomes:daily", err, {
          context: { dailyPicksId: row.id },
        });
      }
    }
  }

  // ── value_bet_log ──────────────────────────────────────────────────────────
  let voidBets: Array<typeof valueBetLog.$inferSelect> = [];
  try {
    voidBets = await db
      .select()
      .from(valueBetLog)
      .where(eq(valueBetLog.outcome, "void"))
      .limit(SWEEP_LIMIT(force));
  } catch (err) {
    await captureError("cron/settle:normalizeBinaryOutcomes:valueBetSelect", err, {});
    return tallies;
  }
  for (const bet of voidBets) {
    try {
      const stake = Number(bet.stake ?? 0);
      const changed = await db
        .update(valueBetLog)
        .set({ outcome: "lost", actualReturn: 0, pnl: -stake })
        .where(and(
          eq(valueBetLog.id, bet.id),
          eq(valueBetLog.outcome, "void"),
        ))
        .returning({ id: valueBetLog.id });
      if (changed[0]) tallies.valueBets++;
    } catch (err) {
      tallies.failed++;
      if (tallies.failed <= CAP) {
        await captureError("cron/settle:normalizeBinaryOutcomes:valueBet", err, {
          context: { valueBetId: bet.id },
        });
      }
    }
  }

  console.log(
    `[Settle][normalize] Binary outcomes: ${tallies.performanceRows} performance row(s), ` +
      `${tallies.dailyRows} daily-pick row(s), ${tallies.valueBets} value bet(s) rewritten; ` +
      `${tallies.failed} FAILED.`,
  );
  return tallies;
}

/** Exported for tests — the cron sweeps it through runAllLeagueSettlement(). */
export async function refreshPendingPerformanceRows(
  force = false,
  scope?: { eventId?: string; reopenVoid?: boolean },
): Promise<PerformanceRefreshResult> {
  // Feature-agnostic by design. The only gate on this pass is the per-row
  // `pending` market counter, so it sweeps EVERY row that still has unsettled
  // Top-10 markets — ranking-mode rows (feature IS NULL, the vast majority)
  // and dedicated feature rows ('corners' / 'first5') alike. `feature` is
  // carried in the projection purely so the log below can break the sweep down
  // by pick family; it is deliberately NOT part of the WHERE clause. Rows whose
  // market family needs different evaluation are separated further down, in the
  // settlement logic, never here in the row selection.
  //
  // `scope.eventId` narrows the sweep to ONE match — the settle-on-arrival
  // path (ensureSettled) uses it so a match view or dashboard load settles
  // exactly the rows for that match, with the identical WHERE predicate the
  // full sweep applies. Unscoped calls (the cron sweep) are unchanged.
  //
  // `scope.reopenVoid` is the historical-backfill mode (scripts/backfill-
  // settlement.ts): in addition to the pending sweep it selects rows already
  // at pending=0 whose detail still holds legacy VOID picks — grace-voided
  // under the pre-mandate rules because no provider had the stats when they
  // first settled — and runs them through the SAME provider chain once more.
  // BINARY ACCOUNTABILITY: late-arriving stats flip the pick to HIT; still-
  // no-data picks past grace become MISS with the no-data provenance stamp
  // (settledBy = no-data); pre-grace they reopen as transient PENDING. A
  // stored VOID can never survive the pass. The mode is monotonic for
  // already-settled HIT/MISS picks and never runs from the cron or
  // settle-on-arrival paths — both keep the exact pending-only predicate.
  const reopenVoid = scope?.reopenVoid === true;
  const pendingPredicate = gt(performanceLog.pending, 0);
  const voidReopenPredicate = and(
    eq(performanceLog.pending, 0),
    sql`jsonb_typeof(${performanceLog.top10Detail}) = 'array'`,
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${performanceLog.top10Detail}) AS pick WHERE pick->>'outcome' = 'VOID')`,
  );
  const rowPredicate = reopenVoid ? or(pendingPredicate, voidReopenPredicate) : pendingPredicate;
  const rows = await db
    .select()
    .from(performanceLog)
    .where(
      scope?.eventId
        ? and(rowPredicate, eq(performanceLog.eventId, scope.eventId))
        : rowPredicate,
    )
    .limit(SWEEP_LIMIT(force));
  const result: PerformanceRefreshResult = { resolved: 0, voided: 0, win: 0, loss: 0, push: 0, matches: 0 };

  // Debug: the exact sweep size plus its feature breakdown, so a run that
  // refreshes nothing can be told apart at a glance — "no pending rows to
  // sweep" vs "rows found, but every one bailed out further down the loop".
  const byFeature = rows.reduce<Record<string, number>>((acc, row) => {
    const key = row.feature ?? "regular (feature=NULL)";
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    `[Settle][refresh] Found ${rows.length} ${reopenVoid ? "pending + VOID-reopen" : "pending"} performance rows to refresh` +
      (rows.length > 0
        ? ` — ${Object.entries(byFeature).map(([feature, n]) => `${feature}: ${n}`).join(", ")}`
        : ""),
  );

  // Fast path for settle-on-arrival: nothing pending in this scope means
  // zero rows would be processed below — skip the results-provider walk
  // entirely (an empty sweep would otherwise still run its fallback lookups,
  // and this path fires on every match view / dashboard load).
  if (rows.length === 0) return result;

  const resolvedByLeague: Record<string, number> = {};

  // Resolve every pending match's FINAL SCORE through the fixed summary-first
  // lookup — the same fetchSettlementResults PR #103 rewrote — instead of the
  // old scoreboard-only path (which read the row's own stored score and asked
  // ESPN under the row's stored league slug). Each performance row is fed in
  // as a daily-pick-shaped probe so the provider indexes the match by event id
  // AND "Home vs Away" label, with the ESPN slug derived FROM THE MATCH
  // (competition name first, stored slug second). That is the piece that makes
  // a Champions League row resolve as `uefa.champions` even when its stored
  // slug is stale, namespaced, "all" or blank.
  let resultsProvider: ResultsProvider | null = null;
  try {
    resultsProvider = await fetchSettlementResults({
      accumulators: [],
      valueBets: [],
      dailyPicks: rows.map((row) => ({
        id: row.id,
        eventId: row.eventId,
        leagueSlug: row.leagueSlug,
        league: row.competitionName ?? row.league,
        match: row.matchLabel,
        pickDate: row.matchDate,
      })) as unknown as SettlementQueues["dailyPicks"],
    });
  } catch (err) {
    console.warn("[Settle][refresh] Summary-first result lookup failed — falling back to stored scores:", err);
  }

  for (const row of rows) {
    // Feature products use their dedicated resolver and are never ranked A/B/C/D;
    // the refresh's generic evaluator uses B only to reconstruct market metadata.
    // Regular ranking rows must carry an explicit known A/B/C/D mode.
    const rankingMode = row.feature != null ? "B" : toMode(row.rankingMode);
    if (!rankingMode) {
      console.warn(
        `[Settle][refresh] Skipped ${row.matchLabel} (event ${row.eventId}) — ` +
        `unknown ranking mode ${JSON.stringify(row.rankingMode)}.`,
      );
      continue;
    }

    try {
      console.log(`[Settle][refresh] Fetching result for ${row.matchLabel} (event ${row.eventId})`);
      const lookedUp = resultsProvider?.find(row.eventId, row.matchLabel);

      // Only a source-confirmed result is usable. New pre-match rows have NULL
      // scores; legacy/manual numbers remain unverified until a trusted provider
      // independently returns the final score. In particular, 0-0 is valid only
      // when it came from that provider, never from a placeholder.
      const storedVerifiedScore = verifiedActualScore(row);
      if (!lookedUp && !storedVerifiedScore) {
        console.log(
          `[Settle][refresh] Waiting for a verified result for ${row.matchLabel} (event ${row.eventId}); ` +
          `current result state is ${row.actualResultStatus}.`,
        );
        continue;
      }

      // Prefer the row's own fixture only when its stored score has already
      // been verified; otherwise rebuild it from the fresh provider result.
      let fx = fixtureFromPerformanceRow(row);
      if (!fx && lookedUp) fx = fixtureFromResult(row, lookedUp);
      if (!fx) {
        console.log(
          `[Settle][refresh] Skipped ${row.matchLabel} (event ${row.eventId}) — no leagueSlug on the row ` +
          `and the summary-first lookup has no result for this match yet`,
        );
        continue;
      }
      const pred = await runOracleWithStandings(fx, { rankingMode });
      if (!pred) {
        console.log(
          `[Settle][refresh] Skipped ${row.matchLabel} (event ${row.eventId}) — oracle returned no prediction`,
        );
        continue;
      }

      // The real final score + league slug come from the summary-first lookup.
      // When the provider cannot see the match (not finished anywhere yet, or
      // a non-ESPN event with no summary endpoint) fall back to the row's own
      // stored score so the multi-source boxscore below still resolves stat
      // markets, and the 24h grace pass can still VOID what no source has.
      const matchResult: MatchResult = lookedUp
        ? {
            eventId:    lookedUp.eventId,
            leagueSlug: lookedUp.leagueSlug,
            date:       lookedUp.date || row.matchDate,
            kickoffAt:  lookedUp.kickoffAt,
            homeName:   lookedUp.homeName,
            awayName:   lookedUp.awayName,
            homeScore:  lookedUp.homeScore,
            awayScore:  lookedUp.awayScore,
            resultSource: lookedUp.resultSource ?? "settlement-provider",
          }
        : {
            eventId:    fx.id,
            leagueSlug: fx.leagueSlug,
            date:       row.matchDate,
            homeName:   row.homeTeam,
            awayName:   row.awayTeam,
            homeScore:  storedVerifiedScore!.homeScore,
            awayScore:  storedVerifiedScore!.awayScore,
            resultSource: row.actualResultSource ?? "previously-verified",
          };
      if (lookedUp) {
        console.log(`[Settle][refresh] ESPN summary returned: home ${lookedUp.homeScore}, away ${lookedUp.awayScore}`);
        // Keep the reconstructed fixture's score in sync so the engine's own
        // evaluator (evaluateFinishedMatch) sees the real final score too.
        fx.home.score = String(lookedUp.homeScore);
        fx.away.score = String(lookedUp.awayScore);
      }

      // FULL boxscore supply for settlement: the summary-first ESPN boxscore
      // (getSettlementBoxscore asks under the match's own derived league slug)
      // plus the 14-source canonical match-stat walk (first-wins and
      // memo-cached, so repeated settlement runs never re-fetch). FBref and
      // TheSportsDB stats are not registered; TheSportsDB's separate fixture,
      // profile, and crest consumers remain untouched.
      const boxscoreOutcome = await getSettlementBoxscore(matchResult);
      const canonicalStats = boxscoreOutcome.stats;
      // Event-feed enrichment (Phase 2): half-split and consecutive-goals
      // detail rows settle from the real timeline when it agrees with the
      // final score; otherwise the registry keeps its grace-window contract.
      const feedNeeded = (row.top10Detail as Array<{ name?: string }>)
        .some((p) => marketNeedsEventFeed(p.name));
      if (feedNeeded) {
        const raw = await fetchEspnEventFeed(matchResult.leagueSlug, matchResult.eventId);
        const derived = raw ? deriveEventFeed(raw.events, raw.teamSideById) : null;
        if (feedMatchesScore(derived, matchResult.homeScore, matchResult.awayScore)) {
          matchResult.goals = derived.goals;
          matchResult.halftime = derived.halftime;
        }
      }
      const boxscore = statsToBoxscore(canonicalStats);
      evaluateFinishedMatch(fx, pred, boxscore);

      // Merge fresh outcomes into the stored detail, keeping original fields.
      const fresh = new Map(
        pred.top10.map((m) => [`${m.name}|${m.selection}`, m.outcome ?? "PENDING"]),
      );
      // Markets the ESPN boxscore key space cannot see (throw-ins, goal
      // kicks, saves …) get a second resolution pass through the settlement
      // evaluator against the canonical multi-source stats. Whatever still
      // cannot be resolved is decided by the 24h grace window: recent games
      // wait for late data (PENDING), older ones finalize as MISS — binary
      // accountability, never VOID — so no finished match can keep a market
      // pending forever.
      const graceElapsed = statsGraceElapsed(matchResult);
      const newlyResolved: string[] = [];
      const rowTallies = { win: 0, loss: 0, push: 0 };
      // Per-pick provenance (Phase 2): which source decided each outcome.
      const registryResult = {
        homeName: matchResult.homeName,
        awayName: matchResult.awayName,
        homeScore: matchResult.homeScore,
        awayScore: matchResult.awayScore,
        goals: matchResult.goals,
        halftime: matchResult.halftime ?? null,
      };
      const fieldSources = canonicalStats?.metadata.fieldSources ?? null;
      const stampSettledBy = (
        p: { name: string; selection: string; marketId?: string | null },
        label: "HIT" | "MISS",
        evaluation?: { outcome: "won" | "lost" | "void" | "pending"; push?: boolean; reason?: "no-data" },
      ): string | undefined => {
        const definition = resolveMarketDefinition(
          { marketId: p.marketId ?? null, marketName: p.name, selection: p.selection },
          registryResult,
        );
        const labelOutcome = label === "HIT" ? "won" : "lost";
        return settledByFor({
          requiredStats: definition?.requiredStats ?? [],
          outcome: evaluation?.outcome ?? labelOutcome,
          // The evaluation (run for PENDING and legacy VOID/PUSH picks alike)
          // carries "no-data" when the MISS is a grace no-data miss; picks the
          // fresh result map resolved carry no reason, so provenance falls
          // through to the deciding source.
          reason: evaluation?.reason,
          stats: canonicalStats,
          fieldSources,
          resultSource: matchResult.resultSource,
          goalsFromFeed: matchResult.goals !== undefined,
          halftimeFromFeed: matchResult.halftime != null,
          fallbackSource: boxscoreOutcome.source,
        }) ?? undefined;
      };
      const detail = (row.top10Detail as Array<{ name: string; selection: string; outcome?: string; marketId?: string | null; settledBy?: string }>)
        .map((p) => {
          const previous = p.outcome ?? "PENDING";
          // Monotonic binary grades: a pick already stamped HIT or MISS is
          // never re-graded — a thinner boxscore walk on a later sweep must
          // not downgrade a settled pick (this downgrade was how HITs turned
          // into VOIDs on re-sweeps). PENDING and legacy VOID/PUSH labels are
          // re-evaluated against fresh data every run.
          const keepSettled = previous === "HIT" || previous === "MISS";
          let outcome = keepSettled
            ? previous
            : fresh.get(`${p.name}|${p.selection}`) ?? previous ?? "PENDING";
          let evaluation: { outcome: "won" | "lost" | "void" | "pending"; push?: boolean; reason?: "no-data" } | undefined;
          if (outcome === "PENDING" || outcome === "VOID" || outcome === "PUSH") {
            evaluation = evaluateLegDetailed(
              { marketId: p.marketId ?? null, marketName: p.name, selection: p.selection },
              matchResult,
              canonicalStats,
            );
            // Binary accountability: won → HIT; lost, line-push void and
            // no-data past grace → MISS. No-data BEFORE the grace window is
            // transient PENDING (the window is what lets late stats arrive);
            // a kernel "pending" likewise reopens the pick rather than ever
            // writing a stored VOID/PUSH back out.
            if (evaluation.outcome === "won") outcome = "HIT";
            else if (evaluation.outcome === "lost") outcome = "MISS";
            else if (evaluation.outcome === "void") {
              outcome = evaluation.reason === "no-data" && !graceElapsed ? "PENDING" : "MISS";
            } else {
              outcome = "PENDING";
            }
            if (outcome === "PENDING" && graceElapsed) outcome = "MISS";
          }
          if (outcome !== previous) {
            newlyResolved.push(`${p.name}: ${performanceStatusLabel(outcome)}`);
            if (outcome === "HIT") rowTallies.win++;
            else if (outcome === "MISS") rowTallies.loss++;
          }
          const terminal = outcome === "HIT" || outcome === "MISS";
          const settledBy = terminal && (outcome !== previous || p.settledBy === undefined)
            ? stampSettledBy(p, outcome as "HIT" | "MISS", evaluation)
            : p.settledBy;
          return { ...p, outcome, ...(settledBy ? { settledBy } : {}) };
        });

      // Row-level rollup for the coverage dashboard (/api/coverage).
      const settledByBreakdown: Record<string, number> = {};
      for (const p of detail) {
        if (p.settledBy) settledByBreakdown[p.settledBy] = (settledByBreakdown[p.settledBy] ?? 0) + 1;
      }

      const hits    = detail.filter((p) => p.outcome === "HIT").length;
      const misses  = detail.filter((p) => p.outcome === "MISS").length;
      const pending = detail.filter((p) => p.outcome === "PENDING" || !p.outcome).length;
      const decided = hits + misses;

      // Once every market is settled, stamp the ROW-level outcome so the UI
      // (which reads `outcome`) stops showing the finished match as PENDING.
      // Binary accountability: the grade comes straight from the hit/miss
      // split (uppercase for feature rows, lowercase for ranking rows) —
      // including legacy detail whose picks were all VOID (hits = misses = 0),
      // which grades as a loss because unverifiable picks are MISSes.
      const rowOutcome = pending === 0
        ? rowGradeFor(row.feature, hits, misses, detail.length)
        : null;
      // Re-open mode also re-stamps rows whose grade must MOVE (a legacy
      // VOID row → win/loss/push once its picks are re-graded binary).
      // Normal mode keeps the original
      // pending-only stamp so a settled row's grade is never rewritten.
      const stampOutcome =
        rowOutcome &&
        (reopenVoid
          ? (row.outcome ?? "pending") !== rowOutcome
          : (row.outcome ?? "pending") === "pending")
          ? { outcome: rowOutcome }
          : {};

      const homeScoreSnapshot = row.homeScore === null
        ? isNull(performanceLog.homeScore)
        : eq(performanceLog.homeScore, row.homeScore);
      const awayScoreSnapshot = row.awayScore === null
        ? isNull(performanceLog.awayScore)
        : eq(performanceLog.awayScore, row.awayScore);
      const updated = await db.update(performanceLog).set({
        top10Detail: detail,
        settledByBreakdown: Object.keys(settledByBreakdown).length > 0 ? settledByBreakdown : null,
        hits, misses, pending,
        homeScore: matchResult.homeScore,
        awayScore: matchResult.awayScore,
        ...(lookedUp ? {
          actualResultStatus: "verified",
          actualResultSource: matchResult.resultSource ?? "settlement-provider",
          actualResultVerifiedAt: new Date(),
          actualResultReason: null,
        } : {}),
        accuracy: decided > 0 ? hits / decided : row.accuracy,
        ...stampOutcome,
      }).where(and(
        eq(performanceLog.id, row.id),
        // Re-open mode intentionally drops the pending>0 guard — the row is
        // pending=0 by definition. The complete JSON snapshot + result-status
        // + score guards below remain the CAS core either way.
        ...(reopenVoid ? [] : [gt(performanceLog.pending, 0)]),
        eq(performanceLog.actualResultStatus, row.actualResultStatus),
        homeScoreSnapshot,
        awayScoreSnapshot,
        // The provider calls above may take minutes. Compare the complete JSON
        // snapshot as well as pending>0 so a concurrent resolver's detail edits
        // cannot be overwritten by this stale selection.
        sql`${performanceLog.top10Detail} = ${JSON.stringify(row.top10Detail)}::jsonb`,
      )).returning({ id: performanceLog.id });
      if (!updated[0]) {
        console.info(
          `[Settle][refresh] Skipped write for ${row.matchLabel} (event ${row.eventId}); ` +
          "the row changed or settled during the provider lookup.",
        );
        continue;
      }

      const resolved = Math.max(0, row.pending - pending);
      result.resolved += resolved;
      result.win += rowTallies.win;
      result.loss += rowTallies.loss;
      result.push += rowTallies.push;
      if (newlyResolved.length > 0) {
        result.matches++;
        // Per-market settlement log (Part 4).
        console.log(`[Settle] ${row.matchLabel} — ${newlyResolved.join(", ")}`);
      }
      if (resolved > 0) {
        const label = LEAGUE_MAP[row.leagueSlug ?? ""]?.name ?? row.competitionName ?? row.league;
        resolvedByLeague[label] = (resolvedByLeague[label] ?? 0) + resolved;
      }
    } catch (err) {
      // A failed row must never vanish invisibly: surface it in the server
      // logs and the error_log so a permanently stuck `pending` row can be
      // diagnosed instead of silently re-swept forever.
      await captureError("cron/settle:refreshPendingPerformanceRows:row", err, {
        context: {
          rowId: row.id,
          eventId: row.eventId,
          matchLabel: row.matchLabel,
          rankingMode: row.rankingMode,
        },
      });
    }
  }
  for (const [league, resolved] of Object.entries(resolvedByLeague)) {
    console.log(`[Settle] Resolved ${resolved} pending bets for ${league}`);
  }
  return result;
}

// ─── Task 2: multi-source settlement of every pending tracked item ───────────

interface SettlePass {
  dailyPicks: number;
  valueBets: number;
  accumulators: number;
  won: number;
  lost: number;
  void: number;
  push: number;
  stillPending: number;
  failed: number;
  /** Per-MARKET outcome tally across every row this pass evaluated. */
  markets: { resolved: number; win: number; loss: number; push: number; void: number; pending: number };
  /** Distinct finished matches touched by this pass. */
  matches: number;
  /** Pending markets on matches already past the 24h grace (expected: 0). */
  stuckPending: number;
  resolvedByLeague: Record<string, number>;
}

function namesLooseMatch(a: string, b: string): boolean {
  const na = a.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const nb = b.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

/** Seed finished results from the live fixture-feed catalogue (all competitions). */
async function seedResultsFromFixtureFeed(): Promise<MatchResult[]> {
  const feed = await fixturesGET(new Request("http://gigi.local/api/fixtures?days=3&stats=0")).catch(
    (err) => {
      console.warn("[Settle] Fixture-feed result seed failed:", err);
      return null;
    },
  );
  if (!feed || !feed.ok) return [];
  const payload = (await feed.json()) as { fixtures?: FixtureLite[] };
  const results: MatchResult[] = [];
  for (const fx of payload.fixtures ?? []) {
    const result = resultFromFixture(fx);
    // Keep the exact kickoff timestamp so the 24h stats-void grace measures
    // from the real final whistle (resultFromFixture truncates the date).
    if (result) results.push({ ...result, kickoffAt: fx.date });
  }
  console.log(`[Settle] Seeded ${results.length} finished results from the fixture-feed catalogue`);
  return results;
}

function matchFeedResult(
  seeded: MatchResult[],
  eventId: string,
  leagueSlug: string,
  matchLabel: string,
  matchDate: string,
): MatchResult | null {
  const byId = seeded.find((r) => r.eventId === eventId);
  if (byId) return byId;
  const home = matchLabel.split(" vs ")[0]?.trim() ?? "";
  const away = matchLabel.split(" vs ")[1]?.trim() ?? "";
  const day = matchDate.slice(0, 10);
  const slug = canonicalLeagueSlug(leagueSlug);
  return (
    seeded.find((r) => {
      const sameDay = !day || r.date.slice(0, 10) === day;
      const sameSlug = !slug || canonicalLeagueSlug(r.leagueSlug) === slug;
      return sameDay && sameSlug && namesLooseMatch(r.homeName, home) && namesLooseMatch(r.awayName, away);
    }) ?? null
  );
}

async function settlePendingAcrossAllSources(force = false): Promise<SettlePass> {
  const queues = await getPendingSettlementItems({
    accumulators: SWEEP_LIMIT(force),
    dailyPicks:   SWEEP_LIMIT(force),
    valueBets:    SWEEP_LIMIT(force),
  });

  const seeded = await seedResultsFromFixtureFeed();

  const cache = new Map<string, MatchResult | null>();
  const resolve = async (eventId: string, leagueSlug: string, matchLabel: string, matchDate: string) => {
    const key = `${leagueSlug}|${eventId}`;
    if (!cache.has(key)) {
      const fromFeed = matchFeedResult(seeded, eventId, leagueSlug, matchLabel, matchDate);
      cache.set(
        key,
        fromFeed ??
          (await lookupMultiSourceResult({ eventId, leagueSlug, matchLabel, matchDate })),
      );
    }
    return cache.get(key) ?? null;
  };

  // Full boxscore, cache-first (settlement memo → aggregator cache → the
  // multi-source walk). Memoised per match, so repeated settlement runs and
  // multi-leg slips never re-fetch the same fixture.
  const matchesTouched = new Set<string>();
  const resolveStats = async (result: MatchResult | null) => {
    if (!result) return null;
    return (await getSettlementBoxscore(result)).stats;
  };

  // Event-feed enrichment (Phase 2): consecutive-goals, Goal-in-Both-Halves
  // and 1H/2H legs need the real goal sequence plus the halftime split;
  // without them they ride the 24h grace window to a no-data VOID. Fetched at
  // most once per match, only when a market in the batch declares the input.
  const eventFeedCache = new Map<string, EventFeed | null>();
  const resolveEventFeed = async (result: MatchResult): Promise<EventFeed | null> => {
    const key = `${result.leagueSlug}|${result.eventId}`;
    if (!eventFeedCache.has(key)) {
      const raw = await fetchEspnEventFeed(result.leagueSlug, result.eventId);
      const derived = raw ? deriveEventFeed(raw.events, raw.teamSideById) : null;
      eventFeedCache.set(
        key,
        feedMatchesScore(derived, result.homeScore, result.awayScore) ? derived : null,
      );
    }
    return eventFeedCache.get(key) ?? null;
  };
  /** A copy of the result enriched with goals/halftime when a market needs it. */
  const withEventFeed = async (
    result: MatchResult,
    markets: Array<string | null | undefined>,
  ): Promise<MatchResult> => {
    if (!markets.some(marketNeedsEventFeed)) return result;
    const feed = await resolveEventFeed(result);
    return feed ? { ...result, goals: feed.goals, halftime: feed.halftime } : result;
  };

  const pass: SettlePass = {
    dailyPicks: 0, valueBets: 0, accumulators: 0, won: 0, lost: 0, void: 0, push: 0,
    stillPending: 0, failed: 0, stuckPending: 0, matches: 0,
    markets: { resolved: 0, win: 0, loss: 0, push: 0, void: 0, pending: 0 },
    resolvedByLeague: {},
  };
  const recordResolved = (leagueSlug: string | null | undefined) => {
    const label = LEAGUE_MAP[leagueSlug ?? ""]?.name ?? leagueSlug ?? "Unknown League";
    pass.resolvedByLeague[label] = (pass.resolvedByLeague[label] ?? 0) + 1;
  };
  /** Count one MARKET outcome (per-market, unlike the row counters above). */
  const countMarket = (
    result: MatchResult | null,
    evaluation: ReturnType<typeof evaluateLegDetailed>,
  ): void => {
    pass.markets.pending += evaluation.outcome === "pending" ? 1 : 0;
    if (evaluation.outcome === "pending") {
      // Past the grace window a pending market is stuck — evaluateLegDetailed
      // escalates those to VOID, so this branch is a regression alarm only.
      if (result && statsGraceElapsed(result)) pass.stuckPending++;
      return;
    }
    pass.markets.resolved++;
    if (result) matchesTouched.add(`${result.leagueSlug}|${result.eventId}`);
    if (evaluation.outcome === "won") pass.markets.win++;
    else if (evaluation.outcome === "lost") pass.markets.loss++;
    else if (evaluation.push) pass.markets.push++;
    else pass.markets.void++;
  };
  /** `[Settle] Arsenal vs Chelsea — Market A: WIN, Market B: VOID (no stats)` */
  const logMarkets = (matchLabel: string, parts: string[]): void => {
    if (parts.length > 0) console.log(`[Settle] ${matchLabel} — ${parts.join(", ")}`);
  };

  // ── Daily picks ─────────────────────────────────────────────────────────────
  for (const row of queues.dailyPicks) {
    try {
      if (!row.eventId || !row.leagueSlug) { pass.stillPending++; continue; }
      const result = await resolve(row.eventId, row.leagueSlug, row.match, row.pickDate);
      if (!result || !Array.isArray(row.picks) || row.picks.length === 0) { pass.stillPending++; continue; }
      const stats = await resolveStats(result);
      const settledResult = await withEventFeed(
        result,
        row.picks.map((raw) => {
          const pick = raw as { name?: string; marketName?: string };
          return pick.marketName ?? pick.name;
        }),
      );

      const picks = row.picks.map((raw) => {
        const pick = raw as { name?: string; marketName?: string; selection?: string; outcome?: string };
        const marketName = pick.marketName ?? pick.name;
        const evaluation = evaluateLegDetailed(
          { marketName, selection: pick.selection },
          settledResult,
          stats,
        );
        countMarket(result, evaluation);
        const stored =
          evaluation.outcome === "won" ? "HIT" :
          evaluation.outcome === "lost" ? "MISS" :
          evaluation.push ? "PUSH" : evaluation.outcome.toUpperCase();
        // Per-pick provenance: null while pending (kernel contract).
        const definition = resolveMarketDefinition(
          { marketName, selection: pick.selection },
          {
            homeName: settledResult.homeName,
            awayName: settledResult.awayName,
            homeScore: settledResult.homeScore,
            awayScore: settledResult.awayScore,
            goals: settledResult.goals,
            halftime: settledResult.halftime ?? null,
          },
        );
        const settledBy = settledByFor({
          requiredStats: definition?.requiredStats ?? [],
          outcome: evaluation.outcome,
          reason: evaluation.reason,
          stats,
          fieldSources: stats?.metadata.fieldSources ?? null,
          resultSource: settledResult.resultSource,
          goalsFromFeed: settledResult.goals !== undefined,
          halftimeFromFeed: settledResult.halftime != null,
        });
        return {
          pick: { ...pick, outcome: stored, ...(settledBy ? { settledBy } : {}) },
          evaluation,
        };
      });
      // One log line per match listing every market's status (Part 4).
      logMarkets(
        `${result.homeName} vs ${result.awayName}`,
        picks.map(({ pick, evaluation }) =>
          `${(pick.marketName ?? pick.name ?? "Unknown market").trim()}: ${settlementStatusLabel(evaluation)}`,
        ),
      );
      if (picks.some(({ evaluation }) => evaluation.outcome === "pending")) { pass.stillPending++; continue; }

      const hits    = picks.filter(({ evaluation }) => evaluation.outcome === "won").length;
      const misses  = picks.filter(({ evaluation }) => evaluation.outcome === "lost").length;
      const pushes  = picks.filter(({ evaluation }) => evaluation.outcome === "void" && evaluation.push).length;
      const voids   = picks.filter(({ evaluation }) => evaluation.outcome === "void" && !evaluation.push).length;
      const changed = await settleDailyPick(row, {
        hits, misses, voids: voids + pushes,
        homeScore: result.homeScore,
        awayScore: result.awayScore,
        pickResults: picks.map(({ pick }) => pick),
      });
      if (changed) {
        pass.dailyPicks++;
        recordResolved(row.leagueSlug);
        if (hits > 0) pass.won++;
        if (misses > 0) pass.lost++;
        if (voids > 0) pass.void++;
        if (pushes > 0) pass.push++;
      }
    } catch (err) {
      pass.failed++;
      await captureError("cron/settle:multiSource:dailyPick", err, {
        context: { eventId: row.eventId, match: row.match },
      });
    }
  }

  // ── Value bets ──────────────────────────────────────────────────────────────
  for (const row of queues.valueBets) {
    try {
      const result = await resolve(row.eventId, row.leagueSlug, row.match, row.matchDate);
      if (!result) { pass.stillPending++; continue; }
      const stats = await resolveStats(result);
      const settledResult = await withEventFeed(result, [row.marketName]);
      const evaluation = evaluateLegDetailed({ marketName: row.marketName, selection: row.selection }, settledResult, stats);
      countMarket(result, evaluation);
      logMarkets(`${result.homeName} vs ${result.awayName}`, [
        `${(row.marketName ?? "Unknown market").trim()}: ${settlementStatusLabel(evaluation)}`,
      ]);
      if (evaluation.outcome === "pending") { pass.stillPending++; continue; }
      // Line-pushes return the stake exactly like a void — the ledger's
      // vocabulary is won | lost | void; PUSH vs VOID shows in the log + tally.
      const outcome = evaluation.outcome === "won" ? "won" : evaluation.outcome === "lost" ? "lost" : "void";
      const actualReturn = outcome === "won" ? row.stake * row.bookOdds : outcome === "void" ? row.stake : 0;
      const changed = await settleValueBet(row, { outcome, actualReturn, pnl: actualReturn - row.stake });
      if (changed) {
        pass.valueBets++;
        recordResolved(row.leagueSlug);
        if (outcome === "won") pass.won++;
        else if (outcome === "lost") pass.lost++;
        else if (evaluation.push) pass.push++;
        else pass.void++;
      }
    } catch (err) {
      pass.failed++;
      await captureError("cron/settle:multiSource:valueBet", err, {
        context: {
          eventId: row.eventId,
          marketName: row.marketName,
          selection: row.selection,
        },
      });
    }
  }

  // ── Accumulator slips ───────────────────────────────────────────────────────
  for (const slip of queues.accumulators) {
    try {
      if (!Array.isArray(slip.picks) || slip.picks.length === 0) { pass.stillPending++; continue; }
      interface Leg {
        fixtureId?: string; leagueSlug?: string; matchLabel?: string; date?: string;
        marketName?: string; selection?: string; odds?: number | string; outcome?: string;
        bookOdds?: number | string; oddsSource?: string; bookProvider?: string;
      }
      const legs = slip.picks as Leg[];
      const evaluated: Array<{
        leg: Leg;
        outcome: "won" | "lost" | "void" | "pending";
        push: boolean;
        result?: MatchResult | null;
      }> = [];
      const legLabels: string[] = [];

      for (const leg of legs) {
        if (!leg?.fixtureId || !leg?.leagueSlug) {
          const evaluation = { outcome: "pending" as const, push: false };
          countMarket(null, evaluation);
          evaluated.push({ leg, outcome: evaluation.outcome, push: false });
          legLabels.push(`${leg?.matchLabel ?? "Unknown match"} · ${(leg?.marketName ?? "Unknown market").trim()}: PENDING`);
          continue;
        }
        const result = await resolve(leg.fixtureId, leg.leagueSlug, leg.matchLabel ?? "", leg.date ?? "");
        if (!result) {
          const evaluation = { outcome: "pending" as const, push: false };
          countMarket(null, evaluation);
          evaluated.push({ leg, outcome: evaluation.outcome, push: false });
          legLabels.push(`${leg.matchLabel ?? "Unknown match"} · ${(leg.marketName ?? "Unknown market").trim()}: PENDING`);
          continue;
        }
        const stats = await resolveStats(result);
        const legResult = await withEventFeed(result, [leg.marketName]);
        const evaluation = evaluateLegDetailed({ marketName: leg.marketName, selection: leg.selection }, legResult, stats);
        countMarket(result, evaluation);
        legLabels.push(
          `${(leg.matchLabel ?? `${result.homeName} vs ${result.awayName}`)} · ${(leg.marketName ?? "Unknown market").trim()}: ${settlementStatusLabel(evaluation)}`,
        );
        evaluated.push({ leg, outcome: evaluation.outcome, push: evaluation.push, result });
      }
      logMarkets(`Slip #${slip.id}`, legLabels);

      const decision = settleAccumulatorOutcomes({
        legs: evaluated.map(({ leg, outcome }) => ({
          outcome,
          odds: storedAccumulatorLegOdds(leg),
          oddsSource: leg.oddsSource,
          bookProvider: leg.bookProvider,
        })),
        combinedOdds: slip.combinedOdds,
        stake: slip.stake,
        trackingKey: slip.trackingKey,
      });
      if (decision.kind === "pending") { pass.stillPending++; continue; }
      if (decision.kind === "manual_review") {
        console.warn(`[Settle] Slip #${slip.id} requires manual review (${decision.reason}); left pending.`);
        pass.stillPending++;
        continue;
      }

      const { status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake, returnAmount, pnl } = decision;
      const changed = await settleAccumulator(slip, {
        status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake,
        returnAmount, pnl,
        legResults: evaluated.map(({ leg, outcome, result }) => ({
          ...leg,
          odds: storedAccumulatorLegOdds(leg),
          outcome,
          finalScore: result ? `${result.homeScore}-${result.awayScore}` : undefined,
        })),
      });
      if (changed) {
        pass.accumulators++;
        recordResolved(slip.leagueSlug);
        if (status === "won") pass.won++;
        else if (status === "lost") pass.lost++;
        else pass.void++;
      }
    } catch (err) {
      pass.failed++;
      await captureError("cron/settle:multiSource:accumulator", err, {
        context: { slipId: slip.id, leagueSlug: slip.leagueSlug },
      });
    }
  }

  pass.matches = matchesTouched.size;
  for (const [league, resolved] of Object.entries(pass.resolvedByLeague)) {
    console.log(`[Settle] Resolved ${resolved} pending bets for ${league}`);
  }
  return pass;
}

// ─── Task 2b: dedicated feature picks (Sure Bet Corners / First 5 Minutes) ───
//
// performance_log rows whose `feature` column is set are tracked products with
// their own dashboards (/performance/corners, /performance/first5), fully
// separate from the A–D ranking-mode rows. They settle through the `outcome`
// column (pending | WIN | LOSS | PUSH | VOID) exactly like the Sure Bet
// Corners verification endpoint, so both settlement paths are idempotent and
// whichever runs first wins.
//
// Evidence used per feature:
//   · corners — the final result + canonical corner stats, resolved by the
//     shared sureCornerOutcomes evaluator (O/U via the settlement engine's
//     evaluateLeg, plus the Corner Winner / Corner Handicap resolvers).
//   · first5  — minute-stamped match events (ESPN summary `details`) decide
//     whether a goal / corner / card / penalty happened inside the opening
//     window; the aggregator's full-match totals only ever prove the NEGATIVE
//     side (a zero total proves the event never happened anywhere in the
//     match, a non-zero total says nothing about the first five minutes, so
//     the pick stays pending until a timeline is available).

/** An event counts as "in the first 5 minutes" when its match minute is ≤ 5. */
const FIRST5_WINDOW_MINUTES = 5;

type First5Family = "goal" | "corner" | "card" | "penalty";

/** Which First 5 Minutes family a stored market label belongs to. */
export function first5FamilyOf(market: string): First5Family | null {
  const m = market.toLowerCase();
  if (m.includes("goal")) return "goal";
  if (m.includes("corner")) return "corner";
  if (m.includes("card")) return "card";
  if (m.includes("penalty")) return "penalty";
  return null;
}

/**
 * Match minute of a timeline event. `displayValue` looks like "5'", "45+2'" or
 * "90+4'"; stoppage time is folded into the running minute so an event at
 * 45+2 counts as minute 47. Falls back to the seconds `value` when the display
 * string is missing or unparsable.
 */
export function eventMinute(clock: EspnTimelineEvent["clock"]): number | null {
  const raw = clock?.displayValue ?? "";
  const match = raw.match(/(\d+)(?:\s*\+\s*(\d+))?/);
  if (match) {
    const base = Number(match[1]);
    const stoppage = match[2] ? Number(match[2]) : 0;
    const minute = base + stoppage;
    return Number.isFinite(minute) ? minute : null;
  }
  const seconds = clock?.value;
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds / 60);
  }
  return null;
}

/**
 * Whether a timeline event's type belongs to a First 5 Minutes family:
 *   goal    — "Goal", "Own Goal" and scored penalties (a scored penalty IS a goal)
 *   corner  — "Corner Kick"
 *   card    — "Yellow Card" / "Red Card" (any card)
 *   penalty — any awarded penalty ("Penalty - Scored" / "Saved" / "Missed" / VAR awards)
 */
export function eventMatchesFamily(typeText: string, family: First5Family): boolean {
  const t = typeText.toLowerCase();
  switch (family) {
    case "goal":
      return t.includes("goal") || t.includes("penalty - scored");
    case "corner":
      return t.includes("corner");
    case "card":
      return t.includes("card");
    case "penalty":
      return t.includes("penalty");
  }
}

/** Full-match total for a family from the canonical stats, or null if unknowable. */
export function first5TotalFromStats(
  family: First5Family,
  stats: CanonicalMatchStats | null,
): number | null {
  if (!stats) return null;
  const h = stats.home;
  const a = stats.away;
  const sum = (...values: Array<number | null>): number | null =>
    values.some((v) => v === null)
      ? null
      : values.reduce<number>((acc, v) => acc + (v ?? 0), 0);
  switch (family) {
    case "goal":
      return sum(h.goals, a.goals);
    case "corner":
      return sum(h.corners, a.corners);
    case "card":
      return sum(h.yellowCards, a.yellowCards, h.redCards, a.redCards);
    case "penalty":
      return sum(h.penalties, a.penalties);
  }
}

/**
 * The most authoritative full-match total available for a family. For goals
 * the final score IS the goal count, so it needs no stats object at all.
 */
function first5AuthoritativeTotal(
  family: First5Family,
  result: MatchResult,
  stats: CanonicalMatchStats | null,
): number | null {
  if (family === "goal") return result.homeScore + result.awayScore;
  return first5TotalFromStats(family, stats);
}

/**
 * Resolve one stored First 5 Minutes pick (market + "Yes"/"No" selection)
 * against real match data. Returns WIN | LOSS, or null while the outcome
 * cannot be determined honestly yet (the next cron run retries).
 *
 *   1. Minute-stamped timeline — an event of the family inside the window
 *      proves "Yes"; a timeline that is complete for the family (it saw at
 *      least as many family events as the aggregate total) proves "No".
 *   2. Aggregate totals — a zero full-match total proves the event never
 *      happened, settling "No" as a win and "Yes" as a loss. A non-zero
 *      total alone never guesses: the pick stays pending.
 */
export function resolveFirst5Outcome(
  market: string,
  selection: string,
  result: MatchResult,
  stats: CanonicalMatchStats | null,
  timeline: EspnTimelineEvent[] | null,
): "WIN" | "LOSS" | null {
  const family = first5FamilyOf(market);
  if (!family) return null;
  const sel = selection.trim().toLowerCase();
  if (sel !== "yes" && sel !== "no") return null;
  const wantsYes = sel === "yes";

  const total = first5AuthoritativeTotal(family, result, stats);

  // 1) Minute-stamped event timeline — direct first-5 evidence.
  if (timeline && timeline.length > 0) {
    const early = timeline.some((event) => {
      if (!eventMatchesFamily(event.type?.text ?? "", family)) return false;
      const minute = eventMinute(event.clock);
      return minute !== null && minute <= FIRST5_WINDOW_MINUTES;
    });
    // A detected early event is always trustworthy.
    if (early) return wantsYes ? "WIN" : "LOSS";
    // No early event: trustworthy only when the timeline is complete for the
    // family — a partial feed must never fabricate a "No".
    const timelineTotal = timeline.filter((event) =>
      eventMatchesFamily(event.type?.text ?? "", family),
    ).length;
    if (total === null || timelineTotal >= total) return wantsYes ? "LOSS" : "WIN";
  }

  // 2) Aggregate totals — only ever prove the negative side.
  if (total === 0) return wantsYes ? "LOSS" : "WIN";

  return null;
}

/**
 * ESPN's event feed from the summary endpoint — the `details` timeline plus
 * the header team map (provider team id → home/away) that attributes each
 * goal to a side. Returns null for non-ESPN events (ids are provider-
 * namespaced with a colon) or when no summary payload exists.
 */
async function fetchEspnEventFeed(
  leagueSlug: string | null | undefined,
  eventId: string,
): Promise<{ events: EspnTimelineEvent[]; teamSideById: Map<string, "home" | "away"> } | null> {
  if (!leagueSlug || leagueSlug.includes(":") || !eventId || eventId.includes(":")) return null;

  const data = await resilientJson<{
    details?: EspnTimelineEvent[];
    header?: {
      competitions?: Array<{
        details?: EspnTimelineEvent[];
        teams?: Array<{ id?: string | number; homeAway?: string }>;
      }>;
    };
  }>(
    `https://site.api.espn.com/apis/site/v2/sports/soccer/${leagueSlug}/summary?event=${eventId}`,
    { revalidate: 600 },
  ).catch(() => null);

  if (!data) return null;

  // ESPN puts the event timeline at header.competitions[0].details.
  // Some responses also expose a top-level details array — check both.
  const competition = data.header?.competitions?.[0];
  const nested = competition?.details;
  const topLevel = data.details;
  const details = Array.isArray(nested) && nested.length > 0
    ? nested
    : Array.isArray(topLevel) && topLevel.length > 0
      ? topLevel
      : [];

  const teamSideById = new Map<string, "home" | "away">();
  for (const team of competition?.teams ?? []) {
    if (team.id === undefined || team.id === null) continue;
    if (team.homeAway === "home" || team.homeAway === "away") {
      teamSideById.set(String(team.id), team.homeAway);
    }
  }

  return { events: details, teamSideById };
}

/** Timeline-only view of the feed (first-5 resolver). Null when empty. */
async function fetchEspnEventTimeline(
  leagueSlug: string | null | undefined,
  eventId: string,
): Promise<EspnTimelineEvent[] | null> {
  const feed = await fetchEspnEventFeed(leagueSlug, eventId);
  return feed && feed.events.length > 0 ? feed.events : null;
}

interface FeatureSettlePass {
  /** Legacy rankingMode='S' rows tagged feature='corners' by the backfill. */
  backfilledCorners: number;
  /** True when the corners backfill UPDATE threw — see the catch in settleFeaturePicks. */
  cornersBackfillFailed: boolean;
  /** Corner picks settled this run. */
  corners: number;
  /** First 5 Minutes picks settled this run. */
  first5: number;
  won: number;
  lost: number;
  push: number;
  /** Always 0 under the binary mandate — feature passes never void. */
  voided: number;
  stillPending: number;
  failed: number;
  /** Distinct matches with at least one feature pick settled this run. */
  matches: number;
  resolvedByLeague: Record<string, number>;
}

/** Stamp a settled detail entry: WIN → HIT, everything else → MISS (binary). */
function detailOutcomeForUpdate(outcome: string): string {
  // Binary accountability: only WIN maps to HIT — LOSS, and any resolver
  // PUSH/VOID, are MISSes.
  return outcome === "WIN" ? "HIT" : "MISS";
}

export async function settleFeaturePicks(force = false): Promise<FeatureSettlePass> {
  const pass: FeatureSettlePass = {
    backfilledCorners: 0, cornersBackfillFailed: false, corners: 0, first5: 0,
    won: 0, lost: 0, push: 0,
    voided: 0, stillPending: 0, failed: 0, matches: 0, resolvedByLeague: {},
  };

  // Legacy backfill: every rankingMode='S' row is a Sure Bet Corners pick by
  // definition — tag it so /performance/corners covers the full history.
  try {
    const backfill = await db
      .update(performanceLog)
      .set({ feature: "corners" })
      .where(and(
        eq(performanceLog.rankingMode, "S"),
        isNull(performanceLog.feature),
        isNotNull(performanceLog.market),
      ));
    pass.backfilledCorners = backfill.rowCount ?? 0;
  } catch (err) {
    // Previously silent. A failure here leaves legacy sure-corner rows with
    // feature = NULL, so the feature pass below never selects them: those picks
    // are excluded from /performance/corners and stay stuck at 'pending'
    // indefinitely. The next sweep retries, but nothing said so.
    pass.cornersBackfillFailed = true;
    await captureError("cron/settle:cornersFeatureBackfill", err);
  }

  const pending = await db
    .select()
    .from(performanceLog)
    .where(and(isNotNull(performanceLog.feature), eq(performanceLog.outcome, "pending")))
    .limit(SWEEP_LIMIT(force));
  if (pending.length === 0) return pass;

  // Group by eventId so each match's result + stats + timeline is fetched once.
  const byEvent = new Map<string, Array<typeof performanceLog.$inferSelect>>();
  for (const row of pending) {
    const group = byEvent.get(row.eventId) ?? [];
    group.push(row);
    byEvent.set(row.eventId, group);
  }

  const seeded = await seedResultsFromFixtureFeed();

  const resultCache = new Map<string, MatchResult | null>();
  const statsCache = new Map<string, CanonicalMatchStats | null>();
  const timelineCache = new Map<string, EspnTimelineEvent[] | null>();

  const recordResolved = (leagueSlug: string | null | undefined) => {
    const label = LEAGUE_MAP[leagueSlug ?? ""]?.name ?? leagueSlug ?? "Unknown League";
    pass.resolvedByLeague[label] = (pass.resolvedByLeague[label] ?? 0) + 1;
  };

  for (const [eventId, picks] of byEvent) {
    const first = picks[0];
    try {
      let result: MatchResult | null = null;
      const resultKey = `${first.leagueSlug ?? ""}|${eventId}`;
      if (!resultCache.has(resultKey)) {
        resultCache.set(
          resultKey,
          matchFeedResult(seeded, eventId, first.leagueSlug ?? "", first.matchLabel, first.matchDate) ??
            (await lookupMultiSourceResult({
              eventId,
              leagueSlug: first.leagueSlug,
              matchLabel: first.matchLabel,
              matchDate: first.matchDate,
            })),
        );
      }
      result = resultCache.get(resultKey) ?? null;

      if (!result) {
        // The match has not finished anywhere yet — every pick stays pending.
        pass.stillPending += picks.length;
        continue;
      }

      // Cache-first canonical stats, exactly like the settlement engine.
      const statsKey = `${result.leagueSlug}|${result.eventId}`;
      if (!statsCache.has(statsKey)) {
        const query = {
          leagueSlug: result.leagueSlug,
          eventId: result.eventId,
          homeTeam: result.homeName,
          awayTeam: result.awayName,
          date: result.date,
          // Settlement rows are finished matches: per-match stats only.
          state: "post" as const,
        };
        statsCache.set(
          statsKey,
          peekOracleStats(query)?.stats ??
            (await fetchOracleStats(query).then((result) => result.stats).catch(() => null)),
        );
      }
      const stats = statsCache.get(statsKey) ?? null;

      // Minute-stamped event timeline — only needed for first5 picks.
      if (picks.some((pick) => pick.feature === "first5")) {
        const timelineKey = `${result.leagueSlug}|${result.eventId}`;
        if (!timelineCache.has(timelineKey)) {
          const timeline = await fetchEspnEventTimeline(result.leagueSlug, result.eventId);
          timelineCache.set(timelineKey, timeline);
          console.log(
            `[Settle] timeline for ${result.leagueSlug}:${result.eventId} — ` +
            `${timeline ? timeline.length + " events" : "null"}`
          );
        }
      }
      const timeline = timelineCache.get(`${result.leagueSlug}|${result.eventId}`) ?? null;

      for (const pick of picks) {
        try {
          // Market-family separation lives HERE, in the settlement logic — not
          // in the row-selection query. Only the dedicated feature families are
          // evaluated by this pass. A row with no feature (the ranking-mode
          // rows, feature IS NULL) must never be settled as a feature pick: it
          // belongs to the ranking-mode passes and the performance refresh, and
          // letting it fall through below would leave `outcome` unresolved and
          // stuck in 'pending' once the stats grace elapsed.
          if (pick.feature !== "corners" && pick.feature !== "first5") continue;
          const market = pick.market ?? "";
          const selection = pick.selection ?? "";
          let resolved: "WIN" | "LOSS" | "PUSH" | "VOID" | null = null;
          if (pick.feature === "corners") {
            resolved = resolveSureCornerOutcome(market, selection, result, stats);
          } else if (pick.feature === "first5") {
            resolved = resolveFirst5Outcome(market, selection, result, stats, timeline);
          }
          // Binary accountability: feature grades are strictly WIN/LOSS —
          // a resolver PUSH/VOID (line-push, determinable void) and a
          // grace-expired no-data pick are all MISSes, never VOIDs.
          let outcome: "WIN" | "LOSS";
          if (resolved === null || resolved === undefined) {
            // The match has a confirmed final result but the data this feature
            // needs (corner counts / first-5 event timeline) is still missing.
            // Inside the 24h grace the pick waits — feeds publish late; once
            // the grace elapsed, no future run can honestly resolve it, so
            // the pick finalizes as MISS instead of rotting in 'pending'
            // forever (binary accountability: unverifiable → MISS).
            if (statsGraceElapsed(result)) {
              outcome = "LOSS";
              console.log(
                `[Settle] ${pick.matchLabel} — ${market || "Unknown market"}: MISS ` +
                `(no stats after ${STATS_SETTLEMENT_GRACE_HOURS}h grace)`,
              );
            } else {
              pass.stillPending++;
              continue;
            }
          } else {
            outcome = resolved === "WIN" ? "WIN" : "LOSS";
          }

          // Guarded update: only settle rows still 'pending' so a concurrent
          // run (or the sure-corners verify endpoint) can never settle the
          // same pick twice.
          const previousDetail = Array.isArray(pick.top10Detail)
            ? (pick.top10Detail as Array<Record<string, unknown>>)
            : [];
          const marketSnapshot = pick.market === null
            ? isNull(performanceLog.market)
            : eq(performanceLog.market, pick.market);
          const selectionSnapshot = pick.selection === null
            ? isNull(performanceLog.selection)
            : eq(performanceLog.selection, pick.selection);
          const changed = await db
            .update(performanceLog)
            .set({
              outcome,
              settledAt: new Date(),
              homeScore: result.homeScore,
              awayScore: result.awayScore,
              actualResultStatus: "verified",
              actualResultSource: result.resultSource ?? "settlement-provider",
              actualResultVerifiedAt: new Date(),
              actualResultReason: null,
              hits: outcome === "WIN" ? 1 : 0,
              misses: outcome === "WIN" ? 0 : 1,
              pending: 0,
              accuracy: outcome === "WIN" ? 1 : 0,
              top10Detail: previousDetail.map((entry) =>
                entry.name === market
                  ? { ...entry, outcome: detailOutcomeForUpdate(outcome) }
                  : entry,
              ),
            })
            .where(and(
              eq(performanceLog.id, pick.id),
              eq(performanceLog.outcome, "pending"),
              eq(performanceLog.feature, pick.feature),
              eq(performanceLog.pending, pick.pending),
              marketSnapshot,
              selectionSnapshot,
              sql`${performanceLog.top10Detail} = ${JSON.stringify(pick.top10Detail)}::jsonb`,
            ))
            .returning({ id: performanceLog.id });

          if (!changed[0]) {
            pass.failed++;
            continue;
          }

          if (pick.feature === "corners") pass.corners++;
          else pass.first5++;
          pass.matches++;
          recordResolved(pick.leagueSlug);
          if (outcome === "WIN") pass.won++;
          else pass.lost++;
          console.log(
            `[Settle] Feature ${pick.feature} · ${pick.matchLabel}: ${market} → ${selection} ${outcome}`,
          );
        } catch (err) {
          pass.failed++;
          await captureError("cron/settle:featurePicks:pick", err, {
            context: {
              rowId: pick.id,
              matchLabel: pick.matchLabel,
              feature: pick.feature,
            },
          });
        }
      }
    } catch (err) {
      pass.failed += picks.length;
      await captureError("cron/settle:featurePicks:match", err, {
        context: { picks: picks.length },
      });
    }
  }

  for (const [league, resolved] of Object.entries(pass.resolvedByLeague)) {
    console.log(`[Settle] Resolved ${resolved} feature pick(s) for ${league}`);
  }
  return pass;
}

// ─── Task 3: legacy leagueSlug / competitionName backfill ────────────────────

async function backfillLegacyLeagueFields(): Promise<{
  performanceRows: number;
  valueBetRows: number;
  slipRows: number;
}> {
  let performanceRows = 0;
  let valueBetRows = 0;
  let slipRows = 0;

  // performance_log — competitionName from slug (or stored league name).
  const perfSlugs = await db
    .selectDistinct({ leagueSlug: performanceLog.leagueSlug, league: performanceLog.league })
    .from(performanceLog)
    .where(isNull(performanceLog.competitionName));
  for (const row of perfSlugs) {
    const name = LEAGUE_MAP[row.leagueSlug ?? ""]?.name ?? row.league ?? "Unknown Competition";
    const cond = row.leagueSlug
      ? and(eq(performanceLog.leagueSlug, row.leagueSlug), isNull(performanceLog.competitionName))
      : and(isNull(performanceLog.leagueSlug), isNull(performanceLog.competitionName));
    const updated = await db.update(performanceLog).set({ competitionName: name }).where(cond);
    performanceRows += updated.rowCount ?? 0;
  }

  // value_bet_log — competitionName from slug.
  const vbSlugs = await db
    .selectDistinct({ leagueSlug: valueBetLog.leagueSlug })
    .from(valueBetLog)
    .where(isNull(valueBetLog.competitionName));
  for (const row of vbSlugs) {
    const name = LEAGUE_MAP[row.leagueSlug]?.name ?? row.leagueSlug;
    const updated = await db.update(valueBetLog).set({ competitionName: name })
      .where(and(eq(valueBetLog.leagueSlug, row.leagueSlug), isNull(valueBetLog.competitionName)));
    valueBetRows += updated.rowCount ?? 0;
  }

  // saved_slips — leagueSlug + competitionName from the first leg when available.
  const slips = await db
    .select()
    .from(savedSlips)
    .where(isNull(savedSlips.leagueSlug))
    .limit(200);
  for (const slip of slips) {
    const legs = Array.isArray(slip.picks) ? (slip.picks as Array<{ leagueSlug?: string }>) : [];
    const slug = legs[0]?.leagueSlug ?? null;
    if (!slug) continue;
    const updated = await db.update(savedSlips).set({
      leagueSlug: slug,
      competitionName: LEAGUE_MAP[slug]?.name ?? slug,
    }).where(eq(savedSlips.id, slip.id));
    slipRows += updated.rowCount ?? 0;
  }

  return { performanceRows, valueBetRows, slipRows };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export interface SettleSweepSummary {
  ok: boolean;
  engine: Awaited<ReturnType<typeof runSettlementEngine>> | null;
  multiSource: SettlePass;
  featurePicks: FeatureSettlePass;
  refreshedPerformanceRows: number;
  performanceRefresh: PerformanceRefreshResult;
  vaTickets: { settled: number; win: number; loss: number; partial: number };
  /** Aggregated per-MARKET outcome tally for the whole sweep. */
  markets: { resolved: number; win: number; loss: number; push: number; void: number; pending: number };
  /** Distinct finished matches touched across all passes. */
  matches: number;
  /** Pending markets past the 24h grace — the escalation keeps this at 0. */
  stuckPending: number;
  /**
   * Rows finalized as MISS by the abandonment watchdog because they stayed
   * 'pending' far past the grace window. Binary accountability: an
   * unverifiable pick defaults to MISS — never a VOID, never a refund.
   */
  abandonedVoided: number;
  legacyBackfill: { performanceRows: number; valueBetRows: number; slipRows: number };
  failures: string[];
  totalPending: number;
  resolved: number;
  failed: number;
  ranAt: string;
}

async function countPendingRows(): Promise<number> {
  // Two performance_log terms, two different notions of "pending":
  //   · `performance`   — rows with unsettled Top-10 markets (the `pending`
  //                       market counter > 0). Covers regular ranking-mode rows
  //                       (feature IS NULL) AND feature rows; this is the count
  //                       the refresh pass sweeps.
  //   · `featurePicks`  — dedicated feature rows whose ROW-level `outcome`
  //                       column is still 'pending'. That column is only ever
  //                       stamped by the feature pass and the sure-corners
  //                       verify endpoint, so it is meaningless for regular
  //                       rows — filtering on it alone here would either
  //                       double-count settled feature rows or, if the feature
  //                       clause were dropped, count every regular row ever
  //                       written. Keep both terms.
  const [daily, value, slips, performance, featurePicks, va] = await Promise.all([
    db.select({ value: count() }).from(dailyPicks).where(eq(dailyPicks.status, "pending")),
    db.select({ value: count() }).from(valueBetLog).where(eq(valueBetLog.outcome, "pending")),
    db.select({ value: count() }).from(savedSlips).where(eq(savedSlips.status, "pending")),
    db.select({ value: count() }).from(performanceLog).where(gt(performanceLog.pending, 0)),
    db.select({ value: count() }).from(performanceLog)
      .where(and(isNotNull(performanceLog.feature), eq(performanceLog.outcome, "pending"))),
    db.select({ value: count() }).from(vaTickets).where(eq(vaTickets.status, "pending")),
  ]);
  return Number(daily[0]?.value ?? 0) + Number(value[0]?.value ?? 0) + Number(slips[0]?.value ?? 0) +
    Number(performance[0]?.value ?? 0) + Number(featurePicks[0]?.value ?? 0) + Number(va[0]?.value ?? 0);
}

async function runAllLeagueSettlement(force = false): Promise<SettleSweepSummary> {
  const failures: string[] = [];
  const totalPending = await countPendingRows();

  // 1) The existing settlement engine (accumulators / daily picks / value bets via ESPN).
  let engine: Awaited<ReturnType<typeof runSettlementEngine>> | null = null;
  try {
    engine = await runSettlementEngine();
  } catch (err) {
    failures.push(`settlement engine: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2) Multi-source pass — everything still pending across ALL competitions.
  let multiSource: SettlePass = {
    dailyPicks: 0, valueBets: 0, accumulators: 0, won: 0, lost: 0, void: 0, push: 0,
    stillPending: 0, failed: 0, stuckPending: 0, matches: 0,
    markets: { resolved: 0, win: 0, loss: 0, push: 0, void: 0, pending: 0 },
    resolvedByLeague: {},
  };
  try {
    multiSource = await settlePendingAcrossAllSources(force);
  } catch (err) {
    failures.push(`multi-source settlement: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3) Dedicated feature picks — Sure Bet Corners (feature = 'corners') and
  //    First 5 Minutes (feature = 'first5').
  let featurePicks: FeatureSettlePass = {
    backfilledCorners: 0, cornersBackfillFailed: false, corners: 0, first5: 0,
    won: 0, lost: 0, push: 0, voided: 0,
    stillPending: 0, failed: 0, matches: 0, resolvedByLeague: {},
  };
  try {
    featurePicks = await settleFeaturePicks(force);
  } catch (err) {
    failures.push(`feature pick settlement: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4) Refresh performance rows with late-arriving boxscores (and VOID the
  //    markets no source will ever provide once the 24h grace elapsed).
  let performanceRefresh: PerformanceRefreshResult = { resolved: 0, voided: 0, win: 0, loss: 0, push: 0, matches: 0 };
  try {
    performanceRefresh = await refreshPendingPerformanceRows(force);
  } catch (err) {
    failures.push(`performance refresh: ${err instanceof Error ? err.message : String(err)}`);
  }
  const refreshedPerformanceRows = performanceRefresh.resolved;

  // 4b) One-time backfill for stale row-level outcomes: rows already settled
  // (pending = 0, hits/misses populated) whose `outcome` never moved off the
  // 'pending' default. Idempotent — later runs stamp zero rows.
  try {
    await backfillStalePerformanceOutcomes(force);
  } catch (err) {
    failures.push(`stale outcome backfill: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 6) Legacy league field backfill.
  let legacyBackfill = { performanceRows: 0, valueBetRows: 0, slipRows: 0 };
  try {
    legacyBackfill = await backfillLegacyLeagueFields();
  } catch (err) {
    failures.push(`legacy backfill: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 7) Value Accumulator tickets settlement (independent pass)
  let vaTicketsResult = { settled: 0, win: 0, loss: 0, partial: 0 };
  try {
    vaTicketsResult = await settleVaTickets();
  } catch (err) {
    failures.push(`va_tickets settlement: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(
    `[Cron][settle] engine settled ${engine?.settled.total ?? 0} · multi-source settled ` +
    `${multiSource.dailyPicks + multiSource.valueBets + multiSource.accumulators} ` +
    `(${multiSource.stillPending} still pending) · feature picks settled ` +
    `${featurePicks.corners + featurePicks.first5} ` +
    `(${featurePicks.stillPending} still pending, ${featurePicks.backfilledCorners} legacy rows backfilled) · ` +
    `refreshed ${refreshedPerformanceRows} performance rows · ` +
    `legacy backfill ${legacyBackfill.performanceRows + legacyBackfill.valueBetRows + legacyBackfill.slipRows} rows · ` +
    `va_tickets settled ${vaTicketsResult.settled} (win ${vaTicketsResult.win}, loss ${vaTicketsResult.loss}, partial ${vaTicketsResult.partial})`,
  );

  const resolved = (engine?.settled.total ?? 0) + multiSource.dailyPicks + multiSource.valueBets +
    multiSource.accumulators + featurePicks.corners + featurePicks.first5 + refreshedPerformanceRows + vaTicketsResult.settled;

  // ── End-of-run summary over EVERY market the sweep touched (Part 4) ───────
  const markets = {
    resolved:
      (engine?.markets.resolved ?? 0) + multiSource.markets.resolved +
      featurePicks.won + featurePicks.lost + featurePicks.push + featurePicks.voided +
      performanceRefresh.win + performanceRefresh.loss + performanceRefresh.push + performanceRefresh.voided,
    win:
      (engine?.markets.win ?? 0) + multiSource.markets.win + featurePicks.won + performanceRefresh.win,
    loss:
      (engine?.markets.loss ?? 0) + multiSource.markets.loss + featurePicks.lost + performanceRefresh.loss,
    push:
      (engine?.markets.push ?? 0) + multiSource.markets.push + featurePicks.push + performanceRefresh.push,
    void:
      (engine?.markets.void ?? 0) + multiSource.markets.void + featurePicks.voided + performanceRefresh.voided,
    pending: (engine?.markets.pending ?? 0) + multiSource.markets.pending + featurePicks.stillPending,
  };
  // 5) Abandonment watchdog — rows still 'pending' long after their match
  //    finished are finalized as MISS (binary accountability) so they stop
  //    being re-swept every two hours and stop rendering as a live pick on
  //    the dashboards. Deliberately LAST: every
  //    resolve pass above (multi-source, feature, late-boxscore refresh, VA)
  //    must have had its chance before a row is declared unresolvable.
  let abandonedVoided = 0;
  try {
    const watchdog = await voidAbandonedPendingRows();
    abandonedVoided = watchdog.finalized;
  } catch (err) {
    failures.push(`abandoned-pending watchdog: ${err instanceof Error ? err.message : String(err)}`);
  }

  const matches =
    (engine?.matches ?? 0) + multiSource.matches + featurePicks.matches + performanceRefresh.matches;
  // Stuck = still pending on a match already past the grace window. The
  // escalation above guarantees this is 0; the counter alarms on regressions.
  const stuckPending = (engine?.stuckPending ?? 0) + multiSource.stuckPending;
  console.log(
    `[Settle] Run complete: ${matches} matches, ${markets.resolved} markets resolved ` +
    `(WIN ${markets.win}, LOSS ${markets.loss}, PUSH ${markets.push}, VOID ${markets.void}), ` +
    `${stuckPending} stuck pending` +
    (abandonedVoided > 0 ? `, ${abandonedVoided} abandoned row(s) finalized as MISS by the watchdog` : ""),
  );

  return {
    ok: failures.length === 0, engine, multiSource, featurePicks, refreshedPerformanceRows,
    performanceRefresh, vaTickets: vaTicketsResult, markets, matches, stuckPending, abandonedVoided,
    legacyBackfill, failures, totalPending, resolved,
    failed: multiSource.failed + featurePicks.failed + failures.length,
    ranAt: new Date().toISOString(),
  };
}

// Auth lives in @/lib/apiAuth: bearer header only (no ?key= query secret, which
// leaks into access logs), constant-time compare, and FAIL CLOSED in production
// when CRON_SECRET is unset.
export async function GET(req: Request) {
  const denied = requireCronAuth(req);
  if (denied) return denied;
  try {
    const force = new URL(req.url).searchParams.get("force") === "true";
    return Response.json(await runAllLeagueSettlement(force));
  } catch (error) {
    console.error("[Cron][settle] failed:", error);
    return Response.json({ error: "Settlement failed" }, { status: 500 });
  }
}

export const POST = GET;
