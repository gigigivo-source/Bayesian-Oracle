import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  insertValues: vi.fn(),
  slips: [] as Array<Record<string, unknown>>,
  audits: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db", () => ({
  db: {
    select: () => {
      let table = "";
      const rows = () => table === "savedSlips" ? mocks.slips : mocks.audits;
      const query = {
        from(value: { name: string }) { table = value.name; return query; },
        orderBy() { return query; },
        where() { return query; },
        limit() { return Promise.resolve(rows()); },
        then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(rows()).then(onFulfilled, onRejected);
        },
      };
      return query;
    },
    insert: () => ({ values: mocks.insertValues }),
  },
}));
vi.mock("@/db/schema", () => ({
  savedSlips: { name: "savedSlips", createdAt: { name: "createdAt" }, id: { name: "id" } },
  accumulatorPerformance: { name: "accumulatorPerformance", slipId: { name: "slipId" } },
}));
vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  desc: (column: unknown) => ({ op: "desc", column }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  inArray: (column: unknown, value: unknown[]) => ({ op: "inArray", column, value }),
}));
vi.mock("@/lib/apiAuth", () => ({ requireAppAuth: () => null }));
vi.mock("@/lib/espn", () => ({ fetchScoreboard: mocks.fetchScoreboard }));

const { GET, POST } = await import("./route");

function fixture(state: string, date: string, id = "event-1") {
  return {
    id,
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date,
    state,
    home: { name: "Arsenal" },
    away: { name: "Chelsea" },
  };
}

function picks(date: string) {
  return ["event-1", "event-2"].map((fixtureId, index) => ({
    fixtureId,
    leagueSlug: "eng.1",
    date,
    rankingMode: "C",
    matchLabel: `spoofed match ${index}`,
    marketName: "Total Goals O/U 2.5",
    selection: "Over 2.5",
    hitRate: 0.75,
    fairOdds: 1.8,
  }));
}

beforeEach(() => {
  mocks.fetchScoreboard.mockReset();
  mocks.insertValues.mockReset();
  mocks.insertValues.mockResolvedValue(undefined);
  mocks.slips = [];
  mocks.audits = [];
});

describe("POST /api/slips provenance guard", () => {
  it("stores only ESPN-confirmed future legs and replaces client fixture labels", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const day = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([
      fixture("pre", kickoff, "event-1"),
      fixture("pre", kickoff, "event-2"),
    ]);

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: picks(kickoff), stake: 10 }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("eng.1", day.replaceAll("-", ""));
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      rankingMode: "C",
      isPreMatch: true,
      picks: expect.arrayContaining([
        expect.objectContaining({
          fixtureId: "event-1",
          eventId: "event-1",
          matchLabel: "Arsenal vs Chelsea",
          league: "Premier League",
        }),
      ]),
    }));
  });

  it("rejects stale or non-pre-match legs without writing", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    mocks.fetchScoreboard.mockResolvedValue([
      fixture("post", kickoff, "event-1"),
      fixture("pre", kickoff, "event-2"),
    ]);

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: picks(kickoff) }),
    }));

    expect(response.status).toBe(409);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects unknown ranking modes before querying the fixture provider", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const invalid = picks(kickoff).map((pick) => ({ ...pick, rankingMode: "S" }));
    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: invalid }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });
});


describe("GET /api/slips audited settlement values", () => {
  it("returns audited effective odds, actual return, P&L, and settled leg outcomes", async () => {
    mocks.slips = [{
      id: 42,
      name: "Two-fold",
      slipType: "highhit",
      picks: [{ marketName: "Total Goals" }, { marketName: "Match Result" }],
      combinedOdds: 1.75,
      combinedProb: 0.3,
      stake: 20,
      status: "won",
      createdAt: new Date("2026-12-12T12:00:00.000Z"),
    }];
    mocks.audits = [{
      slipId: 42,
      status: "won",
      combinedOdds: 1.75,
      returnAmount: 35,
      pnl: 15,
      legResults: [
        { marketName: "Total Goals", outcome: "HIT", odds: 1.75 },
        { marketName: "Match Result", outcome: "VOID", odds: 2.1 },
      ],
    }];

    const response = await GET(new Request("https://app.test/api/slips"));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.slips[0]).toMatchObject({
      id: 42,
      effectiveOdds: 1.75,
      actualReturn: 35,
      pnl: 15,
      picks: [
        { outcome: "HIT" },
        { outcome: "VOID" },
      ],
    });
  });
});
