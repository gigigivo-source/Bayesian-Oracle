#!/usr/bin/env tsx
/**
 * Audit-first cleanup for malformed league_odds_cache rows in the four
 * non-EPL leagues named by the V8 audit. No provider request is made.
 *
 * Safe default (read-only transaction, always rolled back):
 *   npx tsx scripts/purge-malformed-v8-cache.ts --dry-run
 *
 * Apply only after reviewing that preview:
 *   npx tsx scripts/purge-malformed-v8-cache.ts --apply
 *
 * --apply deletes only a locked row that is in the target league list, has
 * valid fetch/expiry timestamps, and has a structurally malformed response_json
 * value (including a non-array). The DELETE uses the locked row's ctid plus its league and sport;
 * a mismatch aborts and rolls back the whole transaction. Valid rows, other
 * leagues, and rows with invalid timestamps are retained. This script
 * never creates the V8 trigger and never changes historical snapshots.
 */

import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { buildDatabasePoolConfig } from "../src/db/config";
import { invalidCacheRowIndexes } from "../src/lib/va/cacheRowValidation";

for (const file of [".env.local", ".env"]) {
  loadEnv({ path: resolve(process.cwd(), file), override: false, quiet: true });
}

const TARGET_LEAGUES = ["esp.1", "fra.1", "ger.1", "ita.1"] as const;

interface CliOptions {
  apply: boolean;
  help: boolean;
}

interface CacheRow extends QueryResultRow {
  row_ctid: string;
  league_slug: string;
  sport_key: string;
  response_json: unknown;
  fetched_at: Date;
  expires_at: Date;
  database_now: Date;
}

interface Assessment {
  league: string;
  sportKey: string;
  fetchedAt: string | null;
  expiresAt: string | null;
  databaseNow: string | null;
  malformed: boolean;
  responseJsonArray: boolean;
  expired: boolean;
  validTimestamps: boolean;
  invalidIndexes: number[];
  invalidIndexCount: number;
  eligibleForPurge: boolean;
  retainedReason: string | null;
}

function parseArgs(argv: string[]): CliOptions {
  let apply = false;
  let dryRun = false;
  let help = false;
  for (const argument of argv) {
    if (argument === "--apply") apply = true;
    else if (argument === "--dry-run") dryRun = true;
    else if (argument === "--help" || argument === "-h") help = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (apply && dryRun) throw new Error("Choose only one of --apply or --dry-run");
  return { apply, help };
}

function printHelp(): void {
  console.log(`Malformed V8 odds-cache cleanup

Usage:
  npx tsx scripts/purge-malformed-v8-cache.ts --dry-run
  npx tsx scripts/purge-malformed-v8-cache.ts --apply

Dry-run is the default and uses BEGIN READ ONLY / ROLLBACK. --apply is the only
mode that deletes rows. Both modes inspect only esp.1, fra.1, ger.1, and ita.1.
DATABASE_URL is required; there is no in-memory fallback and no odds API call.`);
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [process.env.DATABASE_URL, process.env.THE_ODDS_API_KEY, process.env.ODDS_API_KEY]) {
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]")
    .replace(/([?&](?:apiKey|api_key)=)[^&\s]+/gi, "$1[redacted]");
}

