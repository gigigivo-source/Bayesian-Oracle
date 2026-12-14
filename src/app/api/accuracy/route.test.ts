import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[],
  whereCondition: undefined as unknown,
  rowLimit: 0,
}));

vi.mock("@/db/schema", () => {
  const column = (name: string) => ({ name });
  return {
    performanceLog: {
      name: "performanceLog",
      createdAt: column("createdAt"),
      isPreMatch: column("isPreMatch"),
      feature: column("feature"),
      rankingMode: column("rankingMode"),
      forecastSnapshotId: column("forecastSnapshotId"),
    },
    rankingForecastSnapshots: {
      name: "rankingForecastSnapshots",
      id: column("id"),
    },
  };
});

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  desc: (column: unknown) => ({ op: "desc", column }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  gte: (column: unknown, value: unknown) => ({ op: "gte", column, value }),
  inArray: (column: unknown, value: unknown[]) => ({ op: "inArray", column, value }),
  isNull: (column: unknown) => ({ op: "isNull", column }),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => {
      const query = {
        from: () => query,
        leftJoin: () => query,
        where: (condition: unknown) => {
          mocks.whereCondition = condition;
          return query;
        },
        orderBy: () => query,
        limit: (limit: number) => {
          mocks.rowLimit = limit;
          return Promise.resolve(mocks.rows.map((performance) => ({ performance, snapshot: null })));
        },
      };
      return query;
    },
  },
}));

const { GET } = await import("./route");

function row(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "event-1",
    rankingMode: "B",
    isPreMatch: true,
    feature: null,
    createdAt: new Date("2026-12-10T12:00:00.000Z"),
    matchDate: "2026-12-10",
    hits: 1,
    misses: 1,
    top10Detail: [
      { name: "Total Goals O/U 2.5", selection: "Over 2.5", outcome: "HIT" },
      { name: "Total Goals O/U 1.5", selection: "Over 1.5", outcome: "MISS" },
    ],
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
  mocks.rows = [];
  mocks.whereCondition = undefined;
  mocks.rowLimit = 0;
});

describe("GET /api/accuracy", () => {
  it("reports match-level accuracy from one canonical mode row per physical match", async () => {
    mocks.rows = [
      row({
        rankingMode: "A",
        hits: 1,
        misses: 0,
        top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over", outcome: "HIT" }],
      }),
      row(), // B snapshot wins the canonical-mode preference.
      row({
        eventId: "event-2",
        rankingMode: "A",
        createdAt: new Date("2026-12-09T12:00:00.000Z"),
        hits: 0,
        misses: 1,
        top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over", outcome: "MISS" }],
      }),
      row({
        eventId: "event-2",
        rankingMode: "C",
        createdAt: new Date("2026-12-10T12:00:00.000Z"),
        hits: 1,
        misses: 0,
        top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over", outcome: "HIT" }],
      }),
    ];

    const response = await GET(new Request("https://app.test/api/accuracy?days=30"));
    const body = await response.json() as {
      records: number;
      cumulative: { matches: number; hits: number; misses: number; total: number };
      daily: Array<{ matches: number }>;
    };

    expect(response.status).toBe(200);
    expect(body.records).toBe(2);
    expect(body.cumulative).toMatchObject({ matches: 2, hits: 2, misses: 1, total: 3 });
    expect(body.daily.reduce((sum, day) => sum + day.matches, 0)).toBe(2);
    expect(mocks.rowLimit).toBe(2_000);
    expect(containsCondition(mocks.whereCondition, (item) =>
      item.op === "eq" &&
      (item.column as { name?: string })?.name === "isPreMatch" &&
      item.value === true,
    )).toBe(true);
    expect(containsCondition(mocks.whereCondition, (item) =>
      item.op === "isNull" &&
      (item.column as { name?: string })?.name === "feature",
    )).toBe(true);
  });
});
