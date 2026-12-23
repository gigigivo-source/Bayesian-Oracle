// ĞIGI GIVØ — Historical backfill: reopen mode for VOID (no-data) rows.
//
// The cron sweep only ever selects pending > 0 rows, so grace-voided rows
// (pending = 0, every pick VOID because no provider had the stats) were never
// looked at again even when the data arrived later. `reopenVoid` re-walks them
// through the same provider chain:
//   · late stats flip VOID → HIT/MISS/PUSH and re-stamp the row grade,
//   · HIT/MISS/PUSH siblings are never downgraded (monotonic reopen),
//   · still-no-data rows keep VOID and gain settledBy = void:no-data,
//   · the UPDATE drops the pending>0 guard (the JSON snapshot CAS remains),
//   · default (cron / settle-on-arrival) behavior stays byte-identical.
//
// Scaffold mirrors strandedRows.test.ts (chainable db proxy + providers
// stubbed at module boundaries), plus a partial drizzle-orm mock so the
// pending-only vs reopen WHERE wiring is directly assertable.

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
          return (onFulfilled: (v: unknown) => unknown, onRejected?: (r: unknown) => unknown) =>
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

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    eq: vi.fn(actual.eq),
    gt: vi.fn(actual.gt),
    and: vi.fn(actual.and),
    or: vi.fn(actual.or),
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

const { refreshPendingPerformanceRows } = await import("./core");
const { clearSettlementBoxscoreCache } = await import("@/lib/settlement/results");
const drizzle = await import("drizzle-orm");
const { performanceLog } = await import("@/db/schema");

const orSpy = drizzle.or as unknown as ReturnType<typeof vi.fn>;
const gtSpy = drizzle.gt as unknown as ReturnType<typeof vi.fn>;

const HOUR = 3_600_000;

function dayOffset(hours: number): string {
  return new Date(Date.now() - hours * HOUR).toISOString().slice(0, 10);
}

