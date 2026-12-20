import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult } from "@/lib/engine/types";

/**
 * Append-only quality versioning for the Official Pre-Match Lock
 * (Option B): a new immutable snapshot row is appended only when the new
 * dataCompletenessScore is STRICTLY higher than the current best, under a
 * pg_advisory_xact_lock keyed on (event, mode). The snapshot table's
 * UPDATE/DELETE trigger stays untouched — overwrites never happen.
 */
const store = vi.hoisted(() => ({
  snapshots: [] as Array<Record<string, unknown>>,
  projections: [] as Array<Record<string, unknown>>,
  /** Chronological trace of transaction operations. */
  order: [] as string[],
  nextSnapshotId: 1,
  nextProjectionId: 100,
  transactions: 0,
}));

vi.mock("@/db", async () => {
  const schema = await vi.importActual<typeof import("@/db/schema")>("@/db/schema");
  const isSnapshots = (table: unknown) => table === schema.rankingForecastSnapshots;
  const isPerformanceLog = (table: unknown) => table === schema.performanceLog;

  const makeTx = () => ({
    execute: async () => {
      store.order.push("advisory-lock");
      return [];
    },
    select: () => {
      const query: Record<string, unknown> = {};
      const chain = () => query;
      let table: unknown;
      query.from = (value: unknown) => { table = value; return query; };
      query.where = chain;
      query.orderBy = chain;
      query.limit = () => Promise.resolve(rowsFor(table));
      query.then = (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(onFulfilled, onRejected);
      return query;
    },
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        const persist = () => {
          if (isSnapshots(table)) {
            store.order.push("insert-snapshot");
            const row = { id: store.nextSnapshotId++, ...values };
            store.snapshots.push(row);
            return [row];
          }
          if (isPerformanceLog(table)) {
            store.order.push("insert-projection");
            const row = { id: store.nextProjectionId++, ...values };
            store.projections.push(row);
            return [row];
          }
          return [];
        };
        return {
          returning: () => Promise.resolve(persist()),
          onConflictDoNothing: () => ({ returning: () => Promise.resolve(persist()) }),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          if (isPerformanceLog(table)) {
            store.order.push(`update-projection:${Object.keys(values).sort().join(",")}`);
            // Unit scope: only one projection exists per fixture in these tests.
            Object.assign(store.projections[0] ?? {}, values);
          }
          return Promise.resolve();
        },
      }),
    }),
  });

  /** The best-snapshot query arrives pre-ordered in SQL; emulate that here. */
  function rowsFor(table: unknown): unknown[] {
    if (isSnapshots(table)) {
      store.order.push("read-best-snapshot");
      return [...store.snapshots]
        .sort((a, b) =>
          Number(b.dataCompletenessScore) - Number(a.dataCompletenessScore) ||
          Number(a.id) - Number(b.id))
        .slice(0, 1);
    }
    if (isPerformanceLog(table)) {
      store.order.push("read-projection");
      return store.projections.slice(0, 1);
    }
    return [];
  }

  return {
    db: {
      transaction: async (callback: (tx: ReturnType<typeof makeTx>) => Promise<unknown>) => {
        store.transactions += 1;
        return callback(makeTx());
      },
    },
  };
});

import { captureRankingForecast } from "./forecastCapture";
import type { ForecastSnapshotInput } from "./forecastSnapshot";

function captureInput(
  overrides: { kickoffAt?: string; dataCompletenessScore?: number } = {},
): ForecastSnapshotInput {
  const kickoffAt = overrides.kickoffAt ?? new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const prediction = {
    match: {
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      date: kickoffAt.slice(0, 10),
      dataCompletenessScore: overrides.dataCompletenessScore ?? 84,
    },
    input: {},
    lambdas: {},
    agents: [],
    markets: [],
    top1: [],
    top3: [],
    top5: [],
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: { Goals: 1 },
    calibrationNotes: [],
    generatedAt: new Date().toISOString(),
    top10: [{
      name: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      hitRate: 0.82,
      family: "Goals",
      fairOdds: 1.22,
    }],
    totalMarkets: 15,
    qualifiedMarkets: 10,
    deepStats: {
      sources: [],
      provenance: {
        hasUsableEvidence: true,
        dataQuality: "Real",
        status: "qualified",
        reason: null,
        advancedEvidence: { qualified: true, missing: [] },
        fields: { home: {}, away: {} },
      },
    },
  } as unknown as EngineResult & { lowConfidence?: boolean };

  return {
    fixture: {
      state: "pre",
      eventId: "event-lock",
      kickoffAt,
      matchLabel: "Arsenal vs Chelsea",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      league: "Premier League",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      matchDate: kickoffAt.slice(0, 10),
    },
    rankingMode: "B",
    prediction,
  };
}

