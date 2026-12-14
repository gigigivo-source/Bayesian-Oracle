import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  fetchSummary: vi.fn(),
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
vi.mock("@/lib/espn", () => ({
  fetchScoreboard: mocks.fetchScoreboard,
  fetchSummary: mocks.fetchSummary,
}));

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
    marketName: "Match Result (1X2)",
    selection: "Arsenal Win",
    hitRate: 0.75,
    fairOdds: 1.8,
    oddsSource: "book",
    bookOdds: 1 + 100 / 150,
    bookProvider: "Trusted Book",
  }));
}

beforeEach(() => {
  mocks.fetchScoreboard.mockReset();
  mocks.fetchSummary.mockReset();
  mocks.fetchSummary.mockResolvedValue({
    odds: { provider: "Trusted Book", homeML: -150 },
  });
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
      body: JSON.stringify({ picks: picks(kickoff), stake: 10, trackingKey: "legacy-client-key" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("eng.1", day.replaceAll("-", ""));
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      trackingKey: expect.stringMatching(/^book-v1:manual:/),
      rankingMode: "C",
      isPreMatch: true,
      picks: expect.arrayContaining([
        expect.objectContaining({
          fixtureId: "event-1",
          eventId: "event-1",
          matchLabel: "Arsenal vs Chelsea",
          league: "Premier League",
          oddsSource: "book",
          bookOdds: 1 + 100 / 150,
          bookProvider: "Trusted Book",
          odds: 1 + 100 / 150,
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

  it("rejects model-derived prices without querying fixtures or saving", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const modelPriced = picks(kickoff).map((pick) => ({
      ...pick,
      oddsSource: "model_derived",
      bookOdds: null,
    }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: modelPriced, combinedOdds: 3.24 }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects a client quote that no longer matches the current bookmaker summary", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const fixtures = [fixture("pre", kickoff, "event-1"), fixture("pre", kickoff, "event-2")];
    mocks.fetchScoreboard.mockResolvedValue(fixtures);
    mocks.fetchSummary.mockResolvedValue({ odds: { provider: "Trusted Book", homeML: -200 } });

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: picks(kickoff), combinedOdds: 2.78 }),
    }));

    expect(response.status).toBe(409);
    expect(mocks.fetchSummary).toHaveBeenCalledTimes(2);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("revalidates over/under prices from the summary adapter", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    mocks.fetchScoreboard.mockResolvedValue([
      fixture("pre", kickoff, "event-1"),
      fixture("pre", kickoff, "event-2"),
    ]);
    mocks.fetchSummary.mockResolvedValue({
      odds: { provider: "Trusted Book", overUnder: 2.5, overOdds: 110, underOdds: -120 },
    });
    const totalPicks = picks(kickoff).map((pick) => ({
      ...pick,
      marketName: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      bookOdds: 2.1,
    }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: totalPicks }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      picks: expect.arrayContaining([
        expect.objectContaining({
          marketName: "Total Goals O/U 2.5",
          selection: "Over 2.5",
          bookOdds: 2.1,
          bookProvider: "Trusted Book",
          odds: 2.1,
        }),
      ]),
    }));
  });

  it("revalidates direct Double Chance prices and their named source", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    mocks.fetchScoreboard.mockResolvedValue([
      fixture("pre", kickoff, "event-1"),
      fixture("pre", kickoff, "event-2"),
    ]);
    mocks.fetchSummary.mockResolvedValue({
      odds: {
        provider: "Main Market",
        doubleChance: { "1X": 1.42 },
        doubleChanceProvider: "Direct DC Book",
      },
    });
    const dcPicks = picks(kickoff).map((pick) => ({
      ...pick,
      marketName: "Double Chance 1X",
      selection: "Arsenal or Draw (1X)",
      bookOdds: 1.42,
      bookProvider: "Direct DC Book",
    }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: dcPicks }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      picks: expect.arrayContaining([
        expect.objectContaining({
          marketName: "Double Chance 1X",
          bookOdds: 1.42,
          bookProvider: "Direct DC Book",
        }),
      ]),
    }));
  });

  it("rejects consensus or feed names that are not executable bookmakers", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const consensusPicks = picks(kickoff).map((pick) => ({
      ...pick,
      bookProvider: "Bzzoiro Consensus",
    }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: consensusPicks }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects mixed-bookmaker submissions before querying fixtures", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const mixedProviders = picks(kickoff).map((pick, index) => ({
      ...pick,
      bookProvider: index === 0 ? "Trusted Book" : "Other Book",
    }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: mixedProviders }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("rejects a spoofed bookmaker/provider label", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    mocks.fetchScoreboard.mockResolvedValue([
      fixture("pre", kickoff, "event-1"),
      fixture("pre", kickoff, "event-2"),
    ]);
    const spoofedProvider = picks(kickoff).map((pick) => ({ ...pick, bookProvider: "Untrusted Book" }));

    const response = await POST(new Request("https://app.test/api/slips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ picks: spoofedProvider, combinedOdds: 2.78 }),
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
      trackingKey: "book-v1:manual:test-42",
      picks: [
        { marketName: "Total Goals", odds: 1.75, bookOdds: 1.75, bookProvider: "Trusted Book", oddsSource: "book" },
        { marketName: "Match Result", odds: 2.1, bookOdds: 2.1, bookProvider: "Trusted Book", oddsSource: "book" },
      ],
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
      priceProvenance: "verified_book",
      effectiveOdds: 1.75,
      actualReturn: 35,
      pnl: 15,
      picks: [
        { outcome: "HIT" },
        { outcome: "VOID" },
      ],
    });
  });

  it("withholds historical payout fields when legacy client JSON has no server quote marker", async () => {
    mocks.slips = [{
      id: 43,
      name: "Legacy client-tagged slip",
      slipType: "highhit",
      trackingKey: null,
      picks: [{ odds: 1.8, bookOdds: 1.8, oddsSource: "book", bookProvider: "Trusted Book" }],
      combinedOdds: 1.8,
      combinedProb: 0.55,
      stake: 10,
      status: "won",
      createdAt: new Date("2026-12-12T12:00:00.000Z"),
    }];
    mocks.audits = [{
      slipId: 43,
      status: "won",
      combinedOdds: 1.8,
      returnAmount: 18,
      pnl: 8,
      legResults: [{ odds: 1.8, oddsSource: "model_derived", outcome: "HIT" }],
    }];

    const response = await GET(new Request("https://app.test/api/slips"));
    const body = await response.json();
    expect(body.slips[0]).toMatchObject({
      priceProvenance: "unverified",
      effectiveOdds: null,
      actualReturn: null,
      pnl: null,
    });
  });
});
