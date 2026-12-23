// Stranded-row repair under the BINARY MANDATE: a row whose picks are ALL
// decided but none produced a hit or miss — typically every pick was a
// legacy VOID/PUSH because no source ever had the stats — must still
// receive a row-level grade, and unverifiable picks are MISSes:
//
//   · refreshPendingPerformanceRows converts legacy VOID/PUSH picks to MISS
//     (re-evaluated against fresh data each run; no-data past grace → MISS,
//     pre-grace → transient PENDING) and stamps the binary row grade;
//   · feature rows are stamped by the same pass with the uppercase WIN/LOSS
//     vocabulary their analytics read;
//   · backfillStalePerformanceOutcomes recounts the binary split from the
//     detail and repairs the stranded grade after the fact — an all-PUSH
//     (refund) row is a loss under the mandate, and the hits/misses grading
//     path stays untouched.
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
  it("stamps MISS (row loss) when every pick is unverifiable past grace", async () => {
    const row = makeRankingRow();
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const result = await refreshPendingPerformanceRows(false);

    expect(mocks.updates).toHaveLength(1);
    const update = mocks.updates[0];
    const detail = update.top10Detail as Array<{ outcome: string }>;
    // Binary mandate: the two no-data picks are MISSes, never VOID.
    expect(detail.map((pick) => pick.outcome)).toEqual(["MISS", "MISS"]);
    expect(update.pending).toBe(0);
    expect(update.hits).toBe(0);
    expect(update.misses).toBe(2);
    // The Fix B regression guard: without the all-decided fallback this key
    // was never written and the row stranded at outcome='pending' forever.
    // Binary: an all-missed row is a loss, not a VOID.
    expect(update.outcome).toBe("loss");
    expect(result).toMatchObject({ resolved: 2, voided: 0 });
  });

  it("stamps a feature row with the uppercase binary grade its analytics read", async () => {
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
    // Unverifiable past grace → MISS, and the feature row's grade is the
    // uppercase LOSS the corners analytics read.
    expect((update.top10Detail as Array<{ outcome: string }>)[0].outcome).toBe("MISS");
    expect(update.pending).toBe(0);
    expect(update.misses).toBe(1);
    expect(update.outcome).toBe("LOSS");
  });
});

describe("backfillStalePerformanceOutcomes — stranded stamp repair", () => {
  it("stamps a binary loss on a ranking row stranded at pending=0 with legacy VOID picks", async () => {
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
    // Recounted from detail: the two VOID picks are MISSes → 0/2 → loss.
    expect(mocks.updates[0].outcome).toBe("loss");
    expect(mocks.updates[0].misses).toBe(2);
    expect(tallies).toMatchObject({ stamped: 1, loss: 1, VOID: 0, failed: 0 });
  });

  it("stamps a feature row from its binary split, but never from an all-pending detail", async () => {
    // Decided legacy picks (VOID → binary MISS) → the recount grades the row.
    const decided = makeRankingRow({
      feature: "corners",
      pending: 0,
      top10Detail: [{ name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "VOID" }],
    });
    mocks.terminals = [[decided], [{ id: decided.id }]];
    mocks.updates = [];

    let tallies = await backfillStalePerformanceOutcomes(false);
    expect(mocks.updates).toHaveLength(1);
    expect(mocks.updates[0].outcome).toBe("LOSS");
    expect(tallies).toMatchObject({ stamped: 1, loss: 1 });

    // Nothing decided (all PENDING detail at 0/0) → still deferred: there is
    // no binary split to grade from yet.
    mocks.updates = [];
    const undecided = makeRankingRow({
      feature: "corners",
      pending: 0,
      top10Detail: [{ name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "PENDING" }],
    });
    mocks.terminals = [[undecided]];

    tallies = await backfillStalePerformanceOutcomes(false);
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

  it("grades an all-PUSH (refund) row as a loss — refunds are gone under the mandate", async () => {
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

    expect(mocks.updates[0].outcome).toBe("loss");
    expect(mocks.updates[0].misses).toBe(2);
    expect(tallies).toMatchObject({ stamped: 1, loss: 1, push: 0, VOID: 0 });
  });
});
