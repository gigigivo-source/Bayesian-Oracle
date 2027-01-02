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

interface DiagnosticBackgroundTask {
  work: Promise<unknown>;
  observation: DiagnosticObservation;
}

interface DiagnosticState {
  mode: DiagnosticMode;
  suppressed: SuppressedDiagnosticWrite[];
  observations: DiagnosticObservation[];
  label: string;
  /** Detached work associated with pending background observations. */
  backgroundTasks: Set<DiagnosticBackgroundTask>;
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
    { mode, suppressed: [], observations: [], label: mode, backgroundTasks: new Set(), databaseClient: options.databaseClient },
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

/**
 * Record detached work without treating a timeout race as its settlement.
 *
 * The observation remains in the report after the work finishes, but its
 * status changes from pending to settled. This preserves the timeout evidence
 * while allowing the probe to distinguish it from work that is still running.
 */
export function recordDiagnosticBackgroundObservation(
  data: Record<string, unknown>,
  work: Promise<unknown>,
): void {
  const state = storage.getStore();
  if (!state) return;

  const observation: DiagnosticObservation = {
    label: state.label,
    kind: "diagnostic.background",
    data: { ...data, status: "pending" },
  };
  const task: DiagnosticBackgroundTask = { work, observation };
  state.observations.push(observation);
  state.backgroundTasks.add(task);

  const settle = (): void => {
    if (!state.backgroundTasks.delete(task)) return;
    observation.data = { ...observation.data, status: "settled" };
  };
  // Both branches are handled: an aborted fetch may reject after the timeout
  // race has already returned its caller-facing result.
  void work.then(settle, settle);
}

/** Count only background observations whose underlying work is still pending. */
export function countPendingDiagnosticBackgroundWork(
  observations: readonly DiagnosticObservation[] = diagnosticObservations(),
): number {
  return observations.filter((observation) =>
    observation.kind === "diagnostic.background" && observation.data.status !== "settled"
  ).length;
}

/**
 * Wait for detached diagnostic work, including work started while waiting.
 * A timeout is deliberately non-destructive: pending observations stay pending
 * and the caller can fail the diagnostic closed instead of hiding the work.
 */
export async function waitForDiagnosticBackgroundWork(graceMs: number): Promise<boolean> {
  const state = storage.getStore();
  if (!state) return true;

  const deadline = Date.now() + Math.max(0, graceMs);
  while (state.backgroundTasks.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const tasks = [...state.backgroundTasks];
    const settled = Promise.allSettled(tasks.map((task) => task.work)).then(() => true);
    const timeout = new Promise<false>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(false), remaining);
    });
    const completed = await Promise.race([settled, timeout]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (!completed) return false;
  }

  // Also fail closed for any legacy/direct background observation that was not
  // registered with a task. All production emitters use the tracked variant.
  return countPendingDiagnosticBackgroundWork(state.observations) === 0;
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