function existingSnapshot(id: number, dataCompletenessScore: number) {
  return {
    id,
    eventId: "event-lock",
    rankingMode: "B",
    dataCompletenessScore,
    capturedAt: new Date(Date.now() - 60 * 60_000),
    kickoffAt: new Date(Date.now() + 60 * 60_000),
    forecastPayload: {
      fixture: { matchLabel: "Arsenal vs Chelsea" },
      top10Detail: [{ name: "Old pick", selection: "Over 2.5", outcome: "PENDING" }],
      lowConfidence: false,
    },
  };
}

function existingProjection(forecastSnapshotId: number | null) {
  return {
    id: 55,
    forecastSnapshotId,
    top10Detail: [{ name: "Old pick", selection: "Over 2.5", outcome: "PENDING" }],
    totalPicks: 1,
    pending: 1,
    lowConfidence: false,
  };
}

beforeEach(() => {
  store.snapshots = [];
  store.projections = [];
  store.order = [];
  store.nextSnapshotId = 1;
  store.nextProjectionId = 100;
  store.transactions = 0;
});

describe("append-only official pre-match lock", () => {
  it("takes the advisory lock first, then writes snapshot + projection on first capture", async () => {
    const result = await captureRankingForecast(captureInput());

    expect(result).toMatchObject({ captured: true, alreadyExists: false, snapshotId: 1 });
    expect(result.performanceLogId).toBe(100);
    expect(store.snapshots).toHaveLength(1);
    expect(store.snapshots[0].dataCompletenessScore).toBe(84);
    expect(store.projections[0]).toMatchObject({ forecastSnapshotId: 1, isPreMatch: true });
    expect(store.order[0]).toBe("advisory-lock");
    expect(store.order.indexOf("insert-snapshot")).toBeLessThan(store.order.indexOf("insert-projection"));
  });

  it("appends a strictly better version and repoints the projection to it", async () => {
    store.snapshots.push(existingSnapshot(5, 70));
    store.projections.push(existingProjection(5));
    store.nextSnapshotId = 6;

    const result = await captureRankingForecast(captureInput({ dataCompletenessScore: 84 }));

    expect(result).toMatchObject({ captured: true, alreadyExists: false, snapshotId: 6 });
    expect(result.performanceLogId).toBe(55);
    // Append, never overwrite: both immutable versions coexist.
    expect(store.snapshots).toHaveLength(2);
    expect(store.snapshots.map((row) => row.dataCompletenessScore)).toEqual([70, 84]);
    // The mutable projection now serves the better version's picks.
    expect(store.projections[0].forecastSnapshotId).toBe(6);
    expect(store.projections[0].top10Detail).toEqual([
      expect.objectContaining({
        name: "Total Goals O/U 2.5",
        selection: "Over 2.5",
        outcome: "PENDING",
      }),
    ]);
    expect(store.order[0]).toBe("advisory-lock");
  });

  it("rejects a lower-quality recapture without touching the lock or projection", async () => {
    store.snapshots.push(existingSnapshot(7, 90));
    store.projections.push(existingProjection(7));

    const result = await captureRankingForecast(captureInput({ dataCompletenessScore: 72 }));

    expect(result).toMatchObject({ captured: false, alreadyExists: true, snapshotId: 7 });
    expect(result.performanceLogId).toBe(55);
    expect(store.snapshots).toHaveLength(1);
    expect(store.order).not.toContain("insert-snapshot");
    expect(store.order.some((entry) => entry.startsWith("update-projection"))).toBe(false);
    expect(store.projections[0].forecastSnapshotId).toBe(7);
  });

  it("rejects an equal-quality recapture (strictly higher only)", async () => {
    store.snapshots.push(existingSnapshot(3, 84));
    store.projections.push(existingProjection(3));

    const result = await captureRankingForecast(captureInput({ dataCompletenessScore: 84 }));

    expect(result).toMatchObject({ captured: false, alreadyExists: true, snapshotId: 3 });
    expect(store.snapshots).toHaveLength(1);
    expect(store.order).not.toContain("insert-snapshot");
  });

  it("never retroactively attaches snapshot provenance to a legacy projection", async () => {
    store.projections.push(existingProjection(null));

    const result = await captureRankingForecast(captureInput());

    expect(result).toMatchObject({ captured: false, alreadyExists: true, snapshotId: null });
    expect(result.performanceLogId).toBe(55);
    expect(store.snapshots).toHaveLength(0);
    expect(store.order).not.toContain("insert-snapshot");
  });

  it("captures anytime before kickoff, even far ahead — quality alone ranks locks", async () => {
    const farFuture = captureInput({
      kickoffAt: new Date(Date.now() + 25 * 60 * 60_000).toISOString(),
    });

    const result = await captureRankingForecast(farFuture);

    expect(result).toMatchObject({ captured: true, alreadyExists: false, snapshotId: 1 });
    expect(store.snapshots).toHaveLength(1);
    expect(store.transactions).toBe(1);
    expect(store.order[0]).toBe("advisory-lock");
  });
});
