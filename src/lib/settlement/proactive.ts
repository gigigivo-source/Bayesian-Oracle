import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import type { FixtureLite } from "@/lib/espn";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { isDiagnosticReadOnly } from "@/lib/diagnosticReadOnly";

/**
 * Provider-arrival coordination for proactive settlement.
 *
 * This module is called only at provider-backed route boundaries, never with
 * a browser-supplied fixture. It schedules the existing scoped settlement in
 * the current Next request and keeps a bounded fallback queue for the
 * Termux/in-process worker. No provider request is made here.
 */

const ARRIVAL_COOLDOWN_MS = 10 * 60_000;
const IMMEDIATE_BATCH_SIZE = 5;
const QUEUE_LIMIT = 200;

interface ArrivalState {
  recent: Map<string, number>;
  queue: string[];
  queued: Set<string>;
}

const globalForArrival = globalThis as typeof globalThis & {
  __gigiSettlementArrival?: ArrivalState;
};

function arrivalState(): ArrivalState {
  return (globalForArrival.__gigiSettlementArrival ??= {
    recent: new Map<string, number>(),
    queue: [],
    queued: new Set<string>(),
  });
}

function enabled(): boolean {
  const explicit = (process.env.SETTLEMENT_PROACTIVE_ENABLED ?? "").trim();
  if (explicit === "0") return false;
  if (explicit === "1") return true;
  // Vitest and other import-only tooling must not start database work merely
  // because a fixture fixture happens to be post-match.
  return process.env.NODE_ENV !== "test";
}

/** Pure validation used by the route hook and by diagnostics. */
export function finalFixtureEventIds(fixtures: readonly FixtureLite[]): string[] {
  const ids = new Set<string>();
  if (!Array.isArray(fixtures)) return [];
  for (const fixture of fixtures) {
    if (!fixture?.id || fixture.state !== "post") continue;
    if (!fixture.home || !fixture.away) continue;
    if (parseNonNegativeIntegerScore(fixture.home.score) === null) continue;
    if (parseNonNegativeIntegerScore(fixture.away.score) === null) continue;
    ids.add(fixture.id);
  }
  return [...ids];
}

function enqueue(eventId: string): void {
  const state = arrivalState();
  if (state.queued.has(eventId) || state.queue.length >= QUEUE_LIMIT) return;
  state.queue.push(eventId);
  state.queued.add(eventId);
}

/**
 * Observe a provider-backed fixture collection. The immediate schedule is
 * synchronous so Next's request-scoped after() remains valid. The queue is the
 * fallback when after() is unavailable or the process is running the worker.
 */
export function observeFinalFixtures(fixtures: readonly FixtureLite[]): string[] {
  if (isDiagnosticReadOnly()) return [];
  if (!enabled()) return [];
  const ids = finalFixtureEventIds(fixtures);
  if (ids.length === 0) return [];
  const state = arrivalState();
  const now = Date.now();
  const fresh: string[] = [];
  for (const eventId of ids) {
    const previous = state.recent.get(eventId) ?? 0;
    if (now - previous < ARRIVAL_COOLDOWN_MS) continue;
    state.recent.set(eventId, now);
    fresh.push(eventId);
    enqueue(eventId);
  }

  // Bound memory as well as provider work. Old entries are only housekeeping;
  // the database remains the source of truth for pending rows.
  if (state.recent.size > 2_000) {
    for (const [eventId, at] of state.recent) {
      if (now - at > ARRIVAL_COOLDOWN_MS) state.recent.delete(eventId);
    }
  }
  if (fresh.length === 0) return [];
  scheduleEnsureSettled(fresh.slice(0, IMMEDIATE_BATCH_SIZE));
  return fresh;
}

/** Remove a bounded batch for the worker; failed work can be put back. */
export function takeQueuedSettlementIds(limit: number): string[] {
  const state = arrivalState();
  const count = Math.max(0, Math.min(Math.floor(limit), state.queue.length));
  const ids = state.queue.splice(0, count);
  for (const id of ids) state.queued.delete(id);
  return ids;
}

export function requeueSettlementIds(ids: readonly string[]): void {
  const state = arrivalState();
  const unique = [...new Set(ids)].filter((id) => id && !state.queued.has(id));
  const available = Math.max(0, QUEUE_LIMIT - state.queue.length);
  const accepted = unique.slice(0, available);
  state.queue.unshift(...accepted);
  for (const id of accepted) state.queued.add(id);
}
