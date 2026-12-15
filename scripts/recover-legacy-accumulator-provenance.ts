#!/usr/bin/env tsx
/**
 * Audit-first recovery of legacy accumulator quote provenance.
 *
 * Safe default: read-only dry run. Nothing is changed unless --apply is passed.
 * Even with --apply, the only field ever changed is saved_slips.tracking_key;
 * settlement status, odds, stake, picks, and performance rows are untouched.
 *
 *   npm run slips:recover:legacy -- --dry-run --log-file "$HOME/slips-dry.jsonl"
 *   npm run slips:recover:legacy -- --apply   --log-file "$HOME/slips-apply.jsonl"
 */

import { config as loadEnv } from "dotenv";
import { open, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Pool, type QueryResultRow } from "pg";
import {
  assessLegacySlipForRecovery,
  buildLegacySlipRecoveryTrackingKey,
  type LegacySlipAudit,
  type LegacySlipRecord,
} from "../src/lib/engine/legacySlipRecovery";
import {
  hasCommonBookmakerQuoteProvenance,
  isVerifiedBookmakerTrackingKey,
} from "../src/lib/engine/accumulatorPricing";

for (const file of [".env.local", ".env"]) {
  loadEnv({ path: resolve(process.cwd(), file), override: false, quiet: true });
}

interface CliOptions {
  apply: boolean;
  logFile: string | null;
  help: boolean;
}

interface RecoveryDbRow extends QueryResultRow {
  id: number;
  name: string;
  slip_type: string;
  picks: unknown;
  combined_odds: number;
  combined_prob: number;
  stake: number | null;
  status: string;
  ranking_mode: string | null;
  is_pre_match: boolean | null;
  has_pre_match_column: boolean;
  tracking_key: string | null;
  has_tracking_key_column: boolean;
  created_at: Date | string;
  audit_slip_id: number | null;
  audit_status: string | null;
  audit_total_legs: number | null;
  audit_won_legs: number | null;
  audit_lost_legs: number | null;
  audit_void_legs: number | null;
  audit_combined_odds: number | null;
  audit_stake: number | null;
  audit_return_amount: number | null;
  audit_pnl: number | null;
  audit_leg_results: unknown;
}

interface LogRecord {
  event: string;
  [key: string]: unknown;
}

interface SavedSlipsScan {
  rows: RecoveryDbRow[];
  hasPreMatchColumn: boolean;
  hasTrackingKeyColumn: boolean;
  hasAuditTable: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let apply = false;
  let dryRun = false;
  let logFile: string | null = null;
  let help = false;

  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--log-file") {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error("--log-file needs a path");
      logFile = value;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (apply && dryRun) throw new Error("Choose only one of --apply or --dry-run");
  return { apply, logFile, help };
}

function printHelp(): void {
  console.log(`Legacy accumulator provenance recovery

Usage:
  npm run slips:recover:legacy -- --dry-run [--log-file PATH]
  npm run slips:recover:legacy -- --apply   [--log-file PATH]

Dry-run is the default. --apply changes only tracking_key for rows that pass
all lineage, quote, and settlement-audit checks. No status or odds are changed.
If tracking_key is absent, rows remain unverified; the script never invents keys.
The script reads .env.local and .env, and never prints DATABASE_URL.
`);
}

async function createLogger(path: string | null) {
  const file = path ? resolve(process.cwd(), path) : null;
  const handle = file
    ? await (async () => {
        await mkdir(dirname(file), { recursive: true });
        return open(file, "wx", 0o600);
      })()
    : null;

  return {
    async write(record: LogRecord): Promise<void> {
      const line = JSON.stringify({ at: new Date().toISOString(), ...record });
      console.log(line);
      if (handle) await handle.writeFile(`${line}\n`, { encoding: "utf8" });
    },
    async close(): Promise<void> {
      await handle?.close();
    },
    file,
  };
}

