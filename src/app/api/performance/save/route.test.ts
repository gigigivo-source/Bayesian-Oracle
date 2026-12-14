import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ insertValues: vi.fn() }));

vi.mock("@/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({
      values: (value: unknown) => {
        mocks.insertValues(value);
        return {
          onConflictDoNothing: () => ({ returning: async () => [{ id: 42 }] }),
        };
      },
    }),
  },
}));
vi.mock("@/db/schema", () => ({
  performanceLog: {
    eventId: { name: "eventId" },
    rankingMode: { name: "rankingMode" },
    isPreMatch: { name: "isPreMatch" },
    feature: { name: "feature" },
  },
}));
vi.mock("@/lib/apiAuth", () => ({ requireAppAuth: () => null }));

const { POST } = await import("./route");

function body(picks: unknown[]) {
  return {
    rankingMode: "A",
    fixture: {
      id: "event-42",
      leagueName: "Premier League",
      leagueSlug: "eng.1",
      date: "2026-12-15T19:00:00.000Z",
      home: { name: "Arsenal", score: 0 },
      away: { name: "Chelsea", score: 0 },
    },
    result: { top10: picks },
  };
}

beforeEach(() => mocks.insertValues.mockReset());

describe("POST /api/performance/save price lineage", () => {
  it("stores fair odds separately and never accepts client market odds as a book quote", async () => {
    const response = await POST(new Request("https://app.test/api/performance/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body([
        {
          name: "Double Chance 1X",
          selection: "1X",
          family: "Match Result",
          hitRate: 0.9,
          marketOdds: 1.1,
          bookOdds: 1.1,
          bookProvider: "Book A",
          oddsSource: "book",
          ev: 0.25,
        },
        {
          name: "Total Goals O/U 2.5",
          selection: "Over 2.5",
          family: "Goals",
          hitRate: 0.5,
          marketOdds: 99,
          fairOdds: 99,
          odds: 99,
          bookOdds: 99,
          bookProvider: "Book A",
          oddsSource: "book",
          ev: 48.5,
          outcome: "PENDING",
        },
      ])),
    }));

    expect(response.status).toBe(200);
    const inserted = mocks.insertValues.mock.calls[0]?.[0] as {
      top10Detail: Array<Record<string, unknown>>;
      isPreMatch: boolean;
    };
    expect(inserted.isPreMatch).toBe(false);
    expect(inserted.top10Detail).toHaveLength(1);
    expect(inserted.top10Detail[0]).toMatchObject({
      name: "Total Goals O/U 2.5",
      odds: null,
      bookOdds: null,
      fairOdds: 2,
      oddsSource: null,
      bookProvider: null,
      ev: null,
    });
  });

  it("does not write a payload containing only unsupported Double Chance picks", async () => {
    const response = await POST(new Request("https://app.test/api/performance/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body([{
        name: "Double Chance X2",
        selection: "X2",
        family: "Match Result",
        hitRate: 0.8,
        fairOdds: 1.25,
      }])),
    }));

    expect(response.status).toBe(400);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });
});
