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
    top10Detail: [
      { name: "Total Goals O/U 2.5", selection: "Over 2.5", family: "Goals", outcome: "HIT" },
      { name: "Total Goals O/U 1.5", selection: "Over 1.5", family: "Goals", outcome: "MISS" },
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

describe("GET /api/calibrate", () => {
  it("calibrates one canonical ranking snapshot per physical match", async () => {
    mocks.rows = [
      row({
        rankingMode: "A",
        top10Detail: [{ name: "Total Goals O/U 2.5", family: "Goals", outcome: "HIT" }],
      }),
      row(), // B is preferred over the A snapshot for this match.
      row({
        eventId: "event-2",
        rankingMode: "A",
        createdAt: new Date("2026-12-09T12:00:00.000Z"),
        top10Detail: [{ name: "Total Goals O/U 2.5", family: "Goals", outcome: "MISS" }],
      }),
      row({
        eventId: "event-2",
        rankingMode: "C",
        createdAt: new Date("2026-12-10T12:00:00.000Z"),
        top10Detail: [{ name: "Total Goals O/U 2.5", family: "Goals", outcome: "HIT" }],
      }),
      row({ eventId: "untrusted", rankingMode: "A", isPreMatch: false }),
      row({ eventId: "feature", rankingMode: "S", feature: "corners" }),
    ];

    const response = await GET();
    const body = await response.json() as {
      records: number;
      overall: { hits: number; misses: number; total: number };
      families: Array<{ family: string; hits: number; misses: number; total: number }>;
    };

    expect(response.status).toBe(200);
    expect(body.records).toBe(2);
    expect(body.overall).toMatchObject({ hits: 2, misses: 1, total: 3 });
    expect(body.families.find((family) => family.family === "Goals"))
      .toMatchObject({ hits: 2, misses: 1, total: 3 });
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
