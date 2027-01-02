import type { PoolClient } from "pg";

/**
 * Real PostgreSQL evidence for the match diagnostic's single read-only
 * transaction. The caller must already have executed BEGIN READ ONLY and
 * resolved a snapshot id. Each probe uses a savepoint so an expected SQL error
 * does not leave the transaction unusable for the subsequent route walk.
 */

export type TransactionProbeOutcome = "refused" | "unexpected_success" | "error" | "rollback_error";

export interface TransactionProbeEvidence {
  operation: "write" | "locking_read";
  sql: string;
  outcome: TransactionProbeOutcome;
  sqlstate: string | null;
  message: string | null;
  row_count: number | null;
  savepoint_rollback_completed: boolean;
  savepoint_released: boolean;
}

export interface DiagnosticTransactionProof {
  same_client: true;
  read_only_setting: string | null;
  read_only_setting_after_probes: string | null;
  write_attempt: TransactionProbeEvidence;
  locking_attempt: TransactionProbeEvidence | null;
  passed: boolean;
  errors: string[];
}

interface ErrorDetails {
  sqlstate: string | null;
  message: string;
}

function errorDetails(error: unknown): ErrorDetails {
  if (error !== null && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? record.code : null;
    const message = typeof record.message === "string" ? record.message : String(error);
    return { sqlstate: code, message: sanitizeMessage(message) };
  }
  return { sqlstate: null, message: sanitizeMessage(String(error)) };
}

function sanitizeMessage(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]")
    .slice(0, 1_000);
}

function errorText(error: unknown): string {
  const details = errorDetails(error);
  return details.sqlstate ? `${details.sqlstate}: ${details.message}` : details.message;
}

async function transactionReadOnlySetting(client: PoolClient): Promise<string | null> {
  const result = await client.query<{ setting: string }>(
    "SELECT current_setting('transaction_read_only') AS setting",
  );
  return result.rows[0]?.setting ?? null;
}

function emptyProbe(operation: "write" | "locking_read", sql: string): TransactionProbeEvidence {
  return {
    operation,
    sql,
    outcome: "error",
    sqlstate: null,
    message: null,
    row_count: null,
    savepoint_rollback_completed: false,
    savepoint_released: false,
  };
}

async function savepointProbe(
  client: PoolClient,
  savepoint: string,
  operation: "write" | "locking_read",
  sql: string,
  params: readonly unknown[] = [],
): Promise<TransactionProbeEvidence> {
  if (!/^[a-z_][a-z0-9_]*$/.test(savepoint)) {
    throw new Error(`Invalid diagnostic savepoint name: ${savepoint}`);
  }
  const evidence = emptyProbe(operation, sql);
  let savepointOpen = false;
  let queryError: unknown;
  let rollbackError: unknown;
  let releaseError: unknown;

  try {
    await client.query(`SAVEPOINT ${savepoint}`);
    savepointOpen = true;
    try {
      const result = await client.query(sql, [...params]);
      evidence.row_count = result.rowCount;
    } catch (error) {
      queryError = error;
    }
  } catch (error) {
    queryError = error;
  }

  if (savepointOpen) {
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      evidence.savepoint_rollback_completed = true;
    } catch (error) {
      rollbackError = error;
    }
    try {
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      evidence.savepoint_released = true;
    } catch (error) {
      releaseError = error;
    }
  }

  const details = queryError ? errorDetails(queryError) : null;
  evidence.sqlstate = details?.sqlstate ?? null;
  evidence.message = details?.message ?? (rollbackError || releaseError ? errorText(rollbackError ?? releaseError) : null);
  if (rollbackError || releaseError) {
    evidence.outcome = "rollback_error";
    evidence.message = [evidence.message, rollbackError ? `rollback: ${errorText(rollbackError)}` : null, releaseError ? `release: ${errorText(releaseError)}` : null]
      .filter((value): value is string => Boolean(value))
      .join("; ");
  } else if (queryError) {
    evidence.outcome = details?.sqlstate === "25006" ? "refused" : "error";
  } else {
    // A successful write/lock is not accepted as diagnostic evidence. The
    // savepoint rollback above still undoes it and releases any lock.
    evidence.outcome = "unexpected_success";
  }
  return evidence;
}

