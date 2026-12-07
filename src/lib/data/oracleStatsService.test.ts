import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceContext, SourceHandler } from "./sources/context";
import type { PartialTeamStats } from "./types";

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  payloads: {
    SportScore: {
      home: {
        goals: 2, xg: 1.3, xga: 0.7, goalsConceded: 1, corners: 7,
        avgCornersPerGame: 5.2, shots: 11, possession: 56, cleanSheet: false,
      },
      away: {
        goals: 1, xg: 0.9, xga: 1.3, goalsConceded: 2, corners: 4,
        avgCornersPerGame: 4.1, shots: 8, possession: 44, cleanSheet: false,
      },
    },
    Understat: {
      home: {
        goals: 20, xg: 1.8, xga: 1.5, goalsConceded: 10, corners: 99,
        avgCornersPerGame: 9.9, shots: 99, possession: 70, cleanSheet: true,
      },
      away: {
        goals: 10, xg: 1.1, xga: 1.8, goalsConceded: 20, corners: 88,
        avgCornersPerGame: 8.8, shots: 88, possession: 30, cleanSheet: true,
      },
    },
  } as Record<string, { home: PartialTeamStats; away: PartialTeamStats }>,
}));

vi.mock("./sources", () => {
  const makeHandler = (sourceName: "SportScore" | "Understat"): SourceHandler => ({
    name: sourceName,
    capabilities: [
      "goals", "xg", "xga", "goalsConceded", "corners", "avgCornersPerGame",
      "shots", "possession", "cleanSheet",
    ],
    available: () => true,
    fetch: async (_match, context: SourceContext) => {
      harness.calls.push(sourceName);
      const response = await context.http(`https://mock-provider.invalid/${sourceName}`);
      if (response.status !== "ok") return null;
      const payload = harness.payloads[sourceName];
      return {
        home: { ...payload.home },
        away: { ...payload.away },
      };
    },
  });

  const sportScore = makeHandler("SportScore");
  const understat = makeHandler("Understat");
  return {
    SOURCE_HANDLERS: { SportScore: sportScore, Understat: understat },
    REGISTERED_SOURCES: ["SportScore", "Understat"],
  };
});

import {
  canonicalIdentityForStatsQuery,
  fetchOracleStats,
  oracleOrchestrator,
  oracleSourcePriority,
  oracleStatsCacheKey,
  peekOracleStats,
  resetOracleStatsServiceForTests,
} from "./oracleStatsService";
import type { MatchStatsQuery } from "./types";

const QUERY: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:match-42",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "pre",
};

beforeEach(() => {
  resetOracleStatsServiceForTests();
  harness.calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"ok\":true}", { status: 200 })));
});

afterEach(() => {
  vi.restoreAllMocks();
  resetOracleStatsServiceForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("oracleStatsService production compatibility path", () => {
  it("maps fixture-local canonical identity and merges strict lifecycle with legacy fields", async () => {
    const askSpy = vi.spyOn(oracleOrchestrator, "ask");
    expect(canonicalIdentityForStatsQuery(QUERY)).toEqual({
      canonical_competition_id: "competition:eng-1",
      canonical_event_id: "event:eng-1:espn-match-42",
      canonical_home_team_id: "team:eng-1:arsenal",
      canonical_away_team_id: "team:eng-1:chelsea",
    });

    const result = await fetchOracleStats(QUERY, { global_deadline_ms: 500 });

    expect(askSpy).toHaveBeenCalledOnce();
    expect(result.stats?.home.xg).toBe(1.3);
    expect(result.stats?.away.xg).toBe(0.9);
    expect(result.stats?.home.xga).toBe(0.7);
    expect(result.stats?.home.goals).toBe(2);
    expect(result.stats?.home.goalsConceded).toBe(1);
    expect(result.stats?.home.avgCornersPerGame).toBe(5.2);
    expect(result.stats?.home.shots).toBe(11);
    expect(result.stats?.home.possession).toBe(56);
    expect(result.stats?.home.cleanSheet).toBe(false);
    expect(result.stats?.home.corners).toBeNull();
    expect(result.stats?.metadata.sources).toEqual(["SportScore"]);
    expect(result.fieldSources.home).toMatchObject({
      xg: "SportScore",
      xga: "SportScore",
      goals: "SportScore",
      goalsConceded: "SportScore",
      avgCornersPerGame: "SportScore",
      shots: "SportScore",
      cleanSheet: "SportScore",
    });
    expect(result.lifecycle.team_xG).toMatchObject({ status: "conflicting", metric: "team_xG" });
    expect(result.lifecycle.corner_average_per_game).toMatchObject({
      status: "conflicting",
      metric: "corner_average_per_game",
    });
    expect(result.lifecycle.raw_corner_count).toMatchObject({
      status: "exhausted",
      n_a_reason: "no-eligible-sources",
    });
    expect(result.attempts.map(({ source }) => source)).toEqual(["SportScore", "Understat"]);
    expect(result.attempts.find(({ source }) => source === "SportScore")?.fields).toBeGreaterThan(0);
    expect(result.attempts.find(({ source }) => source === "Understat")?.fields).toBe(0);
    expect(harness.calls.sort()).toEqual(["SportScore", "Understat"]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it("reorders historical priority without excluding sources and keeps cache reads isolated", async () => {
    const prioritized = await fetchOracleStats(QUERY, {
      priority: ["Understat"],
      global_deadline_ms: 500,
    });

    expect(oracleSourcePriority(["Understat"])).toEqual(["Understat", "SportScore"]);
    expect(prioritized.stats?.home.xg).toBe(1.8);
    expect(prioritized.stats?.home.shots).toBe(99);
    expect(prioritized.stats?.metadata.sources).toEqual(["Understat"]);
    expect(prioritized.cacheKey).toBe(oracleStatsCacheKey(QUERY, { priority: ["Understat"] }));
    expect(prioritized.cacheKey).not.toBe(oracleStatsCacheKey(QUERY));

    const requestsAfterFetch = vi.mocked(fetch).mock.calls.length;
    const cached = peekOracleStats(QUERY, { priority: ["Understat"] });
    expect(cached?.from_cache).toBe(true);
    expect(cached?.stats?.home.xg).toBe(1.8);
    expect(await fetchOracleStats(QUERY, { priority: ["Understat"] })).toMatchObject({ from_cache: true });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(requestsAfterFetch);

    if (cached?.stats) cached.stats.home.xg = 999;
    expect(peekOracleStats(QUERY, { priority: ["Understat"] })?.stats?.home.xg).toBe(1.8);
  });
});
