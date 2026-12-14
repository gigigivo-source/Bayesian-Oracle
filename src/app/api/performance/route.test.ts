import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  performanceRows: [] as Array<Record<string, unknown>>,
  slips: [] as Array<Record<string, unknown>>,
  accumulatorAudits: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db/schema", () => {
  const column = (table: string, name: string) => ({ table, name });
  return {
    performanceLog: {
      name: "performanceLog",
      isPreMatch: column("performanceLog", "isPreMatch"),
      feature: column("performanceLog", "feature"),
      rankingMode: column("performanceLog", "rankingMode"),
      forecastSnapshotId: column("performanceLog", "forecastSnapshotId"),
      createdAt: column("performanceLog", "createdAt"),
    },
    rankingForecastSnapshots: {
      name: "rankingForecastSnapshots",
      id: column("rankingForecastSnapshots", "id"),
    },
    savedSlips: { name: "savedSlips", createdAt: column("savedSlips", "createdAt") },
    accumulatorPerformance: {
      name: "accumulatorPerformance",
      slipId: column("accumulatorPerformance", "slipId"),
    },
    dailyPicks: { name: "dailyPicks", createdAt: column("dailyPicks", "createdAt") },
  };
});

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  desc: (column: unknown) => ({ op: "desc", column }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  inArray: (column: unknown, value: unknown[]) => ({ op: "inArray", column, value }),
  isNull: (column: unknown) => ({ op: "isNull", column }),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => {
      let table = "";
      let joinedSnapshot = false;
      const resultForTable = () => {
        if (table === "performanceLog") {
          return joinedSnapshot
            ? mocks.performanceRows.map((performance) => ({ performance, snapshot: null }))
            : mocks.performanceRows;
        }
        if (table === "savedSlips") return mocks.slips;
        if (table === "accumulatorPerformance") return mocks.accumulatorAudits;
        return [];
      };
      const query = {
        from(value: { name: string }) {
          table = value.name;
          return query;
        },
        leftJoin() {
          joinedSnapshot = true;
          return query;
        },
        where() { return query; },
        orderBy() { return query; },
        limit() { return Promise.resolve(resultForTable()); },
        then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(resultForTable()).then(onFulfilled, onRejected);
        },
      };
      return query;
    },
  },
}));

const { GET } = await import("./route");

function performanceRow(actualResultStatus: "verified" | "unverified") {
  return {
    id: 1,
    eventId: "event-1",
    matchLabel: "Arsenal vs Chelsea",
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    league: "Premier League",
    leagueSlug: "eng.1",
    competitionName: "Premier League",
    matchDate: "2026-12-12",
    homeScore: 0,
    awayScore: 0,
    actualResultStatus,
    actualResultSource: actualResultStatus === "verified" ? "espn-summary" : null,
    actualResultVerifiedAt: actualResultStatus === "verified" ? new Date("2026-12-12T15:00:00.000Z") : null,
    actualResultReason: null,
    totalPicks: 1,
    hits: 1,
    misses: 0,
    pending: 0,
    accuracy: 1,
    top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over 2.5", outcome: "HIT" }],
    lowConfidence: false,
    rankingMode: "A",
    isPreMatch: true,
    forecastSnapshotId: null,
    feature: null,
    market: null,
    selection: null,
    outcome: "win",
    hitRate: null,
    confidence: null,
    settledAt: null,
    createdAt: new Date("2026-12-12T12:00:00.000Z"),
  };
}

beforeEach(() => {
  mocks.performanceRows = [];
  mocks.slips = [];
  mocks.accumulatorAudits = [];
});

describe("GET /api/performance result-score provenance", () => {
  it("omits a legacy or unverified 0-0 from best-match and recent-match scores", async () => {
    mocks.performanceRows = [performanceRow("unverified")];

    const response = await GET(new Request("https://app.test/api/performance"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.bestMatch.score).toBeNull();
    expect(body.bestMatch.actualResultStatus).toBe("unverified");
    expect(body.recentMatches[0]).toMatchObject({ homeScore: null, awayScore: null });
  });

  it("retains a provider-verified genuine 0-0 in the performance response", async () => {
    mocks.performanceRows = [performanceRow("verified")];

    const response = await GET(new Request("https://app.test/api/performance"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.bestMatch.score).toBe("0-0");
    expect(body.recentMatches[0]).toMatchObject({ homeScore: 0, awayScore: 0 });
  });
});


describe("GET /api/performance accumulator cashflows", () => {
  it("uses audited partial-void returns and excludes refunded slips from win/loss ROI", async () => {
    const createdAt = new Date("2026-12-12T12:00:00.000Z");
    const slip = (id: number, status: string, stake: number, combinedOdds: number) => ({
      id,
      name: `Slip ${id}`,
      trackingKey: "book-v1:performance-test",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      picks: [
        { oddsSource: "book", odds: 1.8, bookOdds: 1.8, bookProvider: "Trusted Book" },
        { oddsSource: "book", odds: 2.1, bookOdds: 2.1, bookProvider: "Trusted Book" },
      ],
      combinedOdds,
      combinedProb: 0.4,
      stake,
      status,
      slipType: "highhit",
      createdAt,
    });
    const unverifiedSlip = {
      ...slip(5, "won", 10, 1.8),
      trackingKey: null,
      picks: [{ oddsSource: "book", odds: 1.8, bookOdds: 1.8, bookProvider: "Trusted Book" }],
    };
    const missingAuditSlip = slip(6, "won", 10, 1.8);
    mocks.slips = [
      slip(1, "won", 20, 4.2),
      slip(2, "lost", 10, 3),
      slip(3, "void", 15, 1),
      slip(4, "pending", 50, 2),
      unverifiedSlip,
      missingAuditSlip,
    ];
    mocks.accumulatorAudits = [
      { slipId: 1, combinedOdds: 1.75, returnAmount: 35, pnl: 15, status: "won", legResults: [{ outcome: "HIT" }, { outcome: "VOID" }] },
      { slipId: 2, combinedOdds: 3, returnAmount: 0, pnl: -10, status: "lost", legResults: [{ outcome: "MISS" }, { outcome: "HIT" }] },
      { slipId: 3, combinedOdds: 1, returnAmount: 15, pnl: 0, status: "void", legResults: [{ outcome: "VOID" }, { outcome: "PUSH" }] },
    ];

    const response = await GET(new Request("https://app.test/api/performance"));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.accumulatorPerformance.all).toMatchObject({
      total: 4,
      won: 1,
      lost: 1,
      void: 1,
      pending: 1,
      unverified: 2,
      settled: 2,
      totalStaked: 30,
      totalReturns: 35,
      totalPnl: 5,
    });
    expect(body.accumulatorPerformance.all.roi).toBeCloseTo(16.67, 2);
    expect(body.accumulatorPerformance.all.slips[0]).toMatchObject({
      id: 1,
      odds: 1.75,
      effectiveOdds: 1.75,
      actualReturn: 35,
      pnl: 15,
    });
    expect(body.accumulatorPerformance.all.slips.find((row: { id: number }) => row.id === 3)).toMatchObject({
      actualReturn: 15,
      pnl: 0,
    });
  });
});