/** A row whose grace-VOIDed picks were never re-examined (the stuck backlog). */
function makeVoidRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 901,
    eventId: "77001",
    matchLabel: "Inter vs Napoli",
    homeTeam: "Inter",
    awayTeam: "Napoli",
    league: "Serie A",
    leagueSlug: "ita.1",
    competitionName: "Serie A",
    matchDate: dayOffset(96),
    homeScore: 2,
    awayScore: 0,
    actualResultStatus: "verified",
    actualResultSource: "test-provider",
    actualResultVerifiedAt: new Date("2026-12-01T00:00:00.000Z"),
    actualResultReason: null,
    hits: 0,
    misses: 0,
    pending: 0,
    accuracy: 1,
    rankingMode: "B",
    feature: null,
    outcome: "void",
    top10Detail: [
      { name: "Match Result (1X2)", selection: "Home Win", outcome: "VOID" },
      { name: "Both Teams To Score", selection: "Yes", outcome: "HIT" },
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

describe("refreshPendingPerformanceRows — reopenVoid WHERE wiring", () => {
  it("keeps the default (cron / settle-on-arrival) predicate pending-only — no OR, no VOID EXISTS", async () => {
    mocks.terminals = [[]];

    await refreshPendingPerformanceRows(false);

    expect(orSpy).not.toHaveBeenCalled();
  });

  it("adds the VOID-detail predicate via OR when reopenVoid is set", async () => {
    mocks.terminals = [[]];

    await refreshPendingPerformanceRows(false, { reopenVoid: true });

    expect(orSpy).toHaveBeenCalledTimes(1);
    // The reopened arm must be pending = 0 + a VOID pick inside top10_detail.
    const [first, second] = orSpy.mock.calls[0] as unknown[];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // drizzle SQL objects don't stringify — walk their chunk tree (StringChunk
    // wrappers hold the raw template text) for the `pick->>'outcome' = 'VOID'`
    // fragment the reopen arm must carry.
    const chunkText = (value: unknown, seen = new Set<unknown>()): string => {
      if (typeof value === "string") return value;
      if (Array.isArray(value)) return value.map((v) => chunkText(v, seen)).join("");
      if (value && typeof value === "object") {
        if (seen.has(value)) return "";
        seen.add(value);
        const obj = value as Record<string, unknown>;
        if ("queryChunks" in obj) return chunkText(obj.queryChunks, seen);
        if (Array.isArray(obj.value)) {
          return (obj.value as unknown[]).map((v) => chunkText(v, seen)).join("");
        }
        return ""; // column refs / decoders carry no literal SQL text we need
      }
      return "";
    };
    expect(chunkText(second)).toContain("VOID");
  });

  it("drops the pending>0 guard from the UPDATE only in reopen mode", async () => {
    // Normal mode: gt(pending,0) once for the SELECT and once for the UPDATE.
    mocks.terminals = [[makeVoidRow({ pending: 2, outcome: "pending" })], [{ id: 901 }]];
    await refreshPendingPerformanceRows(false);
    const normalGtCalls = gtSpy.mock.calls.length;

    vi.clearAllMocks();
    mocks.terminals = [[makeVoidRow()], [{ id: 901 }]];
    await refreshPendingPerformanceRows(false, { reopenVoid: true });
    const reopenGtCalls = gtSpy.mock.calls.length;

    expect(normalGtCalls).toBe(2);
    expect(reopenGtCalls).toBe(1); // SELECT only — the UPDATE guard is gone.
  });
});

describe("refreshPendingPerformanceRows — reopenVoid settlement semantics", () => {
  it("flips a grace-VOID pick to HIT when fresh results resolve it and re-stamps the row grade", async () => {
    const row = makeVoidRow();
    // Fresh provider result: the 1X2 now resolves HIT; the stored HIT sibling
    // would resolve MISS if it were re-evaluated — reopen must keep it HIT.
    mocks.runOracle.mockResolvedValue({
      top10: [
        { name: "Match Result (1X2)", selection: "Home Win", outcome: "HIT" },
        { name: "Both Teams To Score", selection: "Yes", outcome: "MISS" },
      ],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const result = await refreshPendingPerformanceRows(false, { reopenVoid: true });

    expect(mocks.updates).toHaveLength(1);
    const update = mocks.updates[0];
    const detail = update.top10Detail as Array<{ outcome: string; settledBy?: string }>;
    expect(detail[0].outcome).toBe("HIT");
    expect(detail[0].settledBy).toBe("test-provider"); // score-derived leg (row-verified result)
    expect(detail[1].outcome).toBe("HIT"); // monotonic — never downgraded
    expect(update.hits).toBe(2); // flipped pick + preserved HIT sibling
    expect(update.misses).toBe(0);
    expect(update.pending).toBe(0);
    expect(update.outcome).toBe("win"); // row grade re-stamped from void → win
    expect(update.settledByBreakdown).toEqual({ "test-provider": 2 });
    expect(result).toMatchObject({ win: 1, resolved: 0 });
  });

  it("resolves a legacy no-data VOID pick to MISS with no-data provenance", async () => {
    // Score-derived 1X2 aside (the score alone decides it), a stat market no
    // source ever covered must land as a binary MISS past grace — never VOID.
    const row = makeVoidRow({
      top10Detail: [
        { name: "Total Throw-ins O/U 30.5", selection: "Over 30.5", outcome: "VOID" },
        { name: "Both Teams To Score", selection: "Yes", outcome: "HIT" },
      ],
    });
    mocks.terminals = [[row], [{ id: row.id }]];
    mocks.updates = [];

    const result = await refreshPendingPerformanceRows(false, { reopenVoid: true });

    expect(mocks.updates).toHaveLength(1);
    const update = mocks.updates[0];
    const detail = update.top10Detail as Array<{ outcome: string; settledBy?: string }>;
    expect(detail[0].outcome).toBe("MISS");
    expect(detail[0].settledBy).toBe("no-data");
    expect(detail[1].outcome).toBe("HIT"); // monotonic — never downgraded
    expect(detail[1].settledBy).toBe("test-provider");
    expect(update.hits).toBe(1);
    expect(update.misses).toBe(1);
    expect(update.pending).toBe(0);
    // 1 HIT / 1 MISS on a ranking row → tie grade, not VOID.
    expect(update.outcome).toBe("push");
    expect(update.settledByBreakdown).toEqual({
      "no-data": 1,
      "test-provider": 1,
    });
    expect(result).toMatchObject({ win: 0, loss: 1, resolved: 0 });
  });

  it("leaves rows without a verified result untouched (honest skip, no forced void)", async () => {
    const row = makeVoidRow({ actualResultStatus: "unverified", homeScore: null, awayScore: null });
    mocks.terminals = [[row]];
    mocks.updates = [];

    await refreshPendingPerformanceRows(false, { reopenVoid: true });

    expect(mocks.updates).toHaveLength(0);
  });
});
