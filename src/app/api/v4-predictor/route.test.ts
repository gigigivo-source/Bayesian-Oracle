import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const queryState = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  projection: null as Record<string, unknown> | null,
  orderBy: null as unknown,
  limit: null as number | null,
}));

vi.mock("@/db", () => ({
  db: {
    select: (projection: Record<string, unknown>) => {
      queryState.projection = projection;
      return {
        from: () => ({
          orderBy: (orderBy: unknown) => {
            queryState.orderBy = orderBy;
            return {
              limit: async (limit: number) => {
                queryState.limit = limit;
                return queryState.rows;
              },
            };
          },
        }),
      };
    },
  },
}));

vi.mock("@/db/schema", () => ({
  v4Predictions: {
    id: "id",
    matchweek: "matchweek",
    totalScore: "totalScore",
    createdAt: "createdAt",
    fixtures: "fixtures",
    predictions: "predictions",
    actuals: "actuals",
  },
}));

vi.mock("drizzle-orm", () => ({
  desc: (column: unknown) => ({ direction: "desc", column }),
}));

describe("GET /api/v4-predictor history", () => {
  beforeEach(() => {
    queryState.rows = [];
    queryState.projection = null;
    queryState.orderBy = null;
    queryState.limit = null;
  });

  it("returns a newest-first, 50-row metadata projection without JSONB fields", async () => {
    const createdAt = new Date("2026-12-05T12:00:00.000Z");
    queryState.rows = [{ id: 7, matchweek: "MW 15", totalScore: 22, createdAt }];

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: 7,
        matchweek: "MW 15",
        totalScore: 22,
        createdAt: createdAt.toISOString(),
      },
    ]);
    expect(queryState.projection).toEqual({
      id: "id",
      matchweek: "matchweek",
      totalScore: "totalScore",
      createdAt: "createdAt",
    });
    expect(Object.keys(queryState.projection ?? {})).not.toContain("fixtures");
    expect(queryState.orderBy).toEqual({ direction: "desc", column: "createdAt" });
    expect(queryState.limit).toBe(50);
  });
});