function toAudit(row: RecoveryDbRow): LegacySlipAudit | null {
  if (row.audit_slip_id === null || row.audit_slip_id === undefined) return null;
  return {
    status: row.audit_status,
    totalLegs: row.audit_total_legs,
    wonLegs: row.audit_won_legs,
    lostLegs: row.audit_lost_legs,
    voidLegs: row.audit_void_legs,
    combinedOdds: row.audit_combined_odds,
    stake: row.audit_stake,
    returnAmount: row.audit_return_amount,
    pnl: row.audit_pnl,
    legResults: row.audit_leg_results,
  };
}

function toSlipRecord(row: RecoveryDbRow): LegacySlipRecord {
  return {
    id: row.id,
    name: row.name,
    slipType: row.slip_type,
    picks: row.picks,
    combinedOdds: row.combined_odds,
    combinedProb: row.combined_prob,
    stake: row.stake,
    status: row.status,
    rankingMode: row.ranking_mode,
    isPreMatch: row.is_pre_match,
    preMatchColumnPresent: row.has_pre_match_column,
    trackingKey: row.tracking_key,
    trackingKeyColumnPresent: row.has_tracking_key_column,
    createdAt: row.created_at,
    audit: toAudit(row),
  };
}

async function readSavedSlips(pool: Pool): Promise<SavedSlipsScan> {
  const schemaCheck = await pool.query<{
    has_pre_match_column: boolean;
    has_tracking_key_column: boolean;
    has_audit_table: boolean;
  }>(`
    SELECT
      EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'saved_slips'
           AND column_name = 'is_pre_match'
      ) AS has_pre_match_column,
      EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'saved_slips'
           AND column_name = 'tracking_key'
      ) AS has_tracking_key_column,
      to_regclass('public.accumulator_performance') IS NOT NULL AS has_audit_table
  `);
  const hasPreMatchColumn = schemaCheck.rows[0]?.has_pre_match_column === true;
  const hasTrackingKeyColumn = schemaCheck.rows[0]?.has_tracking_key_column === true;
  const hasAuditTable = schemaCheck.rows[0]?.has_audit_table === true;
  const preMatchSelect = hasPreMatchColumn
    ? "s.is_pre_match AS is_pre_match, true AS has_pre_match_column"
    : "NULL::boolean AS is_pre_match, false AS has_pre_match_column";
  const trackingKeySelect = hasTrackingKeyColumn
    ? "s.tracking_key AS tracking_key, true AS has_tracking_key_column"
    : "NULL::text AS tracking_key, false AS has_tracking_key_column";

  const auditSelect = hasAuditTable
    ? `p.slip_id AS audit_slip_id,
       p.status AS audit_status,
       p.total_legs AS audit_total_legs,
       p.won_legs AS audit_won_legs,
       p.lost_legs AS audit_lost_legs,
       p.void_legs AS audit_void_legs,
       p.combined_odds AS audit_combined_odds,
       p.stake AS audit_stake,
       p.return_amount AS audit_return_amount,
       p.pnl AS audit_pnl,
       p.leg_results AS audit_leg_results`
    : `NULL::integer AS audit_slip_id,
       NULL::text AS audit_status,
       NULL::integer AS audit_total_legs,
       NULL::integer AS audit_won_legs,
       NULL::integer AS audit_lost_legs,
       NULL::integer AS audit_void_legs,
       NULL::real AS audit_combined_odds,
       NULL::real AS audit_stake,
       NULL::real AS audit_return_amount,
       NULL::real AS audit_pnl,
       NULL::jsonb AS audit_leg_results`;
  const auditJoin = hasAuditTable
    ? "LEFT JOIN public.accumulator_performance p ON p.slip_id = s.id"
    : "";

  const result = await pool.query<RecoveryDbRow>(`
    SELECT
      s.id, s.name, s.slip_type, s.picks, s.combined_odds, s.combined_prob,
      s.stake, s.status, s.ranking_mode, ${preMatchSelect}, ${trackingKeySelect}, s.created_at,
      ${auditSelect}
    FROM public.saved_slips s
    ${auditJoin}
    ORDER BY s.id ASC
  `);

  return { rows: result.rows, hasPreMatchColumn, hasTrackingKeyColumn, hasAuditTable };
}

