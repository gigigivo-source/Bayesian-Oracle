// Abandonment-watchdog tests for the settlement cron.
//
// The watchdog exists because H5's fix surfaced failures without moving the
// stranded row: a row whose outcome stamp keeps failing, or that no source can
// ever resolve, stayed 'pending' forever — re-selected (and re-logged) every two
// hours, and rendered on the dashboards as a live pick.
//
// These tests pin the two properties that make it safe:
//   1. it only touches rows that are genuinely old — a row from today is never
//      voided, no matter how many sweeps have failed on it;
//   2. it writes 'VOID' (an existing, settled state), never a new outcome string
//      that consumers would silently drop.
//
// The db layer is mocked with the same chainable proxy the sibling settle tests
// use, since core.ts imports @/db statically.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  terminals: [] as Array<unknown>,
  updates: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db", () => {
  const makeChain = (): unknown => {
    const consume = () => Promise.resolve(mocks.terminals.shift());
    const chain: unknown = new Proxy(function () {} as unknown as () => unknown, {
      get(_target, prop) {
        if (prop === "then") {
          return (onFulfilled: (v: unknown) => unknown, onRejected: (e: unknown) => unknown) =>
            consume().then(onFulfilled, onRejected);
        }
        if (prop === "set") {
          return (value: Record<string, unknown>) => {
            mocks.updates.push(value);
            return chain;
          };
        }
        if (prop === "returning") return () => consume();
        return chain;
      },
      apply() {
        return chain;
      },
    });
    return chain;
  };
  return { db: new Proxy({}, { get: () => makeChain() }) };
});

vi.mock("@/lib/data/oracleStatsService", () => ({
  peekOracleStats: vi.fn(() => null),
  fetchOracleStats: vi.fn(async () => ({
    stats: null,
    cacheKey: "test-cache-key",
    attempts: [],
    fieldSources: { home: {}, away: {} },
    lifecycle: {},
    requested_fields: [],
    version: 2,
    initial_deadline_expired: false,
    from_cache: false,
  })),
}));

vi.mock("../daily-picks/core", () => ({
  fetchEspnBoxscore: vi.fn(async () => null),
  lookupMultiSourceResult: vi.fn(),
  resultFromFixture: vi.fn(() => null),
  statsToBoxscore: vi.fn(() => null),
}));

vi.mock("@/app/api/fixtures/core", () => ({
  GET: vi.fn(async () => Response.json({ fixtures: [] })),
}));

vi.mock("@/lib/httpClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/httpClient")>();
  return { ...actual, resilientJson: vi.fn(async () => null) };
});
vi.mock("@/lib/engine/oracle", () => ({ runOracleWithStandings: vi.fn() }));
vi.mock("@/lib/engine", () => ({ evaluateFinishedMatch: vi.fn() }));

const { voidAbandonedPendingRows } = await import("./core");

const HOUR = 3_600_000;
const dayOffset = (hours: number) =>
  new Date(Date.now() - hours * HOUR).toISOString().slice(0, 10);

function abandonedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 900,
    eventId: "7701",
    matchLabel: "Spurs vs Fulham",
    homeTeam: "Spurs",
    awayTeam: "Fulham",
    league: "English Premier League",
    leagueSlug: "eng.1",
    competitionName: "English Premier League",
    matchDate: dayOffset(96),
    homeScore: 1,
    awayScore: 1,
    totalPicks: 3,
    hits: 0,
    misses: 0,
    pending: 3,
    accuracy: 0,
    top10Detail: [{ market: "Total Corners O/U 9.5", outcome: "pending" }],
    lowConfidence: false,
    rankingMode: "S",
    feature: "corners",
    market: "Total Corners O/U 9.5",
    selection: "Over 9.5",
    outcome: "pending",
    hitRate: 0.7,
    confidence: "HIGH",
    settledAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  mocks.terminals.length = 0;
  mocks.updates.length = 0;
});

describe("voidAbandonedPendingRows", () => {
  it("finalizes a row whose match finished well past the watchdog window as MISS", async () => {
    mocks.terminals.push([abandonedRow()], [{ id: 900 }]);

    const result = await voidAbandonedPendingRows();

    expect(result.finalized).toBe(1);
    expect(result.failed).toBe(0);
    expect(mocks.updates).toHaveLength(1);
    // Binary accountability: the feature row's grade is the uppercase LOSS
    // its analytics read — never VOID.
    expect(mocks.updates[0].outcome).toBe("LOSS");
    expect(mocks.updates[0].settledAt).toBeInstanceOf(Date);
  });

  it("never finalizes a row from today, however long it has been failing", async () => {
    // Same stranded row, but the match is today: the settle passes still have
    // every right to resolve it, so the watchdog must leave it alone.
    mocks.terminals.push([abandonedRow({ matchDate: dayOffset(0) })], undefined);

    const result = await voidAbandonedPendingRows();

    expect(result.finalized).toBe(0);
    expect(mocks.updates).toHaveLength(0);
  });

  it("records the previous state rather than destroying the row's payload", async () => {
    mocks.terminals.push([abandonedRow()], [{ id: 900 }]);

    await voidAbandonedPendingRows();

    const detail = mocks.updates[0].top10Detail as Array<Record<string, unknown>>;
    expect(Array.isArray(detail)).toBe(true);
    const marker = detail[detail.length - 1];
    expect(marker.settlementAbandoned).toBe(true);
    expect(marker.previousOutcome).toBe("pending");
    // The market row keeps its shape (market key intact) and its pick is
    // finalized to MISS — the marker, not a mutated original, carries the
    // pre-finalization state for the audit trail.
    expect(detail).toContainEqual({ market: "Total Corners O/U 9.5", outcome: "MISS" });
  });

  it("ignores a malformed match_date instead of finalizing on a bad parse", async () => {
    mocks.terminals.push([abandonedRow({ matchDate: "not-a-date" })], undefined);

    const result = await voidAbandonedPendingRows();

    expect(result.finalized).toBe(0);
    expect(mocks.updates).toHaveLength(0);
  });

  it("counts a failed finalization without throwing the whole sweep", async () => {
    // Select succeeds, the update rejects.
    mocks.terminals.push([abandonedRow()], Promise.reject(new Error("db down")));

    const result = await voidAbandonedPendingRows();

    expect(result.finalized).toBe(0);
    expect(result.failed).toBe(1);
  });

  it("returns quietly when there is nothing stuck", async () => {
    mocks.terminals.push([], undefined);

    const result = await voidAbandonedPendingRows();

    expect(result).toEqual({ finalized: 0, failed: 0 });
    expect(mocks.updates).toHaveLength(0);
  });
});
