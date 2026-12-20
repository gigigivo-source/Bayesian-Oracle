import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rowsByTable: new Map<string, unknown[]>(),
  whereCalls: [] as Array<{ table: string; condition: unknown }>,
}));

vi.mock("@/db/schema", () => {
  const column = (table: string, name: string) => ({ table, name });
  return {
    performanceLog: {
      name: "performanceLog",
      matchDate: column("performanceLog", "matchDate"),
      feature: column("performanceLog", "feature"),
      isPreMatch: column("performanceLog", "isPreMatch"),
      rankingMode: column("performanceLog", "rankingMode"),
      forecastSnapshotId: column("performanceLog", "forecastSnapshotId"),
    },
    rankingForecastSnapshots: {
      name: "rankingForecastSnapshots",
      id: column("rankingForecastSnapshots", "id"),
    },
    valueBetLog: {
      name: "valueBetLog",
      matchDate: column("valueBetLog", "matchDate"),
      isPreMatch: column("valueBetLog", "isPreMatch"),
      rankingMode: column("valueBetLog", "rankingMode"),
    },
    savedSlips: {
      name: "savedSlips",
      createdAt: column("savedSlips", "createdAt"),
      isPreMatch: column("savedSlips", "isPreMatch"),
      rankingMode: column("savedSlips", "rankingMode"),
    },
  };
});

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  gte: (column: unknown, value: unknown) => ({ op: "gte", column, value }),
  lte: (column: unknown, value: unknown) => ({ op: "lte", column, value }),
  isNull: (column: unknown) => ({ op: "isNull", column }),
  inArray: (column: unknown, value: unknown[]) => ({ op: "inArray", column, value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: "sql",
    text: strings.join("?"),
    values,
  }),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => {
      let table = "";
      let joinedSnapshot = false;
      const query = {
        from(value: { name: string }) {
          table = value.name;
          return query;
        },
        leftJoin() {
          joinedSnapshot = true;
          return query;
        },
        where(condition: unknown) {
          mocks.whereCalls.push({ table, condition });
          return query;
        },
        limit() {
          const rows = mocks.rowsByTable.get(table) ?? [];
          return Promise.resolve(joinedSnapshot
            ? rows.map((performance) => ({ performance, snapshot: null }))
            : rows);
        },
      };
      return query;
    },
    execute: async () => ({ rows: [] }),
  },
}));

vi.mock("@/app/api/cron/settle/ensureSettled", () => ({
  scheduleEnsureSettled: vi.fn(),
}));

const { scheduleEnsureSettled } = await import("@/app/api/cron/settle/ensureSettled");
const { GET } = await import("./route");

function containsCondition(value: unknown, predicate: (item: Record<string, unknown>) => boolean): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (predicate(record)) return true;
  return Array.isArray(record.conditions) &&
    record.conditions.some((child) => containsCondition(child, predicate));
}

function performanceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    eventId: "event-1",
    matchLabel: "Arsenal vs Chelsea",
    league: "Premier League",
    leagueSlug: "eng.1",
    competitionName: "Premier League",
    matchDate: "2026-12-10",
    rankingMode: "A",
    isPreMatch: true,
    feature: null,
    lowConfidence: false,
    top10Detail: [{
      name: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      outcome: "HIT",
      family: "Goals",
      hitRate: 0.8,
    }],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.whereCalls.length = 0;
  mocks.rowsByTable.clear();
});

