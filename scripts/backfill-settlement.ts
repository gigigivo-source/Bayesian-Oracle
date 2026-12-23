#!/usr/bin/env tsx
/**
 * ĞIGI GIVØ — One-time historical settlement backlog sweep.
 *
 * Clears the stuck matches the settle-on-arrival trigger never reached:
 *
 *   1. every PENDING performance row (force = true → 100k sweep limit),
 *   2. every VOID (no-data) row — re-opened through the Phase-2 provider
 *      chain (summary-first results → multi-source boxscore walk → event-feed
 *      enrichment → settledBy provenance stamp). Late-arriving stats flip
 *      VOID → HIT/MISS/PUSH and re-stamp the row grade; rows whose data is
 *      still missing keep VOID and gain settledBy = void:no-data so the
 *      coverage dashboard shows them honestly,
 *   3. stale row-level outcome stamps,
 *   4. the 48h feature-row abandonment watchdog (last, as in the cron sweep).
 *
 * Safe to re-run: every pass is compare-and-set guarded and idempotent.
 * Read-only summary first is NOT applicable — settlement writes are the
 * point — but the script refuses to run without DATABASE_URL and exits
 * non-zero on any pass failure.
 *
 *   npm run backfill:settlement
 */

import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";

for (const file of [".env.local", ".env"]) {
  loadEnv({ path: resolve(process.cwd(), file), override: false, quiet: true });
}

if (!process.env.DATABASE_URL?.trim()) {
  console.error("[backfill] DATABASE_URL is not set — refusing to run.");
  process.exit(1);
}

async function main(): Promise<void> {
  const { runHistoricalBackfill } = await import("../src/app/api/cron/settle/backfill");
  const result = await runHistoricalBackfill();

  console.log(
    "[backfill] done — " +
      `pending: ${result.refreshed.resolved} market(s) resolved across ${result.refreshed.matches} row(s) ` +
      `(win ${result.refreshed.win}, loss ${result.refreshed.loss}, push ${result.refreshed.push}, void ${result.refreshed.voided}); ` +
      `void-reopen: ${result.reopened.matches} row(s) re-walked ` +
      `(win ${result.reopened.win}, loss ${result.reopened.loss}, push ${result.reopened.push}, void ${result.reopened.voided}); ` +
      `stale outcome stamps: ${result.stamped.stamped}; ` +
      `binary normalize: ${result.normalized.performanceRows}perf/${result.normalized.dailyRows}daily/${result.normalized.valueBets}vb; ` +
      `watchdog finalized as MISS: ${result.watchdog.finalized}; ` +
      `failed: ${result.stamped.failed + result.watchdog.failed}`,
  );

  const failed = result.stamped.failed + result.watchdog.failed;
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("[backfill] FAILED:", err);
  process.exit(1);
});
