#!/usr/bin/env tsx
/**
 * Read-only row-level diagnostic for performance_log invariant violations.
 *
 * Usage:
 *   npx tsx scripts/diagnose-performance-log-violations.ts
 *   npx tsx scripts/diagnose-performance-log-violations.ts --include-detail
 *   npx tsx scripts/diagnose-performance-log-violations.ts --ids 772,774,775,776 --include-detail
 *
 * The predicate is shared with scripts/full-v8-audit.ts. The script requires a
 * real DATABASE_URL, verifies transaction_read_only=on, and rolls back before
 * printing its JSON report. It never archives, updates, deletes, or inserts
 * rows, and it never calls an odds provider. Raw top10_detail is opt-in because
 * it can be large; the default report includes its JSON type and array length.
 */

import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { buildDatabasePoolConfig } from "../src/db/config";
import {
  PERFORMANCE_LOG_VIOLATION_CHECKS,
  PERFORMANCE_LOG_VIOLATION_PREDICATE,
} from "../src/lib/performance/performanceLogInvariants";
import { rollupPerformancePicks } from "../src/lib/performance/performanceRollup";

for (const file of [".env.local", ".env"]) {
  loadEnv({ path: resolve(process.cwd(), file), override: false, quiet: true });
}

const BASE_COLUMNS = `id, event_id, match_label, home_team, away_team, league, league_slug,
  competition_name, match_date, ranking_mode, feature, market, selection, outcome,
  is_pre_match, forecast_snapshot_id, created_at, total_picks, hits, misses, pending,
  accuracy, home_score, away_score, actual_result_status, actual_result_source,
  actual_result_verified_at, actual_result_reason`;
const VIOLATION_FLAG_NAMES = new Set<string>(PERFORMANCE_LOG_VIOLATION_CHECKS.map((check) => check.name));
const VIOLATION_FLAG_COLUMNS = PERFORMANCE_LOG_VIOLATION_CHECKS
  .map((check) => `(${check.sql}) AS ${check.name}`)
  .join(",\n  ");

interface CliOptions {
  includeDetail: boolean;
  ids: number[];
  help: boolean;
}

