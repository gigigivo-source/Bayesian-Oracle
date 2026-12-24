// Stranded-row repair (Fix B): a row whose picks are ALL decided but none
// produced a hit or miss — typically every pick grace-VOIDed because no
// source ever had the stats — must still receive a row-level grade:
//
//   · refreshPendingPerformanceRows stamps "VOID" on such a ranking row
//     (previously: pending=0 with outcome stuck at 'pending' forever);
//   · feature rows are deliberately NOT stamped by these passes — they
//     settle through the feature pass / watchdog (documented design);
//   · backfillStalePerformanceOutcomes repairs the same 0/0 state after the
//     fact, grades all-PUSH rows as "push", and keeps the existing hits/misses
//     grading untouched.
//
// Scaffold mirrors settle.grace.test.ts (chainable db proxy + providers
// stubbed at module boundaries), except @/lib/httpClient is mocked VIA
// importOriginal so espn.ts keeps its ESPN_REQUEST_TIMEOUT_MS export (the
// gap that fails the older settle test files at baseline).

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  terminals: [] as Array<unknown>,
  updates: [] as Array<Record<string, unknown>>,
  peek: vi.fn(),
  fetch: vi.fn(async (_query?: unknown): Promise<unknown> => null),
  lookupResult: vi.fn(),
  runOracle: vi.fn(),
  evaluateFinished: vi.fn(),
  espnJson: vi.fn(async () => null),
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

vi.mock("@/lib/httpClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/httpClient")>();
  return { ...actual, resilientJson: mocks.espnJson };
});

// The zero-coverage diagnostic in settlement/results writes ONE error_log row
// through @/db whenever a match yields no boxscore stats — stub the
// monitoring boundary so that write can never consume this harness's queued
// terminals (same module-boundary rule as the provider stubs above).
vi.mock("@/lib/monitoring", () => ({
  captureError: vi.fn(async () => {}),
  withMonitoring: (_source: unknown, handler: unknown) => handler,
}));

vi.mock("@/lib/engine/oracle", () => ({
  runOracleWithStandings: mocks.runOracle,
}));

vi.mock("@/lib/engine", () => ({
  evaluateFinishedMatch: mocks.evaluateFinished,
}));

const { refreshPendingPerformanceRows, backfillStalePerformanceOutcomes } = await import("./core");
const { clearSettlementBoxscoreCache } = await import("@/lib/settlement/results");

const HOUR = 3_600_000;

function dayOffset(hours: number): string {
  return new Date(Date.now() - hours * HOUR).toISOString().slice(0, 10);
}

/** Ranking-mode row (feature NULL) whose two picks are still PENDING. */
function makeRankingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 401,
    eventId: "5601",
    matchLabel: "Arsenal vs Chelsea",
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    league: "English Premier League",
    leagueSlug: "eng.1",
    competitionName: "English Premier League",
    matchDate: dayOffset(72),
    homeScore: 2,
    awayScore: 1,
    actualResultStatus: "verified",
    actualResultSource: "test-provider",
    actualResultVerifiedAt: new Date("2026-12-01T00:00:00.000Z"),
    actualResultReason: null,
    hits: 0,
    misses: 0,
    pending: 2,
    accuracy: 1,
    rankingMode: "B",
    feature: null,
    outcome: "pending",
    top10Detail: [
      { name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "PENDING" },
      { name: "Total Throw-ins O/U 30.5", selection: "Over 30.5", outcome: "PENDING" },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.terminals = [];
  mocks.updates = [];
  mocks.peek.mockReturnValue(null);
  mocks.fetch.mockResolvedValue(null);
  mocks.runOracle.mockResolvedValue({ top10: [] });
  mocks.evaluateFinished.mockImplementation(() => undefined);
  clearSettlementBoxscoreCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("refreshPendingPerformanceRows — all-VOID ranking rows get an honest row grade", () => {
  it("stamps outcome VOID when every pick grace-VOIDed and nothing won or lost", async () => {
    const row = makeRankingRow();
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const result = await refreshPendingPerformanceRows(false);

    expect(mocks.updates).toHaveLength(1);
    const update = mocks.updates[0];
    const detail = update.top10Detail as Array<{ outcome: string }>;
    expect(detail.map((pick) => pick.outcome)).toEqual(["VOID", "VOID"]);
    expect(update.pending).toBe(0);
    expect(update.hits).toBe(0);
    expect(update.misses).toBe(0);
    // The Fix B regression guard: without the all-decided fallback this key
    // was never written and the row stranded at outcome='pending' forever.
    expect(update.outcome).toBe("VOID");
    expect(result).toMatchObject({ resolved: 2, voided: 2 });
  });

  it("does not stamp a feature row — it settles through the feature pass / watchdog", async () => {
    const row = makeRankingRow({
      feature: "corners",
      rankingMode: "S",
      pending: 1,
      top10Detail: [{ name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "PENDING" }],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    await refreshPendingPerformanceRows(false);

    expect(mocks.updates).toHaveLength(1);
    const update = mocks.updates[0];
    expect((update.top10Detail as Array<{ outcome: string }>)[0].outcome).toBe("VOID");
    expect(update.pending).toBe(0);
    expect(update).not.toHaveProperty("outcome");
  });
});

describe("backfillStalePerformanceOutcomes — stranded stamp repair", () => {
  it("stamps VOID on a ranking row stranded at pending=0, hits=0, misses=0 with all picks decided", async () => {
    const row = makeRankingRow({
      pending: 0,
      top10Detail: [
        { name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "VOID" },
        { name: "Total Throw-ins O/U 30.5", selection: "Over 30.5", outcome: "VOID" },
      ],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const tallies = await backfillStalePerformanceOutcomes(false);

    expect(mocks.updates).toHaveLength(1);
    expect(mocks.updates[0].outcome).toBe("VOID");
    expect(tallies).toMatchObject({ stamped: 1, VOID: 1, failed: 0 });
  });

  it("leaves feature rows at 0/0 for the feature pass / watchdog (documented design)", async () => {
    const row = makeRankingRow({
      feature: "corners",
      pending: 0,
      top10Detail: [{ name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "VOID" }],
    });
    mocks.terminals = [[row]];
    mocks.updates = [];

    const tallies = await backfillStalePerformanceOutcomes(false);

    expect(mocks.updates).toHaveLength(0);
    expect(tallies.stamped).toBe(0);
  });

  it("keeps the existing hits/misses grading path intact", async () => {
    const row = makeRankingRow({
      hits: 1,
      misses: 0,
      pending: 0,
      top10Detail: [{ name: "Match Result (1X2)", selection: "Home Win", outcome: "HIT" }],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const tallies = await backfillStalePerformanceOutcomes(false);

    expect(mocks.updates[0].outcome).toBe("win");
    expect(tallies).toMatchObject({ stamped: 1, win: 1, VOID: 0 });
  });

  it("grades an all-PUSH row as push (refund), not VOID", async () => {
    const row = makeRankingRow({
      pending: 0,
      top10Detail: [
        { name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "PUSH" },
        { name: "Total Throw-ins O/U 30.5", selection: "Over 30.5", outcome: "PUSH" },
      ],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const tallies = await backfillStalePerformanceOutcomes(false);

    expect(mocks.updates[0].outcome).toBe("push");
    expect(tallies).toMatchObject({ stamped: 1, push: 1, VOID: 0 });
  });
});
