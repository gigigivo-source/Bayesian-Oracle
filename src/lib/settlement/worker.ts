import { and, asc, eq, gt } from "drizzle-orm";
import type { PoolClient } from "pg";
import { db, pool } from "@/db";
import { performanceLog, type PerformanceRow } from "@/db/schema";
import {
  fetchAllScoreboard,
  fetchScoreboardWithStatus,
  type FixtureLite,
} from "@/lib/espn";
import { canonicalLeagueSlug } from "@/lib/leaguePriority";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { ensureSettled } from "@/app/api/cron/settle/ensureSettled";
import { settleEarlyPerformanceRow } from "./earlySettlement";
import { ProviderRateLimiter } from "./providerLimiter";
import { requeueSettlementIds, takeQueuedSettlementIds } from "./proactive";

/**
 * A small, non-overlapping in-process settlement worker for Termux or a
 * long-lived Node server. It is not a replacement for the final cron sweep.
 */

const WORKER_LOCK_KEY = 0x47474947;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 5;
const CANDIDATE_LIMIT = 200;
const ROWS_PER_EVENT = 50;
const LIVE_COOLDOWN_MS = 15_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const FINAL_FALLBACK_AGE_MS = 2 * 60 * 60_000;

interface WorkerState {
  started: boolean;
  running: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  intervalMs: number;
  batchSize: number;
  unref: boolean;
  cursor: string | null;
  cooldowns: Map<string, number>;
}

const globalForWorker = globalThis as typeof globalThis & {
  __gigiSettlementWorker?: WorkerState;
  __gigiSettlementProviderLimiter?: ProviderRateLimiter;
};

function workerState(): WorkerState {
  return (globalForWorker.__gigiSettlementWorker ??= {
    started: false,
    running: false,
    timer: null,
    intervalMs: DEFAULT_INTERVAL_MS,
    batchSize: DEFAULT_BATCH_SIZE,
    unref: true,
    cursor: null,
    cooldowns: new Map<string, number>(),
  });
}

function positiveInteger(name: string, fallback: number, maximum: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw > 0 ? Math.min(raw, maximum) : fallback;
}

function limiter(): ProviderRateLimiter {
  return (globalForWorker.__gigiSettlementProviderLimiter ??= new ProviderRateLimiter({
    minIntervalMs: positiveInteger("SETTLEMENT_PROVIDER_MIN_INTERVAL_MS", 1_000, 60_000),
    baseBackoffMs: positiveInteger("SETTLEMENT_PROVIDER_BASE_BACKOFF_MS", 1_000, 60_000),
    maxBackoffMs: positiveInteger("SETTLEMENT_PROVIDER_MAX_BACKOFF_MS", 60_000, 5 * 60_000),
  }));
}

export interface SettlementWorkerTickResult {
  events: number;
  rows: number;
  earlyResolved: number;
  finalRuns: number;
  queued: number;
  skipped: boolean;
  error?: string;
}

