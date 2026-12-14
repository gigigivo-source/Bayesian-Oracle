import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  performanceRows: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db/schema", () => {
  const column = (table: string, name: string) => ({ table, name });
  return {
    performanceLog: {
      name: "performanceLog",
      isPreMatch: column("performanceLog", "isPreMatch"),
      feature: column("performanceLog", "feature"),
      rankingMode: column("performanceLog", "rankingMode"),
      forecastSnapshotId: column("performanceLog", "forecastSnapshotId"),
      createdAt: column("performanceLog", "createdAt"),
    },
    rankingForecastSnapshots: {
      name: "rankingForecastSnapshots",
      id: column("rankingForecastSnapshots", "id"),
    },
    savedSlips: { name: "savedSlips", createdAt: column("savedSlips", "createdAt") },
    dailyPicks: { name: "dailyPicks", createdAt: column("dailyPicks", "createdAt") },
  };
});

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  desc: (column: unknown) => ({ op: "desc", column }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
  inArray: (column: unknown, value: unknown[]) => ({ op: "inArray", column, value }),
  isNull: (column: unknown) => ({ op: "isNull", column }),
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
        where() { return query; },
        orderBy() { return query; },
        limit() {
          if (table !== "performanceLog") return Promise.resolve([]);
          const rows = mocks.performanceRows;
          return Promise.resolve(joinedSnapshot
            ? rows.map((performance) => ({ performance, snapshot: null }))
            : rows);
        },
      };
      return query;
    },
  },
}));

const { GET } = await import("./route");

function performanceRow(actualResultStatus: "verified" | "unverified") {
  return {
    id: 1,
    eventId: "event-1",
    matchLabel: "Arsenal vs Chelsea",
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    league: "Premier League",
    leagueSlug: "eng.1",
    competitionName: "Premier League",
    matchDate: "2026-12-12",
    homeScore: 0,
    awayScore: 0,
    actualResultStatus,
    actualResultSource: actualResultStatus === "verified" ? "espn-summary" : null,
    actualResultVerifiedAt: actualResultStatus === "verified" ? new Date("2026-12-12T15:00:00.000Z") : null,
    actualResultReason: null,
    totalPicks: 1,
    hits: 1,
    misses: 0,
    pending: 0,
    accuracy: 1,
    top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over 2.5", outcome: "HIT" }],
    lowConfidence: false,
    rankingMode: "A",
    isPreMatch: true,
    forecastSnapshotId: null,
    feature: null,
    market: null,
    selection: null,
    outcome: "win",
    hitRate: null,
    confidence: null,
    settledAt: null,
    createdAt: new Date("2026-12-12T12:00:00.000Z"),
  };
}

beforeEach(() => {
  mocks.performanceRows = [];
});

describe("GET /api/performance result-score provenance", () => {
  it("omits a legacy or unverified 0-0 from best-match and recent-match scores", async () => {
    mocks.performanceRows = [performanceRow("unverified")];

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.bestMatch.score).toBeNull();
    expect(body.bestMatch.actualResultStatus).toBe("unverified");
    expect(body.recentMatches[0]).toMatchObject({ homeScore: null, awayScore: null });
  });

  it("retains a provider-verified genuine 0-0 in the performance response", async () => {
    mocks.performanceRows = [performanceRow("verified")];

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.bestMatch.score).toBe("0-0");
    expect(body.recentMatches[0]).toMatchObject({ homeScore: 0, awayScore: 0 });
  });
});
