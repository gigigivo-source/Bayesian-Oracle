// ĞIGI GIVØ — Historical settlement backlog sweep (one-time backfill).
//
// The settle-on-arrival path (ensureSettled) only runs for a match somebody
// opens, and the cron sweep only ever selects rows with pending > 0 — so two
// cohorts sat unverified forever:
//   1. PENDING rows nobody opened after their match finished, and
//   2. legacy VOID (no-data) rows grace-voided under the pre-mandate rules —
//      pending = 0, so no pass ever looked at them again even when the data
//      arrived later.
//
// BINARY ACCOUNTABILITY (Visionary mandate): every pick ends HIT or MISS.
// `runHistoricalBackfill` sweeps BOTH cohorts through the exact same passes
// the cron uses, in the same order, with force = true (100k sweep limit):
//
//   0. normalizeBinaryOutcomes(true)                           — history first
//      (rewrites pre-mandate VOID/PUSH grades in performance_log, daily_picks
//      and value_bet_log to binary HIT/MISS; idempotent)
//   1. refreshPendingPerformanceRows(true)                    — PENDING backlog
//   2. refreshPendingPerformanceRows(true, { reopenVoid })    — legacy VOID
//      backlog (re-opens grace-voided rows through the Phase-2 provider chain:
//      summary-first result lookup → multi-source boxscore walk → event-feed
//      enrichment → provenance stamp; late stats flip the pick to HIT, still-
//      no-data rows past grace become MISS with settledBy = no-data — a
//      stored VOID never survives)
//   3. backfillStalePerformanceOutcomes(true)                 — stranded stamps
//   4. voidAbandonedPendingRows                               — watchdog LAST
//   3. backfillStalePerformanceOutcomes(true)                 — row-grade stamps
//   4. voidAbandonedPendingRows(now)                          — 48h watchdog, LAST
//
// Every pass is CAS-guarded and idempotent: re-running the script is safe and
// simply re-walks provider lookups (memoized within a run).

import {
  backfillStalePerformanceOutcomes,
  normalizeBinaryOutcomes,
  refreshPendingPerformanceRows,
  voidAbandonedPendingRows,
} from "./core";

export interface HistoricalBackfillResult {
  /** PENDING backlog: markets resolved out of pending. */
  refreshed: { resolved: number; voided: number; win: number; loss: number; push: number; matches: number };
  /** VOID (no-data) backlog: rows re-walked through the provider chain. */
  reopened: { resolved: number; voided: number; win: number; loss: number; push: number; matches: number };
  /** Row-level outcome stamps written by the stale-outcome repair. */
  stamped: { stamped: number; win: number; loss: number; push: number; VOID: number; failed: number };
  /** 48h abandonment watchdog — finalizes stuck rows (pending picks → MISS). */
  watchdog: { finalized: number; failed: number };
  /** Historical VOID/PUSH labels normalized to binary HIT/MISS. */
  normalized: { performanceRows: number; dailyRows: number; valueBets: number; failed: number };
}

export async function runHistoricalBackfill(): Promise<HistoricalBackfillResult> {
  // 0. Binary mandate: rewrite historical VOID/PUSH grades to HIT/MISS
  //    (idempotent — zero work once history is clean). Runs first so the
  //    passes below only ever see binary labels.
  const normalized = await normalizeBinaryOutcomes(true);
  const refreshed = await refreshPendingPerformanceRows(true);
  const reopened = await refreshPendingPerformanceRows(true, { reopenVoid: true });
  const stamped = await backfillStalePerformanceOutcomes(true);
  const watchdog = await voidAbandonedPendingRows(Date.now());
  return { refreshed, reopened, stamped, watchdog, normalized };
}
