import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pending: [] as Array<Record<string, unknown>>,
  fetchScoreboard: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  updateReturning: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => mocks.pending }) }) }),
    update: () => ({
      set: (value: unknown) => {
        mocks.updateSet(value);
        return {
          where: (condition: unknown) => {
            mocks.updateWhere(condition);
            return { returning: mocks.updateReturning };
          },
        };
      },
    }),
  },
}));
vi.mock("@/db/schema", () => ({
  valueBetLog: {
    id: { name: "id" },
    outcome: { name: "outcome" },
    eventId: { name: "eventId" },
    leagueSlug: { name: "leagueSlug" },
    match: { name: "match" },
    matchDate: { name: "matchDate" },
    marketName: { name: "marketName" },
    selection: { name: "selection" },
    bookOdds: { name: "bookOdds" },
    bookProvider: { name: "bookProvider" },
    oracleProb: { name: "oracleProb" },
    isPreMatch: { name: "isPreMatch" },
    stake: { name: "stake" },
  },
}));
vi.mock("@/lib/apiAuth", () => ({ requireSchedulerAuth: () => null }));
vi.mock("@/lib/espn", () => ({ fetchScoreboard: mocks.fetchScoreboard }));

const { POST } = await import("./route");

function bet(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    eventId: "event-7",
    leagueSlug: "eng.1",
    match: "Arsenal vs Chelsea",
    matchDate: "2020-01-01",
    marketName: "Unknown Market",
    selection: "Unknown",
    bookOdds: 1.8,
    bookProvider: "Bet365",
    oracleProb: 0.65,
    valueEdge: 0.1,
    kellyStake: 0.1,
    stake: 12,
    potentialReturn: 21.6,
    outcome: "pending",
    actualReturn: null,
    pnl: null,
    isPreMatch: true,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.pending = [bet()];
  mocks.fetchScoreboard.mockReset().mockResolvedValue([{
    id: "event-7",
    state: "post",
    date: "2020-01-01T14:00:00.000Z",
    leagueSlug: "eng.1",
    home: { name: "Arsenal", score: "2" },
    away: { name: "Chelsea", score: "1" },
  }]);
  mocks.updateSet.mockReset();
  mocks.updateWhere.mockReset();
  mocks.updateReturning.mockReset().mockResolvedValue([{ id: 7 }]);
});

describe("POST /api/value-bets/verify audited settlement", () => {
  it("defers a no-data void to the grace-aware cron path instead of refunding", async () => {
    // Binary mandate: a no-data void is NOT settled here with a refund — it
    // stays pending until the cron's grace-aware pass grades it MISS.
    const response = await POST(new Request("https://app.test/api/value-bets/verify", { method: "POST" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(body).toMatchObject({ settled: 0, void: 0, totalPnl: 0 });
  });

  it("leaves legacy/unattributed rows untouched rather than reclassifying them", async () => {
    mocks.pending = [bet({ isPreMatch: false, bookProvider: null })];

    const response = await POST(new Request("https://app.test/api/value-bets/verify", { method: "POST" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ settled: 0, message: "No pending reportable value bets" });
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.updateSet).not.toHaveBeenCalled();
  });
});
