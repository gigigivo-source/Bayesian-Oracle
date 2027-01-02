import type { FixtureLite } from "@/lib/espn";
import { translateTeamName, type Actual } from "@/lib/v4-predictor";
import {
  exactScoreSelection,
  fixtureCutoffAt,
  isFixtureLocked,
  normalizedMarketProbabilities,
  relativeProbabilityDrift,
  snapshotDecision,
  validateSnapshotDraft,
  validateSnapshotPayload,
  V8_SNAPSHOT_REFRESH_MS,
  type SlateTiming,
} from "./policy";
import { getV8SnapshotStore, type V8SnapshotStore } from "./store";
import type {
  V8SnapshotDraft,
  V8SnapshotPayload,
  V8SnapshotQuoteProvenance,
  V8SnapshotRecord,
  V8SnapshotResponse,
  V8SnapshotRow,
} from "./types";

export interface CoordinateV8SnapshotInput {
  key: string;
  week: number;
  season: string;
  leagueSlug: string;
  fixtures: readonly FixtureLite[];
  actuals: readonly (Actual | null)[];
  timing: SlateTiming;
  generate: () => Promise<V8SnapshotDraft | null>;
  /** Force a new candidate instead of serving a reusable snapshot. */
  forceRefresh?: boolean;
  /** Never fall back to an older snapshot after a strict generation failure. */
  failClosed?: boolean;
  store?: V8SnapshotStore;
  /** Injectable clock for deterministic cutoff tests. */
  clock?: () => Date;
}

export type V8SnapshotCoordinationResult =
  | { status: "served"; record: V8SnapshotRecord; response: V8SnapshotResponse }
  | { status: "published"; record: V8SnapshotRecord; draft: V8SnapshotDraft; response: V8SnapshotResponse }
  | { status: "unavailable"; reason: string };

function cloneRow(row: V8SnapshotRow): V8SnapshotRow {
  return JSON.parse(JSON.stringify(row)) as V8SnapshotRow;
}

function sameTeamName(stored: string, current: string): boolean {
  if (typeof stored !== "string" || typeof current !== "string" ||
      !stored.trim() || !current.trim()) return false;
  return translateTeamName(stored) === translateTeamName(current);
}

/**
 * Results and provider state may move, but the causal slate identity may not.
 * Compare by stable fixture ID rather than array position so reordering ESPN's
 * response does not invalidate an otherwise identical snapshot.
 */
function scheduleMatches(
  record: V8SnapshotRecord,
  fixtures: readonly FixtureLite[],
): boolean {
  try {
    const rows = record.payload.rows;
    if (!Array.isArray(rows) || !Array.isArray(fixtures) ||
        rows.length !== fixtures.length || fixtures.length === 0) return false;
    if (rows.some((row) => !row || typeof row.fixtureId !== "string" || !row.fixtureId.trim() ||
        typeof row.leagueSlug !== "string" || !row.leagueSlug.trim() ||
        typeof row.home?.name !== "string" || !row.home.name.trim() ||
        typeof row.away?.name !== "string" || !row.away.name.trim()) ||
        fixtures.some((fixture) => !fixture || typeof fixture.id !== "string" || !fixture.id.trim() ||
          typeof fixture.leagueSlug !== "string" || !fixture.leagueSlug.trim() ||
          typeof fixture.home?.name !== "string" || !fixture.home.name.trim() ||
          typeof fixture.away?.name !== "string" || !fixture.away.name.trim())) return false;
    if (new Set(rows.map((row) => row.fixtureId)).size !== rows.length ||
        new Set(fixtures.map((fixture) => fixture.id)).size !== fixtures.length) return false;
    const byId = new Map(rows.map((row) => [row.fixtureId, row]));
    return fixtures.every((fixture) => {
      const row = byId.get(fixture.id);
      if (!row || row.leagueSlug !== fixture.leagueSlug) return false;
      const storedKickoff = Date.parse(row.kickoffAt);
      const currentKickoff = Date.parse(fixture.date);
      return Number.isFinite(storedKickoff) && storedKickoff === currentKickoff &&
        sameTeamName(row.home.name, fixture.home.name) &&
        sameTeamName(row.away.name, fixture.away.name);
    });
  } catch {
    return false;
  }
}

function validStoredSnapshot(
  record: V8SnapshotRecord,
  input: CoordinateV8SnapshotInput,
): boolean {
  const payload = record.payload;
  if (!payload || record.key !== input.key || payload.week !== input.week ||
      payload.season !== input.season || payload.leagueSlug !== input.leagueSlug) return false;
  return validateSnapshotPayload(payload) === null;
}

