// ĞIGI GIVØ — Historical settlement backlog sweep (one-time backfill).
//
// The settle-on-arrival path (ensureSettled) only runs for a match somebody
// opens, and the cron sweep only ever selects rows with pending > 0 — so two
// cohorts sat unverified forever:
//   1. PENDING rows nobody opened after their match finished, and
//   2. VOID (no-data) rows grace-voided because no provider had the stats at
//      the time — pending = 0, so no pass ever looked at them again even when
//      the data arrived later.
//
// `runHistoricalBackfill` sweeps BOTH cohorts through the exact same passes
// the cron uses, in the same order, with force = true (100k sweep limit):
//
//   1. refreshPendingPerformanceRows(true)                    — PENDING backlog
//   2. refreshPendingPerformanceRows(true, { reopenVoid })    — VOID backlog
//      (re-opens grace-voided rows through the Phase-2 provider chain:
//      summary-first result lookup → multi-source boxscore walk → event-feed
//      enrichment → provenance stamp; late stats flip VOID → HIT/MISS/PUSH
//      and re-stamp the row grade, still-no-data rows keep VOID and gain
//      settledBy = void:no-data)
//   3. backfillStalePerformanceOutcomes(true)                 — row-grade stamps
//   4. voidAbandonedPendingRows(now)                          — 48h watchdog, LAST
//
// Every pass is CAS-guarded and idempotent: re-running the script is safe and
// simply re-walks provider lookups (memoized within a run).

import {
  backfillStalePerformanceOutcomes,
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
  /** 48h feature-row abandonment watchdog. */
  watchdog: { voided: number; failed: number };
}

export async function runHistoricalBackfill(): Promise<HistoricalBackfillResult> {
  const refreshed = await refreshPendingPerformanceRows(true);
  const reopened = await refreshPendingPerformanceRows(true, { reopenVoid: true });
  const stamped = await backfillStalePerformanceOutcomes(true);
  const watchdog = await voidAbandonedPendingRows(Date.now());
  return { refreshed, reopened, stamped, watchdog };
}