function tickResult(partial: Partial<SettlementWorkerTickResult> = {}): SettlementWorkerTickResult {
  return {
    events: 0,
    rows: 0,
    earlyResolved: 0,
    finalRuns: 0,
    queued: 0,
    skipped: false,
    ...partial,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finalScore(fixture: FixtureLite): boolean {
  return fixture.state === "post" &&
    Boolean(fixture.home && fixture.away) &&
    parseNonNegativeIntegerScore(fixture.home?.score) !== null &&
    parseNonNegativeIntegerScore(fixture.away?.score) !== null;
}

function dayKey(value: string): string | null {
  const day = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day.replace(/-/g, "") : null;
}

async function runScopedSettlement(eventId: string, deadline?: number): Promise<boolean> {
  try {
    const result = await limiter().run("settlement", () => ensureSettled(eventId), { deadline });
    if (result.failed === 0) return true;
    limiter().recordFailure("settlement", new Error(`scoped settlement failed for ${eventId}`));
    return false;
  } catch {
    // ProviderRateLimiter.run has already recorded the thrown failure.
    return false;
  }
}

async function candidateEventIds(cursor: string | null): Promise<string[]> {
  const where = cursor
    ? and(gt(performanceLog.pending, 0), gt(performanceLog.eventId, cursor))
    : gt(performanceLog.pending, 0);
  const rows = await db
    .selectDistinct({ eventId: performanceLog.eventId })
    .from(performanceLog)
    .where(where)
    .orderBy(asc(performanceLog.eventId))
    .limit(CANDIDATE_LIMIT);
  return rows.map((row) => row.eventId);
}

async function rowsForEvent(eventId: string): Promise<PerformanceRow[]> {
  return db
    .select()
    .from(performanceLog)
    .where(and(eq(performanceLog.eventId, eventId), gt(performanceLog.pending, 0)))
    .orderBy(asc(performanceLog.id))
    .limit(ROWS_PER_EVENT);
}

type FixtureCache = Map<string, Promise<FixtureLite[] | null>>;

/** Fetch at most one scoreboard per league/day during a tick. */
async function fixturesForRow(
  row: PerformanceRow,
  cache: FixtureCache,
  deadline: number,
): Promise<FixtureLite[] | null> {
  const day = dayKey(row.matchDate);
  if (!day || row.eventId.includes(":")) return null;
  const slug = canonicalLeagueSlug(row.leagueSlug ?? "");
  if (!slug) return null;
  const key = `${slug}|${day}`;
  const existing = cache.get(key);
  if (existing) return existing;

  const pending = (async (): Promise<FixtureLite[] | null> => {
    try {
      if (slug === "all") {
        const fixtures = await limiter().run("ESPN", () => fetchAllScoreboard(day), { deadline });
        if (fixtures === null) {
          limiter().recordFailure("ESPN", new Error("global scoreboard unavailable"));
          return null;
        }
        return fixtures;
      }
      const result = await limiter().run("ESPN", () => fetchScoreboardWithStatus(slug, day), { deadline });
      if (!result.available) {
        limiter().recordFailure("ESPN", new Error("scoreboard unavailable"));
        return null;
      }
      return result.fixtures;
    } catch {
      // The limiter has recorded thrown provider failures.
      return null;
    }
  })();
  cache.set(key, pending);
  return pending;
}

async function observationForRow(
  row: PerformanceRow,
  cache: FixtureCache,
  deadline: number,
): Promise<FixtureLite | null> {
  const fixtures = await fixturesForRow(row, cache, deadline);
  if (!fixtures) return null;
  // Event id is the trust boundary. Never grade a row from a merely similar
  // team-name match, which could attach another match's score to its picks.
  return fixtures.find((fixture) => fixture.id === row.eventId) ?? null;
}

function canUseFinalFallback(rows: readonly PerformanceRow[], now: number): boolean {
  return rows.some((row) => {
    // A missing scoreboard entry is not evidence that a match is final. Only
    // rows whose stored kickoff is old enough use the multi-source fallback;
    // current rows wait for a later provider observation or the cron sweep.
    const kickoff = Date.parse(row.matchDate);
    return Number.isFinite(kickoff) && now - kickoff >= FINAL_FALLBACK_AGE_MS;
  });
}

interface EventResult {
  rows: number;
  earlyResolved: number;
  finalRuns: number;
  cooldownMs: number;
}

async function processEvent(
  eventId: string,
  cache: FixtureCache,
  deadline: number,
): Promise<EventResult> {
  const rows = await rowsForEvent(eventId);
  if (rows.length === 0) return { rows: 0, earlyResolved: 0, finalRuns: 0, cooldownMs: DEFAULT_COOLDOWN_MS };
  const earlyRows = rows.filter((row) =>
    row.feature == null && row.isPreMatch === true && row.actualResultStatus !== "verified",
  );
  const sourceRow = earlyRows[0] ?? rows.find((row) => row.leagueSlug) ?? rows[0];
  const fixture = await observationForRow(sourceRow, cache, deadline);
  let earlyResolved = 0;
  let finalRuns = 0;

  if (fixture && finalScore(fixture)) {
    finalRuns += 1;
    await runScopedSettlement(eventId, deadline);
    return { rows: rows.length, earlyResolved, finalRuns, cooldownMs: DEFAULT_COOLDOWN_MS };
  }

  if (fixture?.state === "in" && earlyRows.length > 0) {
    for (const row of earlyRows) {
      if (Date.now() >= deadline) break;
      try {
        const result = await settleEarlyPerformanceRow(row, fixture);
        earlyResolved += result.resolved;
      } catch (error) {
        console.warn(`[settlement-worker] early grading failed for ${eventId}: ${errorMessage(error)}`);
      }
    }
    return {
      rows: rows.length,
      earlyResolved,
      finalRuns,
      cooldownMs: earlyResolved > 0 ? LIVE_COOLDOWN_MS : DEFAULT_COOLDOWN_MS,
    };
  }

  // A scoreboard miss is not proof that a match is unfinished. Only old rows
  // use the existing multi-source final resolver; current live rows wait for a
  // later observation instead of causing a provider fan-out.
  if (!fixture && canUseFinalFallback(rows, Date.now())) {
    finalRuns += 1;
    await runScopedSettlement(eventId, deadline);
  }
  return { rows: rows.length, earlyResolved, finalRuns, cooldownMs: DEFAULT_COOLDOWN_MS };
}

/**
 * Run one bounded tick. The advisory lock prevents two Termux processes from
 * walking the same backlog, while the existing row CAS guards protect against
 * the regular cron and request-driven settlement paths.
 */
export async function runSettlementWorkerTick(): Promise<SettlementWorkerTickResult> {
  const state = workerState();
  if (state.running) return tickResult({ skipped: true });
  state.running = true;
  let client: PoolClient | null = null;
  let locked = false;
  const result = tickResult();
  const deadline = Date.now() + positiveInteger("SETTLEMENT_WORKER_TICK_BUDGET_MS", 20_000, 120_000);

  try {
    client = await pool.connect();
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [WORKER_LOCK_KEY],
    );
    locked = lock.rows[0]?.locked === true;
    if (!locked) return tickResult({ ...result, skipped: true });

    const batchSize = state.batchSize;
    const queuedIds = takeQueuedSettlementIds(batchSize);
    const queuedSet = new Set(queuedIds);
    result.queued = queuedIds.length;
    const failedQueued: string[] = [];
    for (const eventId of queuedIds) {
      if (Date.now() >= deadline) {
        failedQueued.push(eventId);
        continue;
      }
      const ok = await runScopedSettlement(eventId, deadline);
      state.cooldowns.set(eventId, Date.now() + DEFAULT_COOLDOWN_MS);
      if (!ok) failedQueued.push(eventId);
    }
    if (failedQueued.length > 0) requeueSettlementIds(failedQueued);

    let candidates = await candidateEventIds(state.cursor);
    if (candidates.length === 0 && state.cursor !== null) {
      state.cursor = null;
      candidates = await candidateEventIds(null);
    }

    const now = Date.now();
    const selected: string[] = [];
    let examinedCursor = state.cursor;
    for (const eventId of candidates) {
      examinedCursor = eventId;
      if (queuedSet.has(eventId)) continue;
      if ((state.cooldowns.get(eventId) ?? 0) > now) continue;
      selected.push(eventId);
      if (selected.length >= batchSize) break;
    }
    state.cursor = examinedCursor;
    result.events = selected.length;

    const cache: FixtureCache = new Map();
    for (const eventId of selected) {
      if (Date.now() >= deadline) break;
      try {
        const eventResult = await processEvent(eventId, cache, deadline);
        result.rows += eventResult.rows;
        result.earlyResolved += eventResult.earlyResolved;
        result.finalRuns += eventResult.finalRuns;
        state.cooldowns.set(eventId, Date.now() + eventResult.cooldownMs);
      } catch (error) {
        console.warn(`[settlement-worker] event ${eventId} failed: ${errorMessage(error)}`);
        state.cooldowns.set(eventId, Date.now() + DEFAULT_COOLDOWN_MS);
      }
    }

    if (state.cooldowns.size > 5_000) {
      const cutoff = Date.now() - 24 * 60 * 60_000;
      for (const [eventId, at] of state.cooldowns) {
        if (at < cutoff) state.cooldowns.delete(eventId);
      }
    }
    return result;
  } catch (error) {
    limiter().recordFailure("worker", error);
    return tickResult({ ...result, skipped: true, error: errorMessage(error) });
  } finally {
    if (client) {
      if (locked) {
        try {
          await client.query("SELECT pg_advisory_unlock($1)", [WORKER_LOCK_KEY]);
        } catch {
          // The session is released below; a failed unlock must not hide the tick result.
        }
      }
      client.release();
    }
    state.running = false;
  }
}

export interface SettlementWorkerOptions {
  intervalMs?: number;
  batchSize?: number;
  /** Standalone scripts use false; Next instrumentation uses true. */
  unref?: boolean;
}

function scheduleNext(): void {
  const state = workerState();
  if (!state.started || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void runSettlementWorkerTick().finally(() => scheduleNext());
  }, state.intervalMs);
  if (state.unref) state.timer.unref?.();
}

/** Start the singleton recursive timer. Repeated calls are harmless. */
export function startSettlementWorker(options: SettlementWorkerOptions = {}): void {
  const state = workerState();
  if (state.started) return;
  state.started = true;
  state.intervalMs = Math.max(1_000, options.intervalMs ?? positiveInteger("SETTLEMENT_WORKER_INTERVAL_MS", DEFAULT_INTERVAL_MS, 3_600_000));
  state.batchSize = Math.max(1, options.batchSize ?? positiveInteger("SETTLEMENT_WORKER_BATCH_SIZE", DEFAULT_BATCH_SIZE, 20));
  state.unref = options.unref ?? true;
  void runSettlementWorkerTick().finally(() => scheduleNext());
}

export function stopSettlementWorker(): void {
  const state = workerState();
  state.started = false;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
}