function withDrift(
  draft: V8SnapshotDraft,
  previous: V8SnapshotRecord | null,
): V8SnapshotQuoteProvenance[] | null {
  if (!draft.quoteProvenance) return draft.quoteProvenance ?? null;
  const previousRows = new Map<string, V8SnapshotRow>();
  if (previous) {
    for (const row of previous.payload.rows) previousRows.set(row.fixtureId, row);
  }
  return draft.quoteProvenance.map((entry) => {
    const before = previousRows.get(entry.fixture_id);
    const current = draft.rows.find((row) => row.fixtureId === entry.fixture_id);
    const beforeMarket = before?.market;
    const currentMarket = current?.market;
    if (!beforeMarket || !currentMarket || beforeMarket.bookmaker !== currentMarket.bookmaker) {
      return entry;
    }
    const selection = exactScoreSelection(before?.prediction ?? null);
    if (!selection) return entry;
    const beforeProbabilities = normalizedMarketProbabilities(
      beforeMarket.home,
      beforeMarket.draw,
      beforeMarket.away,
    );
    const currentProbabilities = normalizedMarketProbabilities(
      currentMarket.home,
      currentMarket.draw,
      currentMarket.away,
    );
    if (!beforeProbabilities || !currentProbabilities) return entry;
    const index = selection === "Home" ? 0 : selection === "Draw" ? 1 : 2;
    const drift = relativeProbabilityDrift(
      beforeProbabilities[index],
      currentProbabilities[index],
    );
    return {
      ...entry,
      drift_percentage: drift === null ? null : drift * 100,
    };
  });
}

function currentRow(
  stored: V8SnapshotRow,
  fixtures: readonly FixtureLite[],
  actuals: readonly (Actual | null)[],
): V8SnapshotRow {
  const index = fixtures.findIndex((fixture) => fixture.id === stored.fixtureId);
  if (index < 0) return cloneRow(stored);
  const current = fixtures[index]!;
  return {
    ...cloneRow(stored),
    // Results and provider state are a mutable projection. Prediction, market,
    // status, diagnostics, and causal provenance remain those of the snapshot.
    state: current.state,
    actual: actuals[index] ?? null,
  };
}

/** Build the public response without ever re-running the V8 engine. */
export function materializeV8Snapshot(
  record: V8SnapshotRecord,
  fixtures: readonly FixtureLite[],
  actuals: readonly (Actual | null)[],
  now: Date,
): V8SnapshotResponse {
  const payload = record.payload;
  const nowMs = now.getTime();
  const cutoffMs = Date.parse(payload.cutoffAt);
  const generatedMs = Date.parse(payload.generatedAt);
  const locked = Number.isFinite(cutoffMs) && nowMs >= cutoffMs;
  const nextUpdate = Math.min(generatedMs + V8_SNAPSHOT_REFRESH_MS, cutoffMs);
  return {
    week: payload.week,
    engine: "v8",
    snapshot: {
      id: record.id,
      generatedAt: payload.generatedAt,
      earliestKickoffAt: payload.earliestKickoffAt,
      cutoffAt: payload.cutoffAt,
      locked,
      nextUpdateAt: locked || !Number.isFinite(nextUpdate) ? null : new Date(nextUpdate).toISOString(),
    },
    fixtures: payload.rows.map((row) => {
      const current = currentRow(row, fixtures, actuals);
      return {
        ...current,
        cutoffAt: fixtureCutoffAt(current.kickoffAt),
        locked: isFixtureLocked(current.kickoffAt, nowMs),
      };
    }),
  };
}

function unavailable(reason: string): V8SnapshotCoordinationResult {
  return { status: "unavailable", reason };
}

/**
 * Coordinate one shared slate version. The store lock is held across generation
 * so concurrent users cannot each fan out to stats/odds providers. A second
 * caller re-reads after acquiring the lock and serves the version just written.
 */
