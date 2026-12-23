import { after } from "next/server";

/**
 * Settle-on-arrival shared core (P0).
 *
 * `ensureSettled(eventId)` is the idempotent, per-match settlement entry
 * point wired into the app's data-arrival moments (finished-match views,
 * post-match stats fetches, the Performance dashboard load). It runs the
 * SAME passes as the cron sweep, scoped to one match:
 *
 *   1. refreshPendingPerformanceRows(false, { eventId }) — settle the
 *      match's pending rows through the existing multi-source walk with the
 *      existing 24h stats-grace rules, CAS-guarded writes, and per-row
 *      captureError logging;
 *   2. backfillStalePerformanceOutcomes(false, { eventId }) — repair rows
 *      already at pending=0 whose row-level outcome never got stamped
 *      (including all-VOID rows), immediately after the refresh that may
 *      have just created that state — the sweep orders it 4b for the same
 *      reason;
 *   3. voidAbandonedPendingRows(now, { eventId }) — the 48h age-based
 *      watchdog, deliberately LAST exactly as the sweep orders it, so every
 *      resolve pass gets its chance first.
 *
 * Repeated calls are no-ops: the refresh selects only `pending > 0` rows and
 * every write is compare-and-set, so concurrent arrivals cannot double-settle.
 *
 * The dynamic imports are deliberate: routes import `scheduleEnsureSettled`
 * without pulling the whole settlement graph (and its @/db pool) into their
 * module graph — the heavy graph loads only when settlement actually runs.
 */
export interface EnsureSettledResult {
  /** Markets resolved by the scoped refresh (its `resolved` tally). */
  refreshed: number;
  /** Stale row-level outcomes stamped by the scoped backfill. */
  stamped: number;
  /** Stuck rows finalized as MISS by the scoped 48h watchdog. */
  finalized: number;
  /** 1 when the whole run failed (also reported to error_log), else 0. */
  failed: number;
}

async function reportFailure(err: unknown, eventId: string): Promise<void> {
  try {
    const { captureError } = await import("@/lib/monitoring");
    await captureError("settle:ensureSettled", err, { context: { eventId } });
  } catch {
    // Logging must never break settlement.
  }
}

export async function ensureSettled(eventId: string): Promise<EnsureSettledResult> {
  if (!eventId) return { refreshed: 0, stamped: 0, finalized: 0, failed: 0 };
  try {
    const { refreshPendingPerformanceRows, backfillStalePerformanceOutcomes, voidAbandonedPendingRows } =
      await import("./core");
    const refreshed = await refreshPendingPerformanceRows(false, { eventId });
    const backfill = await backfillStalePerformanceOutcomes(false, { eventId });
    const watchdog = await voidAbandonedPendingRows(Date.now(), { eventId });
    return {
      refreshed: refreshed.resolved,
      stamped: backfill.stamped,
      finalized: watchdog.finalized,
      failed: watchdog.failed > 0 || backfill.failed > 0 ? 1 : 0,
    };
  } catch (err) {
    await reportFailure(err, eventId);
    return { refreshed: 0, stamped: 0, finalized: 0, failed: 1 };
  }
}

/**
 * Schedule `ensureSettled` for one or more matches to run AFTER the response
 * is sent (Next's `after()`), so settlement never blocks or fails a request.
 *
 * `after()` throws outside a Next request scope (unit tests calling route
 * handlers directly): that is caught here and skipped — settlement stays
 * best-effort, with the cron sweep and the dashboard backstop as guarantees.
 */
export function scheduleEnsureSettled(eventIds: string | readonly string[]): void {
  const keys = [...new Set(typeof eventIds === "string" ? [eventIds] : eventIds)]
    .filter((id) => typeof id === "string" && id.length > 0);
  if (keys.length === 0) return;
  try {
    after(async () => {
      for (const eventId of keys) {
        await ensureSettled(eventId);
      }
    });
  } catch {
    // Outside a request scope — skip scheduling (see doc comment).
  }
}
