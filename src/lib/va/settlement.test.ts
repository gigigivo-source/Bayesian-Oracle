import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tickets: [] as unknown[],
  fetchScoreboard: vi.fn(),
  getSettlementBoxscore: vi.fn(),
  evaluateLegDetailed: vi.fn(),
  statsGraceElapsed: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  updateReturning: vi.fn(),
}));

vi.mock("@/db/schema", () => ({
  vaTickets: {
    id: { name: "id" },
    status: { name: "status" },
    legs: { name: "legs" },
  },
}));

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: "sql",
    text: strings.join("?"),
    values,
  }),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => mocks.tickets,
      }),
    }),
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

vi.mock("@/lib/espn", () => ({ fetchScoreboard: mocks.fetchScoreboard }));
vi.mock("@/lib/settlement/results", () => ({ getSettlementBoxscore: mocks.getSettlementBoxscore }));
vi.mock("@/lib/settlement/evaluate", () => ({
  evaluateLegDetailed: mocks.evaluateLegDetailed,
  statsGraceElapsed: mocks.statsGraceElapsed,
}));

const { settleVaTickets } = await import("./settlement");

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: 41,
    status: "pending",
    legs: [{
      match: "Arsenal vs Chelsea",
      market: "Total Goals O/U 1.5",
      selection: "Over 1.5",
      odds: 1.8,
      ev: 0.1,
      kickoff: "2020-01-01T12:00:00.000Z",
      statFamily: "goals",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      bookmaker: "Book",
      eventId: "event-41",
      modelProbability: 0.7,
    }],
    ...overrides,
  };
}

function containsCondition(
  value: unknown,
  predicate: (record: Record<string, unknown>) => boolean,
): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (predicate(record)) return true;
  return Array.isArray(record.conditions) &&
    record.conditions.some((child) => containsCondition(child, predicate));
}

beforeEach(() => {
  mocks.tickets = [ticket()];
  mocks.fetchScoreboard.mockReset().mockResolvedValue([{
    id: "event-41",
    state: "post",
    date: "2020-01-01T14:00:00.000Z",
    leagueSlug: "eng.1",
    home: { name: "Arsenal", score: "2" },
    away: { name: "Chelsea", score: "1" },
  }]);
  mocks.getSettlementBoxscore.mockReset().mockResolvedValue({ stats: null });
  mocks.evaluateLegDetailed.mockReset().mockReturnValue({ outcome: "won", push: false });
  mocks.statsGraceElapsed.mockReset().mockReturnValue(false);
  mocks.updateSet.mockReset();
  mocks.updateWhere.mockReset();
  mocks.updateReturning.mockReset().mockResolvedValue([{ id: 41 }]);
});

describe("settleVaTickets", () => {
  it("settles and tallies only after a pending, unchanged ticket update succeeds", async () => {
    mocks.updateReturning.mockResolvedValueOnce([]);

    const summary = await settleVaTickets();

    expect(summary).toEqual({ settled: 0, win: 0, loss: 0, partial: 0 });
    expect(mocks.updateSet).toHaveBeenCalledWith(expect.objectContaining({ status: "win" }));
    const condition = mocks.updateWhere.mock.calls[0]?.[0];
    expect(containsCondition(condition, (item) =>
      item.op === "eq" &&
      (item.column as { name?: string })?.name === "status" &&
      item.value === "pending",
    )).toBe(true);
    expect(containsCondition(condition, (item) => item.op === "sql")).toBe(true);
  });

  it("counts a ticket only after the compare-and-set returns the updated row", async () => {
    const summary = await settleVaTickets();

    expect(summary).toEqual({ settled: 1, win: 1, loss: 0, partial: 0 });
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("all", "20200101");
  });
});
