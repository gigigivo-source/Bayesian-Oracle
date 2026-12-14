import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  insertValues: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    insert: () => ({ values: mocks.insertValues }),
  },
}));
vi.mock("@/db/schema", () => ({ savedSlips: { name: "savedSlips", createdAt: "createdAt", id: "id" } }));
vi.mock("@/lib/apiAuth", () => ({ requireAppAuth: () => null }));
vi.mock("@/lib/espn", () => ({ fetchScoreboard: mocks.fetchScoreboard }));

const { POST } = await import("./route");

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
