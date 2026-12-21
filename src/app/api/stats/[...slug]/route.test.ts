import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/apiAuth", () => ({
  requireAppAuth: vi.fn(() => null),
}));
vi.mock("@/app/api/cron/settle/ensureSettled", () => ({
  scheduleEnsureSettled: vi.fn(),
}));

import { resetOracleStatsServiceForTests } from "@/lib/data/oracleStatsService";
import { STRIKER_API_KEY_ENV_ALIASES } from "@/lib/data/sources/strikerApi";
import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import { GET } from "./route";

const API_FOOTBALL_RESPONSE = {
  response: [
    {
      team: { name: "Arsenal" },
      statistics: [
        { type: "Expected Goals (xG)", value: "1.42" },
        { type: "Expected Goals Against (xGA)", value: "0.91" },
        { type: "Goals", value: "2" },
        { type: "Corner Kicks", value: "6" },
      ],
    },
    {
      team: { name: "Chelsea" },
      statistics: [
        { type: "Expected Goals (xG)", value: "0.87" },
        { type: "Expected Goals Against (xGA)", value: "1.42" },
        { type: "Goals", value: "1" },
        { type: "Corner Kicks", value: "3" },
      ],
    },
  ],
};

function request(source?: string): Request {
  const url = new URL(
    "http://localhost/api/stats/eng.1/apif:88001" +
      "?home=Arsenal&away=Chelsea&date=2026-08-21T19%3A00%3A00Z&state=post",
  );
  if (source) url.searchParams.set("source", source);
  return new Request(url);
}

async function getStats(req = request()): Promise<Response> {
  return GET(req, { params: Promise.resolve({ slug: ["eng.1", "apif:88001"] }) });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-21T20:15:00.000Z"));
  resetOracleStatsServiceForTests();
  for (const name of [
    "API_FOOTBALL_KEY",
    "FOOTBALL_API_KEY",
    "BZOOIRO_KEY",
    "DATAFCC_ENDPOINT",
    "HIGHLIGHTLY_KEY",
    ...STRIKER_API_KEY_ENV_ALIASES,
    "PITCH_API_KEY",
  ]) vi.stubEnv(name, "");
  vi.stubEnv("API_FOOTBALL_KEY", "mock-api-key");

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/fixtures/statistics?fixture=88001")) {
      return new Response(JSON.stringify(API_FOOTBALL_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // Every provider boundary is mocked. Non-API-Football sources see a clean
    // no-data response; no test request can reach the public network.
    return new Response("{}", {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }));
});

afterEach(() => {
  resetOracleStatsServiceForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("GET /api/stats/{leagueSlug}/{eventId} — Universal Ask integration", () => {
  it("runs the registered adapters, returns canonical lifecycle and legacy stats, then serves the cache", async () => {
    const first = await getStats();
    const firstBody = await first.json() as {
      cacheKey: string;
      fromCache: boolean;
      stats: { home: { xg: number | null; xga: number | null; goals: number | null; corners: number | null }; away: { xg: number | null } };
      attempts: Array<{ source: string; status: string; fields: number }>;
      lifecycle: Record<string, { status: string }>;
      requestedFields: string[];
      sourcePriority: string[];
      version: number;
      initialDeadlineExpired: boolean;
    };

    expect(first.status).toBe(200);
    expect(firstBody.cacheKey).toBe(
      "stats:eng.1:apif:88001:post:asof:2026-08-21T19%3A00%3A00Z:" +
        "team:eng-1:arsenal:team:eng-1:chelsea",
    );
    expect(firstBody.fromCache).toBe(false);
    expect(firstBody.stats.home).toMatchObject({ xg: 1.42, xga: 0.91, goals: 2, corners: 6 });
    expect(firstBody.stats.away.xg).toBe(0.87);
    expect(firstBody.lifecycle.team_xG).toMatchObject({ status: "observed" });
    expect(firstBody.lifecycle.raw_corner_count).toMatchObject({ status: "observed" });
    expect(firstBody.requestedFields).toEqual([
      "team_xG",
      "team_xGA",
      "goals_scored",
      "goals_conceded",
      "corner_average_per_game",
      "raw_corner_count",
    ]);
    expect(firstBody.version).toBe(2);
    expect(firstBody.initialDeadlineExpired).toBe(false);
    expect(firstBody.sourcePriority).toHaveLength(14);
    expect(firstBody.attempts.find(({ source }) => source === "API-Football")).toMatchObject({
      status: "ok",
    });

    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/fixtures/statistics?fixture=88001"))).toBe(true);

    const callCountAfterFetch = fetchMock.mock.calls.length;
    const second = await getStats();
    const secondBody = await second.json() as { fromCache: boolean; stats: { home: { xg: number | null } } };
    expect(secondBody.fromCache).toBe(true);
    expect(secondBody.stats.home.xg).toBe(1.42);
    expect(fetchMock).toHaveBeenCalledTimes(callCountAfterFetch);
  });

  it("uses a source hint for cache identity, lookup order, and readiness priority without excluding other providers", async () => {
    const response = await getStats(request("Understat"));
    const body = await response.json() as {
      cacheKey: string;
      stats: { home: { xg: number | null } };
      sourcePriority: string[];
      sourceReadiness: Array<{ source: string; priority: number }>;
    };

    expect(response.status).toBe(200);
    expect(body.cacheKey).toBe(
      "stats:eng.1:apif:88001:post:asof:2026-08-21T19%3A00%3A00Z:" +
        "team:eng-1:arsenal:team:eng-1:chelsea:priority:" +
        "Understat,SportScore,API-Football,Bzzoiro,ESPN,StatsBomb,datafc," +
        "worldcup2026,OpenLigaDB,Highlightly,StrikerAPI,PitchAPI," +
        "GitHubDatasets,Football-Data.org",
    );
    expect(body.sourcePriority[0]).toBe("Understat");
    expect(body.sourceReadiness[0]).toMatchObject({ source: "Understat", priority: 0 });
    expect(body.sourceReadiness).toHaveLength(14);
    // A priority hint reorders the full source chain; API-Football remains eligible.
    expect(body.stats.home.xg).toBe(1.42);
  });
});

describe("settle-on-arrival", () => {
  it("schedules an idempotent settle for post-match stats requests", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();

    await getStats();

    expect(scheduleEnsureSettled).toHaveBeenCalledWith("apif:88001");
  });

  it("does not schedule settlement for non-post stats requests", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();

    // No state param and no home/away → capability-matrix response, no network.
    await GET(
      new Request("http://localhost/api/stats/eng.1/apif:88001"),
      { params: Promise.resolve({ slug: ["eng.1", "apif:88001"] }) },
    );

    expect(scheduleEnsureSettled).not.toHaveBeenCalled();
  });
});
