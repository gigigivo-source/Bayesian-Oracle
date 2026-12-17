import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  fetchSummary: vi.fn(),
  runEngineFromRealWithProfiles: vi.fn(),
  fetchLeagueRealOdds: vi.fn(),
  insertValues: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({ from: () => ({ orderBy: () => ({ limit: async () => mocks.rows }) }) }),
    insert: () => ({
      values: (value: unknown) => {
        mocks.insertValues(value);
        return { onConflictDoNothing: async () => undefined };
      },
    }),
  },
}));
vi.mock("@/db/schema", () => ({ valueBetLog: { name: "valueBetLog", createdAt: { name: "createdAt" } } }));
vi.mock("@/lib/apiAuth", () => ({ requireAppAuth: () => null }));
vi.mock("@/lib/espn", () => ({
  fetchScoreboard: mocks.fetchScoreboard,
  fetchSummary: mocks.fetchSummary,
}));
vi.mock("@/lib/engine", () => ({ runEngineFromRealWithProfiles: mocks.runEngineFromRealWithProfiles }));
vi.mock("@/lib/va/realOddsFetcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/va/realOddsFetcher")>();
  return { ...actual, fetchLeagueRealOdds: mocks.fetchLeagueRealOdds };
});

const { GET, POST } = await import("./route");

function requestBody(matchDate: string, overrides: Record<string, unknown> = {}) {
  return {
    eventId: "event-1",
    leagueSlug: "eng.1",
    match: "Untrusted home vs Untrusted away",
    matchDate,
    marketName: "Total Goals O/U 2.5",
    selection: "Over 2.5",
    // Spoofed client odds and model inputs must be ignored by the server.
    oracleProb: 0.99,
    bookOdds: 99,
    bookProvider: "Fake Book",
    valueEdge: 0.9,
    kellyStake: 0.25,
    stake: 10,
    rankingMode: "A",
    ...overrides,
  };
}

function fixture(state: string, kickoff: string) {
  return {
    id: "event-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: kickoff,
    state,
    home: { name: "Arsenal" },
    away: { name: "Chelsea" },
  };
}

function prediction(markets = [{
  name: "Total Goals O/U 2.5",
  selection: "Over 2.5",
  hitRate: 0.65,
  family: "Goals",
  rejected: false,
}]) {
  return {
    markets,
    top1: markets.slice(0, 1),
    top3: markets.slice(0, 3),
    top5: markets.slice(0, 5),
    top10: markets.slice(0, 10),
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: { Goals: markets.length },
    totalMarkets: markets.length,
    qualifiedMarkets: markets.length,
    calibrationNotes: [],
    generatedAt: "2026-12-12T10:00:00.000Z",
    lowConfidence: false,
    deepStats: { provenance: { advancedEvidence: { qualified: true } } },
  };
}

function namedOddsRows(bookmaker = "Bet365", odds = 2, fixtureKickoff?: string) {
  return [{
    fixtureHome: "Arsenal",
    fixtureAway: "Chelsea",
    fixtureKickoff,
    bookmaker,
    marketLabel: "totals",
    line: 2.5,
    selection: "Over",
    odds,
  }];
}

beforeEach(() => {
  mocks.fetchScoreboard.mockReset();
  mocks.fetchSummary.mockReset().mockResolvedValue({
    odds: {
      provider: "ESPN Pickcenter",
      overUnder: 2.5,
      overOdds: -110,
      underOdds: -110,
    },
  });
  mocks.runEngineFromRealWithProfiles.mockReset().mockResolvedValue(prediction());
  mocks.fetchLeagueRealOdds.mockReset().mockImplementation((_league, kickoff) =>
    Promise.resolve(namedOddsRows("Bet365", 2, kickoff instanceof Date ? kickoff.toISOString() : undefined)),
  );
  mocks.insertValues.mockReset();
  mocks.rows = [];
});

describe("GET /api/value-bets audited report shape", () => {
  it("returns only reportable rows and marks inconsistent cashflows unaudited", async () => {
    const base = {
      id: 1,
      eventId: "event-1",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      match: "Arsenal vs Chelsea",
      matchDate: "2026-12-12",
      marketName: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      oracleProb: 0.6,
      bookOdds: 2,
      bookProvider: "Bet365",
      valueEdge: 0.1,
      kellyStake: 0.1,
      stake: 10,
      potentialReturn: 20,
      outcome: "won",
      actualReturn: 20,
      pnl: 10,
      lowConfidence: false,
      rankingMode: "A",
      isPreMatch: true,
      createdAt: new Date("2026-12-12T10:00:00Z"),
    };
    mocks.rows = [
      base,
      { ...base, id: 2, actualReturn: 0, pnl: 0 },
      { ...base, id: 3, bookProvider: null },
      { ...base, id: 4, marketName: "Double Chance 1X" },
    ];

    const response = await GET(new Request("https://app.test/api/value-bets"));
    const body = await response.json();

    expect(body.bets).toHaveLength(2);
    expect(body.bets[0]).toMatchObject({ bookProvider: "Bet365", cashflowAudited: true });
    expect(body.bets[1]).toMatchObject({ bookProvider: "Bet365", cashflowAudited: false });
    expect(body.stats).toMatchObject({
      total: 2,
      withheld: 2,
      auditedSettled: 1,
      unauditedSettlements: 1,
      totalStaked: 10,
      totalReturns: 20,
      totalPnl: 10,
      roi: 100,
    });
  });
});

describe("POST /api/value-bets trusted quote provenance", () => {
  it("recomputes the model and quote from server sources and stores the named book", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([fixture("pre", kickoff)]);

    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate)),
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("eng.1", matchDate.replaceAll("-", ""));
    expect(mocks.fetchSummary).toHaveBeenCalledWith("eng.1", "event-1");
    expect(mocks.runEngineFromRealWithProfiles).toHaveBeenCalledWith(
      expect.objectContaining({ id: "event-1", state: "pre" }),
      expect.any(Object),
      null,
      "A",
    );
    expect(mocks.fetchLeagueRealOdds).toHaveBeenCalledWith("eng.1", new Date(kickoff));
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      eventId: "event-1",
      match: "Arsenal vs Chelsea",
      leagueSlug: "eng.1",
      matchDate,
      competitionName: "Premier League",
      oracleProb: 0.65,
      bookOdds: 2,
      bookProvider: "Bet365",
      valueEdge: 0.15,
      kellyStake: 0.25,
      stake: 10,
      potentialReturn: 20,
      outcome: "pending",
      isPreMatch: true,
    }));
    expect(body).toMatchObject({ ok: true, bookOdds: 2, bookProvider: "Bet365", oracleProb: 0.65 });
  });

  it("rejects aggregate-only quotes and does not write client-claimed prices", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([fixture("pre", kickoff)]);
    mocks.fetchLeagueRealOdds.mockResolvedValue(namedOddsRows("Consensus", 2.2, kickoff));

    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate)),
    }));

    expect(response.status).toBe(409);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects a market with no positive edge at the current named-book price", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([fixture("pre", kickoff)]);
    mocks.fetchLeagueRealOdds.mockResolvedValue(namedOddsRows("Bet365", 1.4, kickoff));

    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate)),
    }));

    expect(response.status).toBe(409);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects unsupported Double Chance before looking up or storing a quote", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate, {
        marketName: "Double Chance 1X",
        selection: "Home or Draw (1X)",
      })),
    }));

    expect(response.status).toBe(409);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects finished, stale, missing, or date-mismatched fixtures without inserting", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([fixture("post", kickoff)]);

    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate)),
    }));

    expect(response.status).toBe(409);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });
});