function validTimestamp(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function dateString(value: unknown): string | null {
  return validTimestamp(value) ? value.toISOString() : null;
}

async function selectRows(client: PoolClient, forUpdate: boolean): Promise<CacheRow[]> {
  const result = await client.query<CacheRow>(
    `SELECT ctid::text AS row_ctid, league_slug, sport_key, response_json,
            fetched_at, expires_at, now() AS database_now
       FROM public.league_odds_cache
      WHERE league_slug = ANY($1::text[])
      ORDER BY league_slug${forUpdate ? " FOR UPDATE" : ""}`,
    [[...TARGET_LEAGUES]],
  );
  return result.rows;
}

function assess(row: CacheRow): Assessment {
  const validTimestamps = validTimestamp(row.fetched_at) && validTimestamp(row.expires_at) &&
    validTimestamp(row.database_now) && row.expires_at.getTime() > row.fetched_at.getTime();
  const indexes = invalidCacheRowIndexes(row.response_json);
  const malformed = indexes === null || indexes.length > 0;
  const expired = validTimestamps && row.expires_at.getTime() <= row.database_now.getTime();
  const targetLeague = (TARGET_LEAGUES as readonly string[]).includes(row.league_slug);
  const eligibleForPurge = targetLeague && malformed && validTimestamps;
  let retainedReason: string | null = null;
  if (!targetLeague) retainedReason = "outside_target_leagues";
  else if (!validTimestamps) retainedReason = "invalid_or_inconsistent_timestamps";
  else if (!malformed) retainedReason = "structurally_valid";
  return {
    league: row.league_slug,
    sportKey: row.sport_key,
    fetchedAt: dateString(row.fetched_at),
    expiresAt: dateString(row.expires_at),
    databaseNow: dateString(row.database_now),
    malformed,
    responseJsonArray: Array.isArray(row.response_json),
    expired,
    validTimestamps,
    invalidIndexes: (indexes ?? []).slice(0, 20),
    invalidIndexCount: indexes?.length ?? 0,
    eligibleForPurge,
    retainedReason,
  };
}

function report(rows: CacheRow[]): Assessment[] {
  return rows.map(assess);
}

function printPreview(assessments: Assessment[]): void {
  console.log(JSON.stringify({
    mode: "dry-run",
    targetLeagues: TARGET_LEAGUES,
    criteria: "structurally malformed response_json; valid timestamps required",
    databaseWrites: 0,
    cacheWrites: 0,
    providerRequests: 0,
    rows: assessments,
    eligibleForPurge: assessments.filter((row) => row.eligibleForPurge).length,
    note: "No changes made. Review this preview, then rerun with --apply.",
  }, null, 2));
}

async function run(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL configuration: ${safeError(error)}`);
    return 2;
  }
  if (options.help) {
    printHelp();
    return 0;
  }
  if (!process.env.DATABASE_URL?.trim()) {
    console.error("FAIL: DATABASE_URL is required; no in-memory database fallback is permitted.");
    return 2;
  }

  let pool: Pool | undefined;
  let client: PoolClient | undefined;
  let transactionOpen = false;
  try {
    pool = new Pool({ ...buildDatabasePoolConfig(), max: 1 });
    client = await pool.connect();

    if (!options.apply) {
      await client.query("BEGIN READ ONLY");
      transactionOpen = true;
      const assessments = report(await selectRows(client, false));
      await client.query("ROLLBACK");
      transactionOpen = false;
      printPreview(assessments);
      return 0;
    }

    await client.query("BEGIN");
    transactionOpen = true;
    const rows = await selectRows(client, true);
    const assessments = report(rows);
    const eligible = rows.flatMap((row, index) => {
      const assessment = assessments[index];
      return assessment?.eligibleForPurge ? [{ row, assessment }] : [];
    });
    const deleted: Array<{ league_slug: string; sport_key: string }> = [];
    for (const { row } of eligible) {
      // ctid is stable for this locked row for the duration of this transaction.
      // Unlike Date/JSON round trips, it cannot lose PostgreSQL microseconds or
      // numeric precision. The league/sport predicates are defense in depth.
      const result = await client.query<{ league_slug: string; sport_key: string }>(
        `DELETE FROM public.league_odds_cache
          WHERE ctid = $1::tid
            AND league_slug = $2
            AND sport_key = $3
          RETURNING league_slug, sport_key`,
        [row.row_ctid, row.league_slug, row.sport_key],
      );
      if (result.rowCount !== 1) {
        throw new Error(`locked cache row changed for ${row.league_slug}; rolling back`);
      }
      deleted.push(...result.rows);
    }
    await client.query("COMMIT");
    transactionOpen = false;
    console.log(JSON.stringify({
      mode: "applied",
      targetLeagues: TARGET_LEAGUES,
      rows: assessments,
      deleted,
      deletedCount: deleted.length,
      retained: assessments.filter((row) => !row.eligibleForPurge),
      providerRequests: 0,
      note: "Only the exact locked malformed rows returned above were deleted; all other rows were retained.",
    }, null, 2));
    return 0;
  } catch (error) {
    if (client && transactionOpen) {
      try { await client.query("ROLLBACK"); } catch { /* preserve the original error */ }
    }
    console.error(`FAIL cache cleanup: ${safeError(error)}`);
    return 2;
  } finally {
    if (client) client.release();
    if (pool) {
      try { await pool.end(); } catch { /* preserve the original result */ }
    }
  }
}

run().then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  console.error(`FAIL cache cleanup: ${safeError(error)}`);
  process.exitCode = 2;
});
