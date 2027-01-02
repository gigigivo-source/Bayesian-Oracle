import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { configureDiagnosticCacheWriteGuard } from "./diagnosticCache";

export { diagnosticCacheMap } from "./diagnosticCache";

/**
 * Request-scoped guard for the match route's explicit diagnostic modes.
 *
 * Diagnostic requests are deliberately unusual: they need to execute the real
 * source and selector branches without allowing those branches to persist or
 * populate a cache. AsyncLocalStorage keeps that policy attached to the work
 * started by the request, including provider fan-out, without changing global
 * process state or affecting an unrelated request.
 */
export type DiagnosticMode = "frozen" | "live";

export interface SuppressedDiagnosticWrite {
  kind: "cache" | "database" | "settlement" | "monitoring";
  operation: string;
}

export interface DiagnosticObservation {
  label: string;
  kind: string;
  data: Record<string, unknown>;
}

interface DiagnosticState {
  mode: DiagnosticMode;
  suppressed: SuppressedDiagnosticWrite[];
  observations: DiagnosticObservation[];
  label: string;
  /** The raw client used by the script's BEGIN READ ONLY transaction. */
  databaseClient?: PoolClient;
}

export interface DiagnosticReadOnlyOptions {
  databaseClient?: PoolClient;
}

const storage = new AsyncLocalStorage<DiagnosticState>();
const MAX_SUPPRESSED_WRITES = 1_000;

export function isDiagnosticReadOnly(): boolean {
  return storage.getStore() !== undefined;
}

export function currentDiagnosticMode(): DiagnosticMode | null {
  return storage.getStore()?.mode ?? null;
}

export function runDiagnosticReadOnly<T>(
  mode: DiagnosticMode,
  work: () => T | Promise<T>,
  options: DiagnosticReadOnlyOptions = {},
): Promise<T> {
  return storage.run(
    { mode, suppressed: [], observations: [], label: mode, databaseClient: options.databaseClient },
    () => Promise.resolve().then(work),
  );
}

export function diagnosticDatabaseClient(): PoolClient | undefined {
  return storage.getStore()?.databaseClient;
}

export function currentDiagnosticLabel(): string | null {
  return storage.getStore()?.label ?? null;
}

/** Add a label to nested selector probes without changing their synchronous API. */
export function withDiagnosticLabel<T>(label: string, work: () => T): T {
  const state = storage.getStore();
  if (!state) return work();
  return storage.run({ ...state, label }, work);
}

/** Record a small, serializable observation only inside a diagnostic scope. */
export function recordDiagnosticObservation(
  kind: string,
  data: Record<string, unknown>,
): void {
  const state = storage.getStore();
  if (!state) return;
  state.observations.push({ label: state.label, kind, data: { ...data } });
}

export function diagnosticObservations(): readonly DiagnosticObservation[] {
  return storage.getStore()?.observations ?? [];
}

export function diagnosticSuppressedWrites(): readonly SuppressedDiagnosticWrite[] {
  return storage.getStore()?.suppressed ?? [];
}

/** Record a prevented mutation; returning true means the caller must stop. */
export function suppressDiagnosticWrite(
  kind: SuppressedDiagnosticWrite["kind"],
  operation: string,
): boolean {
  const state = storage.getStore();
  if (!state) return false;
  if (state.suppressed.length < MAX_SUPPRESSED_WRITES) {
    state.suppressed.push({ kind, operation });
  }
  return true;
}

configureDiagnosticCacheWriteGuard((operation) => suppressDiagnosticWrite("cache", operation));

/** Parse the opt-in mode without changing the ordinary POST contract. */
export function diagnosticModeFromRequest(req: Request): DiagnosticMode | "invalid" | null {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return null;
  }
  const value = url.searchParams.get("diagnostic");
  if (value === null || value.trim() === "") return null;
  const normalized = value.trim().toLowerCase();
  return normalized === "frozen" || normalized === "live" ? normalized : "invalid";
}
