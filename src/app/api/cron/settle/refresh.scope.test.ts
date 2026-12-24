// Scope tests for the settle-on-arrival core: refreshPendingPerformanceRows,
// backfillStalePerformanceOutcomes and voidAbandonedPendingRows must narrow
// their WHERE clause to a single eventId when a scope is passed, stay
// byte-identical when it is not, and the refresh's empty-scope fast path must
// skip the results-provider walk entirely (this path fires on every match
// view / dashboard load).
//
// Scaffold mirrors settle.grace.test.ts (chainable db proxy + providers
// stubbed at module boundaries), plus:
//   · a partial drizzle-orm mock spying eq/gt/and so the WHERE wiring is
//     directly assertable;
//   · a partial settlement/results mock so the early-return can be proven
//     (fetchSettlementResults must NOT run for an empty scope).

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  terminals: [] as Array<unknown>,
  peek: vi.fn(),
  fetch: vi.fn(async (_query?: unknown): Promise<unknown> => null),
  lookupResult: vi.fn(),
  runOracle: vi.fn(),
  evaluateFinished: vi.fn(),
  espnJson: vi.fn(async () => null),
  fetchSettlementResults: vi.fn(),
}));

vi.mock("@/db", () => {
  const makeChain = (): unknown => {
    const consume = () => Promise.resolve(mocks.terminals.shift());
    const chain: unknown = new Proxy(function () {} as unknown as () => unknown, {
      get(_target, prop) {
        if (prop === "then") {
          return (onFulfilled: (v: unknown) => unknown, onRejected: (r: unknown) => unknown) =>
            consume().then(onFulfilled, onRejected);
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

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    eq: vi.fn(actual.eq),
    gt: vi.fn(actual.gt),
    and: vi.fn(actual.and),
  };
});

vi.mock("@/lib/data/oracleStatsService", () => ({
  peekOracleStats: vi.fn((query: unknown) => {
    const stats = mocks.peek(query);
    return stats == null ? null : {
      stats,
      cacheKey: "test-cache-key",
      attempts: [],
      fieldSources: { home: {}, away: {} },
      lifecycle: {},
      requested_fields: [],
      version: 2,
      initial_deadline_expired: false,
      from_cache: true,
    };
  }),
  fetchOracleStats: vi.fn(async (query: unknown) => ({
    stats: await mocks.fetch(query),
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
  lookupMultiSourceResult: mocks.lookupResult,
  resultFromFixture: vi.fn(() => null),
  statsToBoxscore: vi.fn(() => null),
}));

vi.mock("@/app/api/fixtures/core", () => ({
  GET: vi.fn(async () => Response.json({ fixtures: [] })),
}));

vi.mock("@/lib/engine/oracle", () => ({
  runOracleWithStandings: mocks.runOracle,
}));

vi.mock("@/lib/engine", () => ({
  evaluateFinishedMatch: mocks.evaluateFinished,
}));

// This file keeps the REAL settlement/results (partial mock below), whose
// zero-coverage diagnostic writes one error_log row through @/db — stub the
// monitoring boundary so that write can never consume this harness's queued
// terminals.
vi.mock("@/lib/monitoring", () => ({
  captureError: vi.fn(async () => {}),
  withMonitoring: (_source: unknown, handler: unknown) => handler,
}));

vi.mock("@/lib/settlement/results", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/results")>();
  return {
    ...actual,
    fetchSettlementResults: mocks.fetchSettlementResults,
  };
});

const { refreshPendingPerformanceRows, voidAbandonedPendingRows, backfillStalePerformanceOutcomes } =
  await import("./core");
const drizzle = await import("drizzle-orm");
const { performanceLog } = await import("@/db/schema");

const eqSpy = drizzle.eq as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.terminals = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("refreshPendingPerformanceRows — settle-on-arrival scope", () => {
  it("narrows the pending-row sweep to one eventId when scoped", async () => {
    mocks.terminals = [[]];

    const result = await refreshPendingPerformanceRows(false, { eventId: "E-7" });

    expect(result.resolved).toBe(0);
    expect(eqSpy).toHaveBeenCalledWith(performanceLog.eventId, "E-7");
  });

  it("keeps the unscoped WHERE clause free of any eventId predicate", async () => {
    mocks.terminals = [[]];

    await refreshPendingPerformanceRows(false);

    expect(
      eqSpy.mock.calls.some(([column]) => column === performanceLog.eventId),
    ).toBe(false);
  });

  it("skips the results-provider walk entirely when the scope has no pending rows", async () => {
    mocks.terminals = [[]];

    await refreshPendingPerformanceRows(false, { eventId: "E-7" });

    expect(mocks.fetchSettlementResults).not.toHaveBeenCalled();
    expect(mocks.terminals).toHaveLength(0);
  });
});

describe("voidAbandonedPendingRows — settle-on-arrival scope", () => {
  it("narrows the 48h watchdog to one eventId when scoped", async () => {
    mocks.terminals = [[]];

    const result = await voidAbandonedPendingRows(Date.now(), { eventId: "E-7" });

    expect(result).toEqual({ voided: 0, failed: 0 });
    expect(eqSpy).toHaveBeenCalledWith(performanceLog.eventId, "E-7");
  });

  it("keeps the unscoped watchdog WHERE clause free of any eventId predicate", async () => {
    mocks.terminals = [[]];

    await voidAbandonedPendingRows(Date.now());

    expect(
      eqSpy.mock.calls.some(([column]) => column === performanceLog.eventId),
    ).toBe(false);
  });
});

describe("backfillStalePerformanceOutcomes — settle-on-arrival scope", () => {
  it("narrows the stale-stamp repair to one eventId when scoped", async () => {
    mocks.terminals = [[]];

    const result = await backfillStalePerformanceOutcomes(false, { eventId: "E-7" });

    expect(result.stamped).toBe(0);
    expect(eqSpy).toHaveBeenCalledWith(performanceLog.eventId, "E-7");
  });

  it("keeps the unscoped WHERE clause free of any eventId predicate", async () => {
    mocks.terminals = [[]];

    await backfillStalePerformanceOutcomes(false);

    expect(
      eqSpy.mock.calls.some(([column]) => column === performanceLog.eventId),
    ).toBe(false);
  });
});