export async function coordinateV8Snapshot(
  input: CoordinateV8SnapshotInput,
): Promise<V8SnapshotCoordinationResult> {
  const store = input.store ?? getV8SnapshotStore();
  const clock = input.clock ?? (() => new Date());
  let previous: V8SnapshotRecord | null = null;
  const currentCutoffMs = Date.parse(input.timing.cutoffAt);
  if (!Number.isFinite(currentCutoffMs)) return unavailable("invalid_snapshot_cutoff");

  const responseFor = (record: V8SnapshotRecord): V8SnapshotResponse =>
    materializeV8Snapshot(record, input.fixtures, input.actuals, clock());

  /** Serve a failed refresh only when the old version still matches this slate. */
  const serveReusable = async (): Promise<V8SnapshotCoordinationResult | null> => {
    const latest = await store.loadLatest(input.key);
    if (!latest || !scheduleMatches(latest, input.fixtures) || !validStoredSnapshot(latest, input)) return null;
    if (snapshotDecision(latest.payload, clock().getTime(), currentCutoffMs) !== "serve") {
      return null;
    }
    return { status: "served", record: latest, response: responseFor(latest) };
  };

  const evaluate = async (): Promise<
    | { kind: "serve"; record: V8SnapshotRecord }
    | { kind: "refresh" | "unavailable"; record: V8SnapshotRecord | null }
  > => {
    const latest = await store.loadLatest(input.key);
    const nowMs = clock().getTime();
    previous = null;
    if (!latest) {
      return nowMs >= currentCutoffMs
        ? { kind: "unavailable", record: null }
        : { kind: "refresh", record: null };
    }
    if (!scheduleMatches(latest, input.fixtures) || !validStoredSnapshot(latest, input)) {
      return nowMs >= currentCutoffMs
        ? { kind: "unavailable", record: latest }
        : { kind: "refresh", record: latest };
    }
    previous = latest;
    if (input.forceRefresh) {
      return nowMs < currentCutoffMs
        ? { kind: "refresh", record: latest }
        : { kind: "unavailable", record: latest };
    }
    const decision = snapshotDecision(latest.payload, nowMs, currentCutoffMs);
    if (decision === "serve") return { kind: "serve", record: latest };
    if (decision === "unavailable" && nowMs >= currentCutoffMs) {
      return { kind: "unavailable", record: latest };
    }
    return { kind: "refresh", record: latest };
  };

  const initial = await evaluate();
  if (initial.kind === "serve") {
    return { status: "served", record: initial.record, response: responseFor(initial.record) };
  }
  if (initial.kind === "unavailable") return unavailable("no_causal_snapshot_before_lock");

  return store.withLock(input.key, async (): Promise<V8SnapshotCoordinationResult> => {
    // Another instance may have published while this caller waited.
    const lockedEvaluation = await evaluate();
    if (lockedEvaluation.kind === "serve") {
      return { status: "served", record: lockedEvaluation.record, response: responseFor(lockedEvaluation.record) };
    }
    if (lockedEvaluation.kind === "unavailable") {
      return unavailable("no_causal_snapshot_before_lock");
    }
    if (clock().getTime() >= currentCutoffMs) return unavailable("snapshot_lock_passed");

    let draft: V8SnapshotDraft | null;
    try {
      draft = await input.generate();
    } catch (error) {
      if (input.failClosed) return unavailable("snapshot_generation_failed");
      // A failed refresh must not displace an already valid version, but an old
      // version for a different schedule is never a safe fallback.
      const reusable = await serveReusable();
      if (reusable) return reusable;
      throw error;
    }
    if (!draft) {
      const reusable = input.failClosed ? null : await serveReusable();
      return reusable ?? unavailable("snapshot_generation_unavailable");
    }

    const generatedAt = clock();
    let payload: V8SnapshotPayload | null = null;
    let invalid: string | null = null;
    try {
      const candidatePayload: V8SnapshotPayload = {
        schemaVersion: 1,
        week: input.week,
        season: input.season,
        leagueSlug: input.leagueSlug,
        generatedAt: generatedAt.toISOString(),
        earliestKickoffAt: input.timing.earliestKickoffAt,
        cutoffAt: input.timing.cutoffAt,
        rows: draft.rows.map(cloneRow),
        causalObservedAt: Object.fromEntries(
          Object.entries(draft.causalObservedAt).map(([id, times]) => [id, [...times]]),
        ),
      };
      payload = candidatePayload;
      const candidate: V8SnapshotRecord = { id: "pending", key: input.key, payload: candidatePayload };
      invalid = !scheduleMatches(candidate, input.fixtures)
        ? "snapshot_schedule_mismatch"
        : validateSnapshotDraft(draft, input.timing, generatedAt);
    } catch {
      invalid = "invalid_snapshot_draft";
    }
    if (invalid || !payload) {
      const reusable = input.failClosed ? null : await serveReusable();
      return reusable ?? unavailable(invalid ?? "invalid_snapshot_draft");
    }

    // Generation and validation can take long enough to cross the absolute
    // boundary. Never append a new version after that boundary, even if the
    // candidate's own timestamps happened to be captured just before it.
    const publicationMs = clock().getTime();
    if (!Number.isFinite(publicationMs) || publicationMs >= currentCutoffMs) {
      const reusable = input.failClosed ? null : await serveReusable();
      return reusable ?? unavailable("snapshot_lock_passed");
    }
    const record = await store.insert({
      key: input.key,
      payload,
      quoteProvenance: withDrift(draft, previous),
    });
    return {
      status: "published",
      record,
      draft,
      response: responseFor(record),
    };
  });
}