describe("GET /api/performance/modes", () => {
  it("queries only pre-match, feature-less performance rows and defaults to ranked picks", async () => {
    mocks.rowsByTable.set("performanceLog", [
      performanceRow(),
      performanceRow({ id: 2, eventId: "event-2", rankingMode: "B", isPreMatch: false }),
      performanceRow({
        id: 3,
        eventId: "event-3",
        rankingMode: "S",
        feature: "corners",
        isPreMatch: true,
      }),
      performanceRow({ id: 4, eventId: "event-4", rankingMode: "Z" }),
      performanceRow({ id: 5, eventId: "event-e", rankingMode: "E" }),
    ]);
    mocks.rowsByTable.set("valueBetLog", []);
    mocks.rowsByTable.set("savedSlips", []);

    const response = await GET(new Request(
      "https://app.test/api/performance/modes?from=2026-12-01&refresh=true",
    ));
    const body = await response.json() as {
      filters: { source: string };
      modes: Array<{ mode: string; betsTotal: number }>;
    };

    expect(response.status).toBe(200);
    expect(body.filters.source).toBe("pick");
    expect(body.modes.find((mode) => mode.mode === "A")?.betsTotal).toBe(1);
    expect(body.modes.find((mode) => mode.mode === "B")?.betsTotal).toBe(0);
    expect(body.modes.find((mode) => mode.mode === "E")?.betsTotal).toBe(1);

    const performanceWhere = mocks.whereCalls.find((call) => call.table === "performanceLog");
    expect(performanceWhere).toBeDefined();
    expect(containsCondition(performanceWhere?.condition, (item) => item.op === "isNull")).toBe(true);
    expect(containsCondition(
      performanceWhere?.condition,
      (item) => item.op === "eq" &&
        (item.column as { name?: string })?.name === "isPreMatch" &&
        item.value === true,
    )).toBe(true);
    expect(containsCondition(
      performanceWhere?.condition,
      (item) => item.op === "isNull" &&
        (item.column as { name?: string })?.name === "feature",
    )).toBe(true);
    expect(containsCondition(
      performanceWhere?.condition,
      (item) => item.op === "inArray" &&
        (item.column as { name?: string })?.name === "rankingMode" &&
        Array.isArray(item.value) && item.value.join(",") === "A,B,C,D,E",
    )).toBe(true);

    for (const table of ["valueBetLog", "savedSlips"]) {
      const where = mocks.whereCalls.find((call) => call.table === table);
      expect(where).toBeDefined();
      expect(containsCondition(where?.condition, (item) =>
        item.op === "eq" &&
        (item.column as { name?: string })?.name === "isPreMatch" &&
        item.value === true,
      )).toBe(true);
      expect(containsCondition(where?.condition, (item) =>
        item.op === "inArray" &&
        (item.column as { name?: string })?.name === "rankingMode" &&
        Array.isArray(item.value) && item.value.join(",") === "A,B,C,D,E",
      )).toBe(true);
    }
  });

  it("rejects an unknown requested ranking mode instead of returning all modes", async () => {
    const response = await GET(new Request("https://app.test/api/performance/modes?mode=Z"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: "Unknown ranking mode." });
  });

  it("keeps match-level counts inside the same date, league, result, and product filters", async () => {
    const tenWins = Array.from({ length: 10 }, (_, index) => ({
      name: `Total Goals O/U ${index + 1}.5`,
      selection: "Over",
      outcome: "HIT",
      family: "Goals",
      hitRate: 0.8,
    }));
    mocks.rowsByTable.set("performanceLog", [
      performanceRow({ top10Detail: tenWins }),
      performanceRow({
        id: 5,
        eventId: "future-event",
        matchDate: "2026-12-11",
        top10Detail: tenWins,
      }),
      performanceRow({
        id: 6,
        eventId: "other-league-event",
        matchDate: "2026-12-04",
        league: "La Liga",
        competitionName: "La Liga",
        top10Detail: tenWins,
      }),
    ]);
    mocks.rowsByTable.set("valueBetLog", []);
    mocks.rowsByTable.set("savedSlips", []);

    const response = await GET(new Request(
      "https://app.test/api/performance/modes?from=2026-12-01&to=2026-12-10&league=Premier%20League&result=WIN&source=pick&refresh=true",
    ));
    const body = await response.json() as {
      modes: Array<{
        mode: string;
        summary: { matchesTracked: number; tenOfTenHits: number };
      }>;
    };

    const reportA = body.modes.find((mode) => mode.mode === "A")!;
    expect(reportA.summary).toMatchObject({ matchesTracked: 1, tenOfTenHits: 1 });

    const performanceWhere = mocks.whereCalls.find((call) => call.table === "performanceLog");
    expect(containsCondition(
      performanceWhere?.condition,
      (item) => item.op === "lte" &&
        (item.column as { name?: string })?.name === "matchDate" &&
        item.value === "2026-12-10",
    )).toBe(true);
  });

  it("schedules settle-on-arrival for the pending rows this load displays", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();
    mocks.rowsByTable.set("performanceLog", [
      performanceRow({ pending: 3 }),
      performanceRow({ id: 2, eventId: "event-2", rankingMode: "B", pending: 0 }),
      performanceRow({ id: 6, eventId: "event-6", rankingMode: "C", pending: 2 }),
    ]);
    mocks.rowsByTable.set("valueBetLog", []);
    mocks.rowsByTable.set("savedSlips", []);

    const response = await GET(new Request(
      "https://app.test/api/performance/modes?from=2026-12-01&refresh=true",
    ));

    expect(response.status).toBe(200);
    expect(scheduleEnsureSettled).toHaveBeenCalledWith(["event-1", "event-6"]);
  });

  it("schedules nothing when every displayed row is already settled", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();
    mocks.rowsByTable.set("performanceLog", [performanceRow({ pending: 0 })]);
    mocks.rowsByTable.set("valueBetLog", []);
    mocks.rowsByTable.set("savedSlips", []);

    const response = await GET(new Request(
      "https://app.test/api/performance/modes?from=2026-12-01&refresh=true",
    ));

    expect(response.status).toBe(200);
    expect(scheduleEnsureSettled).not.toHaveBeenCalled();
  });
});