function parseIds(value: string): number[] {
  const ids = value.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    if (!/^\d+$/.test(part)) throw new Error(`Invalid performance_log id: ${part}`);
    const id = Number(part);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid performance_log id: ${part}`);
    return id;
  });
  if (ids.length === 0) throw new Error("--ids requires at least one positive integer");
  return [...new Set(ids)];
}

function parseArgs(argv: string[]): CliOptions {
  let includeDetail = false;
  let help = false;
  let ids: number[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--include-detail") includeDetail = true;
    else if (argument === "--ids") {
      const value = argv[++index];
      if (!value) throw new Error("--ids requires a comma-separated list of ids");
      ids = [...ids, ...parseIds(value)];
    } else if (argument.startsWith("--ids=")) {
      ids = [...ids, ...parseIds(argument.slice("--ids=".length))];
    } else if (argument === "--json") continue; // JSON is always the output format.
    else if (argument === "--help" || argument === "-h") help = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  return { includeDetail, ids: [...new Set(ids)], help };
}

function printHelp(): void {
  console.log(`Read-only performance_log violation diagnostic

Usage:
  npx tsx scripts/diagnose-performance-log-violations.ts
  npx tsx scripts/diagnose-performance-log-violations.ts --include-detail
  npx tsx scripts/diagnose-performance-log-violations.ts --ids 772,774,775,776 --include-detail

Requires DATABASE_URL. Uses BEGIN READ ONLY and ROLLBACK; performs no writes,
archiving, provider requests, or in-memory database fallback. Output is JSON.
--ids selects rows directly for historical inspection, bypassing the current-
violation predicate; --include-detail adds raw JSON and its rollup.`);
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

/** Preserve non-finite numbers as strings instead of JSON.stringify turning them into null. */
function jsonSafe(value: unknown): unknown {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : String(value);
  }
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, jsonSafe(nested)]),
    );
  }
  return value;
}

function violationReasons(row: QueryResultRow, requireReason = true): string[] {
  const reasons = PERFORMANCE_LOG_VIOLATION_CHECKS
    .filter((check) => row[check.name] === true)
    .map((check) => check.name);
  return reasons.length > 0 || !requireReason
    ? reasons
    : ["predicate_matched_without_boolean_reason"];
}

function serializeRow(
  row: QueryResultRow,
  includeDetail: boolean,
  requireReason = true,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (VIOLATION_FLAG_NAMES.has(key)) continue;
    if (key === "top10_detail" && !includeDetail) continue;
    output[key] = jsonSafe(value);
  }
  if (includeDetail) {
    output.top10_detail_rollup = jsonSafe(rollupPerformancePicks(row.top10_detail));
    output.tenth_pick = Array.isArray(row.top10_detail)
      ? jsonSafe(row.top10_detail[9] ?? null)
      : null;
  }
  output.violation_reasons = violationReasons(row, requireReason);
  return output;
}

function detailColumns(includeDetail: boolean): string {
  if (includeDetail) return "top10_detail";
  return `jsonb_typeof(top10_detail) AS top10_detail_type,
  CASE WHEN jsonb_typeof(top10_detail) = 'array'
       THEN jsonb_array_length(top10_detail) END AS top10_detail_rows`;
}

function diagnosticQuery(includeDetail: boolean, ids: number[]): string {
  // IDs are parsed as positive integers above, so this list cannot become SQL.
  const selection = ids.length > 0 ? `id IN (${ids.join(",")})` : PERFORMANCE_LOG_VIOLATION_PREDICATE;
  return `SELECT ${BASE_COLUMNS},
  ${detailColumns(includeDetail)},
  ${VIOLATION_FLAG_COLUMNS}
FROM public.performance_log
WHERE ${selection}
ORDER BY id`;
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
    console.error("FAIL: DATABASE_URL is required; no in-memory or synthetic database fallback is permitted.");
    return 2;
  }

  let pool: Pool | undefined;
  let client: PoolClient | undefined;
  let transactionOpen = false;
  try {
    pool = new Pool({ ...buildDatabasePoolConfig(), max: 1 });
    client = await pool.connect();
    transactionOpen = true;
    await client.query("BEGIN READ ONLY");
    const readOnly = await client.query<{ setting: string }>(
      "SELECT current_setting('transaction_read_only') AS setting",
    );
    if (readOnly.rows[0]?.setting !== "on") {
      throw new Error(`expected transaction_read_only=on, received ${readOnly.rows[0]?.setting ?? "unknown"}`);
    }

    const explicitIds = options.ids.length > 0;
    const result = await client.query<QueryResultRow>(diagnosticQuery(options.includeDetail, options.ids));
    const rows = result.rows.map((row) => serializeRow(row, options.includeDetail, !explicitIds));
    const violationRowCount = rows.filter((row) =>
      Array.isArray(row.violation_reasons) && row.violation_reasons.length > 0,
    ).length;
    await client.query("ROLLBACK");
    transactionOpen = false;

    console.log(JSON.stringify({
      schema: "performance-log-violation-diagnostic-v2",
      audited_at: new Date().toISOString(),
      read_only_transaction: true,
      transaction_rolled_back: true,
      database_writes: 0,
      provider_requests: 0,
      include_detail: options.includeDetail,
      selection: explicitIds ? "explicit_ids" : "current_violations",
      requested_ids: options.ids,
      invariant_checks: PERFORMANCE_LOG_VIOLATION_CHECKS.map((check) => check.name),
      row_count: rows.length,
      violation_row_count: violationRowCount,
      rows,
      conclusion: explicitIds
        ? rows.length === 0 ? "NO_ROWS_FOUND" : "ROW_INSPECTION_COMPLETE"
        : rows.length === 0 ? "NO_CURRENT_VIOLATIONS" : "REVIEW_REQUIRED",
      note: "Read-only diagnostic only; no rows were archived, updated, deleted, or inserted.",
    }, null, 2));
    return 0;
  } catch (error) {
    if (client && transactionOpen) {
      try { await client.query("ROLLBACK"); } catch { /* preserve the original error */ }
    }
    console.error(`FAIL performance diagnostic: ${safeError(error)}`);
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
  console.error(`FAIL performance diagnostic: ${safeError(error)}`);
  process.exitCode = 2;
});