function failedProof(
  readOnlySetting: string | null,
  writeAttempt: TransactionProbeEvidence,
  errors: string[],
): DiagnosticTransactionProof {
  return {
    same_client: true,
    read_only_setting: readOnlySetting,
    read_only_setting_after_probes: null,
    write_attempt: writeAttempt,
    locking_attempt: null,
    passed: false,
    errors,
  };
}

/**
 * Probe the actual server, not the application proxy. A no-row UPDATE is used
 * so an unexpected successful statement cannot modify a fixture. The locking
 * probe targets the already-resolved snapshot and is rolled back to its
 * savepoint immediately if the server unexpectedly permits it.
 */
export async function proveDiagnosticTransaction(
  client: PoolClient,
  snapshotId: number,
): Promise<DiagnosticTransactionProof> {
  if (!Number.isSafeInteger(snapshotId) || snapshotId <= 0) {
    throw new Error("A positive snapshot id is required for the locking proof");
  }

  let readOnlySetting: string | null = null;
  try {
    readOnlySetting = await transactionReadOnlySetting(client);
  } catch (error) {
    return failedProof(null, emptyProbe("write", "UPDATE public.v8_causal_snapshots SET payload = payload WHERE FALSE"), [
      `could not read transaction_read_only: ${errorText(error)}`,
    ]);
  }
  if (readOnlySetting !== "on") {
    return failedProof(readOnlySetting, emptyProbe("write", "UPDATE public.v8_causal_snapshots SET payload = payload WHERE FALSE"), [
      `expected transaction_read_only=on, received ${readOnlySetting ?? "unknown"}`,
    ]);
  }

  const writeSql = "UPDATE public.v8_causal_snapshots SET payload = payload WHERE FALSE";
  const writeAttempt = await savepointProbe(client, "diagnostic_write_probe", "write", writeSql);
  if (writeAttempt.outcome !== "refused" || !writeAttempt.savepoint_rollback_completed || !writeAttempt.savepoint_released) {
    return failedProof(readOnlySetting, writeAttempt, [
      writeAttempt.outcome === "unexpected_success"
        ? "PostgreSQL unexpectedly allowed the diagnostic UPDATE; the route walk was not started."
        : writeAttempt.outcome === "refused"
          ? "The diagnostic UPDATE savepoint was not rolled back and released cleanly; the route walk was not started."
          : `diagnostic UPDATE was not a confirmed read-only refusal: ${writeAttempt.message ?? writeAttempt.outcome}`,
    ]);
  }

  const lockingSql = "SELECT id FROM public.v8_causal_snapshots WHERE id = $1 FOR UPDATE";
  const lockingAttempt = await savepointProbe(client, "diagnostic_lock_probe", "locking_read", lockingSql, [snapshotId]);
  let readOnlySettingAfterProbes: string | null = null;
  const errors: string[] = [];
  try {
    readOnlySettingAfterProbes = await transactionReadOnlySetting(client);
    if (readOnlySettingAfterProbes !== "on") {
      errors.push(`transaction_read_only changed after probes: ${readOnlySettingAfterProbes ?? "unknown"}`);
    }
  } catch (error) {
    errors.push(`could not recheck transaction_read_only: ${errorText(error)}`);
  }
  if (lockingAttempt.outcome !== "refused") {
    errors.push(lockingAttempt.outcome === "unexpected_success"
      ? "PostgreSQL unexpectedly allowed FOR UPDATE; the savepoint was rolled back and the route walk was not started."
      : `diagnostic FOR UPDATE was not a confirmed read-only refusal: ${lockingAttempt.message ?? lockingAttempt.outcome}`);
  }
  if (!writeAttempt.savepoint_rollback_completed || !writeAttempt.savepoint_released ||
      !lockingAttempt.savepoint_rollback_completed || !lockingAttempt.savepoint_released) {
    errors.push("A diagnostic savepoint was not rolled back and released cleanly");
  }

  return {
    same_client: true,
    read_only_setting: readOnlySetting,
    read_only_setting_after_probes: readOnlySettingAfterProbes,
    write_attempt: writeAttempt,
    locking_attempt: lockingAttempt,
    passed: errors.length === 0 && lockingAttempt.outcome === "refused",
    errors,
  };
}
