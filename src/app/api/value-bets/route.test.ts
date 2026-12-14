import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  insertValues: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({ from: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
    insert: () => ({
      values: (value: unknown) => {
        mocks.insertValues(value);
        return { onConflictDoNothing: async () => undefined };
      },
    }),
  },
}));

vi.mock("@/db/schema", () => ({ valueBetLog: { name: "valueBetLog" } }));
vi.mock("@/lib/apiAuth", () => ({ requireAppAuth: () => null }));
vi.mock("@/lib/espn", () => ({ fetchScoreboard: mocks.fetchScoreboard }));

const { POST } = await import("./route");

function requestBody(matchDate: string) {
  return {
    eventId: "event-1",
    leagueSlug: "eng.1",
    match: "Untrusted home vs Untrusted away",
    matchDate,
    marketName: "Total Goals O/U 2.5",
    selection: "Over 2.5",
    oracleProb: 0.7,
    bookOdds: 1.9,
    valueEdge: 0.08,
    kellyStake: 5,
    stake: 10,
    rankingMode: "A",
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

beforeEach(() => {
  mocks.fetchScoreboard.mockReset();
  mocks.insertValues.mockReset();
});

describe("POST /api/value-bets provenance guard", () => {
  it("writes only when the trusted scoreboard confirms the exact future fixture", async () => {
    const kickoff = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    const matchDate = kickoff.slice(0, 10);
    mocks.fetchScoreboard.mockResolvedValue([fixture("pre", kickoff)]);
    mocks.insertValues.mockResolvedValue(undefined);

    const response = await POST(new Request("https://app.test/api/value-bets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody(matchDate)),
    }));

    expect(response.status).toBe(200);
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("eng.1", matchDate.replaceAll("-", ""));
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      eventId: "event-1",
      match: "Arsenal vs Chelsea",
      leagueSlug: "eng.1",
      matchDate,
      competitionName: "Premier League",
      outcome: "pending",
    }));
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