async function updateTrackingKey(
  pool: Pool,
  record: LegacySlipRecord,
  trackingKey: string,
): Promise<boolean> {
  if (!record.trackingKeyColumnPresent) return false;
  const preMatchGuard = record.preMatchColumnPresent ? "AND is_pre_match = $11" : "";
  const trackingKeyParameter = record.preMatchColumnPresent ? "$12" : "$11";
  const values = [
    trackingKey,
    record.id,
    record.name,
    record.slipType,
    JSON.stringify(record.picks),
    record.combinedOdds,
    record.combinedProb,
    record.stake,
    record.status,
    record.rankingMode,
    ...(record.preMatchColumnPresent ? [record.isPreMatch] : []),
    record.trackingKey,
  ];
  const result = await pool.query<{ id: number }>(`
    UPDATE public.saved_slips
       SET tracking_key = $1
     WHERE id = $2
       AND name = $3
       AND slip_type = $4
       AND picks = $5::jsonb
       AND combined_odds = $6
       AND combined_prob = $7
       AND stake IS NOT DISTINCT FROM $8
       AND status = $9
       AND ranking_mode IS NOT DISTINCT FROM $10
       ${preMatchGuard}
       AND tracking_key IS NOT DISTINCT FROM ${trackingKeyParameter}
    RETURNING id
  `, values);
  return result.rows.length === 1;
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv);
  } catch (error) {
    console.error(`[legacy-slip-recovery] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }

  if (!process.env.DATABASE_URL?.trim()) {
    console.error("[legacy-slip-recovery] DATABASE_URL is required (read from .env.local or .env)");
    process.exitCode = 2;
    return;
  }

  let logger: Awaited<ReturnType<typeof createLogger>> | null = null;
  let pool: Pool | null = null;
  try {
    logger = await createLogger(options.logFile);
    const apply = options.apply;
    await logger.write({
      event: "start",
      mode: apply ? "apply" : "dry-run",
      logFile: logger.file,
      defaultIsReadOnly: !apply,
      onlyMutableField: "saved_slips.tracking_key",
      settlementStatusWillChange: false,
    });

    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 15_000,
      max: 2,
    });
    const scan = await readSavedSlips(pool);
    const { rows } = scan;
    await logger.write({
      event: "schema",
      savedSlipsPreMatchColumn: scan.hasPreMatchColumn ? "present" : "absent",
      savedSlipsTrackingKeyColumn: scan.hasTrackingKeyColumn ? "present" : "absent",
      preMatchFallback: !scan.hasPreMatchColumn && scan.hasTrackingKeyColumn
        ? "legacy_key_plus_fixture_dates"
        : null,
      trackingKeyFallback: scan.hasTrackingKeyColumn
        ? null
        : "none_existing_rows_unverifiable_without_server_marker",
      accumulatorPerformanceTable: scan.hasAuditTable ? "present" : "absent",
    });
    let eligible = 0;
    let updated = 0;
    let unchanged = 0;
    let alreadyVerified = 0;

    for (const row of rows) {
      const record = toSlipRecord(row);
      if (isVerifiedBookmakerTrackingKey(record.trackingKey)) {
        if (hasCommonBookmakerQuoteProvenance(record.picks, record.trackingKey)) {
          alreadyVerified++;
          await logger.write({
            event: "candidate",
            id: record.id,
            name: record.name,
            classification: "already_verified",
            reason: "recognized_tracking_key_and_valid_leg_provenance",
            changed: false,
          });
        } else {
          unchanged++;
          await logger.write({
            event: "candidate",
            id: record.id,
            name: record.name,
            status: record.status,
            classification: "unverified",
            reason: "recognized_tracking_key_but_invalid_leg_quote_provenance",
            changed: false,
          });
        }
        continue;
      }

      const assessment = assessLegacySlipForRecovery(record);
      if (!assessment.eligible) {
        unchanged++;
        await logger.write({
          event: "candidate",
          id: record.id,
          name: record.name,
          status: record.status,
          classification: "unverified",
          reason: assessment.reason,
          changed: false,
        });
        continue;
      }

      eligible++;
      const nextTrackingKey = buildLegacySlipRecoveryTrackingKey(record, assessment.proof);
      if (!apply) {
        await logger.write({
          event: "candidate",
          id: record.id,
          name: record.name,
          classification: "recoverable",
          action: "would_set_tracking_key",
          proposedTrackingKey: nextTrackingKey,
          bookmaker: assessment.proof.bookmaker,
          legCount: assessment.proof.legs.length,
          combinedBookOdds: assessment.proof.combinedBookOdds,
          settlementAuditChecked: assessment.proof.auditChecked,
          preMatchEvidence: assessment.proof.preMatchEvidence,
          changed: false,
        });
        continue;
      }

      await logger.write({
        event: "candidate",
        id: record.id,
        name: record.name,
        classification: "recoverable",
        action: "apply_attempt",
        proposedTrackingKey: nextTrackingKey,
        bookmaker: assessment.proof.bookmaker,
        legCount: assessment.proof.legs.length,
        combinedBookOdds: assessment.proof.combinedBookOdds,
        settlementAuditChecked: assessment.proof.auditChecked,
        preMatchEvidence: assessment.proof.preMatchEvidence,
        changed: false,
      });

      try {
        const changed = await updateTrackingKey(pool, record, nextTrackingKey);
        if (changed) {
          updated++;
          await logger.write({
            event: "candidate",
            id: record.id,
            name: record.name,
            classification: "verified_book",
            action: "tracking_key_updated",
            trackingKey: nextTrackingKey,
            bookmaker: assessment.proof.bookmaker,
            legCount: assessment.proof.legs.length,
            combinedBookOdds: assessment.proof.combinedBookOdds,
            settlementAuditChecked: assessment.proof.auditChecked,
            preMatchEvidence: assessment.proof.preMatchEvidence,
            changed: true,
            statusChanged: false,
          });
        } else {
          unchanged++;
          await logger.write({
            event: "candidate",
            id: record.id,
            name: record.name,
            classification: "unverified",
            reason: "row_changed_since_audit_or_snapshot_no_longer_matches",
            changed: false,
          });
        }
      } catch (error) {
        unchanged++;
        await logger.write({
          event: "candidate",
          id: record.id,
          name: record.name,
          classification: "unverified",
          reason: "tracking_key_update_failed",
          error: error instanceof Error ? error.message : String(error),
          changed: false,
        });
      }
    }

    await logger.write({
      event: "summary",
      mode: apply ? "apply" : "dry-run",
      inspected: rows.length,
      recoverable: eligible,
      updated,
      unchangedUnverified: unchanged,
      alreadyVerified,
      statusFieldsChanged: 0,
      logFile: logger.file,
    });
  } catch (error) {
    if (logger) {
      await logger.write({
        event: "fatal",
        error: error instanceof Error ? error.message : String(error),
        changesAlreadyAppliedMayNeedReview: options.apply,
      }).catch(() => undefined);
    } else {
      console.error("[legacy-slip-recovery] failed:", error);
    }
    process.exitCode = 1;
  } finally {
    await pool?.end().catch(() => undefined);
    await logger?.close().catch((error: unknown) => {
      console.error("[legacy-slip-recovery] could not close log file:", error);
      process.exitCode = 1;
    });
  }
}

void main();
