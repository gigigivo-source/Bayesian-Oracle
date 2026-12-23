// ĞIGI GIVØ — GET /api/coverage aggregation tests (Phase 2 provenance).

import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock factories are hoisted above module init — hold fixtures in vi.hoisted.
const { performanceLogTable, dailyPicksTable, perfRows, dailyRows } = vi.hoisted(() => ({
  performanceLogTable: { __table: "performance_log" },
  dailyPicksTable: { __table: "daily_picks" },
  perfRows: [] as Array<{ breakdown: Record<string, number> | null }>,
  dailyRows: [] as Array<{ picks: unknown }>,
}));

vi.mock("@/db/schema", () => ({
  performanceLog: performanceLogTable,
  dailyPicks: dailyPicksTable,
}));
vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => {
        const result = table === performanceLogTable ? perfRows : dailyRows;
        return {
          where: () => Promise.resolve(result),
          then: (
            resolve: (value: typeof result) => unknown,
            reject?: (reason: unknown) => unknown,
          ) => Promise.resolve(result).then(resolve, reject),
        };
      },
    }),
  },
}));
vi.mock("drizzle-orm", () => ({ isNotNull: (column: unknown) => ({ op: "isNotNull", column }) }));

import { GET } from "./route";

async function getJson(): Promise<Record<string, any>> {
  const response = await GET();
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(() => {
  perfRows.length = 0;
  dailyRows.length = 0;
});

describe("GET /api/coverage", () => {
  it("aggregates row rollups and daily-pick labels into the dashboard payload", async () => {
    perfRows.push(
      { breakdown: { SportScore: 87, "espn-timeline": 9, "void:no-data": 4 } },
      { breakdown: { "API-Football": 4 } },
    );
    dailyRows.push({
      picks: [
        { outcome: "HIT", settledBy: "SportScore" },
        { outcome: "MISS", settledBy: "ESPN" },
        { outcome: "PENDING" }, // pending picks are never stamped
        { outcome: "MISS", settledBy: "no-data" },
      ],
    });

    const body = await getJson();
    const expectedTotal = 87 + 9 + 4 + 4 + 1 + 1 + 1;
    expect(body.total).toBe(expectedTotal);
    expect(body.bySource[0]).toEqual({
      source: "SportScore",
      count: 88,
      pct: Math.round((88 * 1000) / expectedTotal) / 10,
    });
    const byName = Object.fromEntries(body.bySource.map((r: any) => [r.source, r]));
    expect(byName["espn-timeline"].count).toBe(9);
    // Pre-mandate key ("void:no-data") and normalized key ("no-data") both
    // count toward the no-data share.
    expect(byName["void:no-data"].count).toBe(4);
    expect(byName["no-data"].count).toBe(1);
    expect(byName.ESPN.count).toBe(1);
    expect(body.noDataMissPct).toBe(Math.round((5 * 1000) / body.total) / 10);
    expect(typeof body.generatedAt).toBe("string");
  });

  it("returns an empty, honest payload when nothing is stamped", async () => {
    perfRows.push({ breakdown: null });
    dailyRows.push({ picks: [{ outcome: "PENDING" }] });

    const body = await getJson();
    expect(body.total).toBe(0);
    expect(body.bySource).toEqual([]);
    expect(body.noDataMissPct).toBe(0);
  });

  it("ignores malformed breakdowns instead of crashing", async () => {
    perfRows.push({ breakdown: { SportScore: 2 } as any });
    dailyRows.push({ picks: "not-an-array" });

    const body = await getJson();
    expect(body.total).toBe(2);
    expect(body.bySource).toEqual([{ source: "SportScore", count: 2, pct: 100 }]);
  });
});
