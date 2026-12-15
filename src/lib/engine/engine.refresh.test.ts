import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchOracleStats: vi.fn(),
  getCachedMeshProfile: vi.fn(),
}));

vi.mock("@/db", () => ({ db: {}, pool: {} }));
vi.mock("../data/oracleStatsService", () => ({
  ORACLE_TEAM_METRIC_FIELDS: [
    "team_xG",
    "team_xGA",
    "goals_scored",
    "goals_conceded",
    "corner_average_per_game",
    "raw_corner_count",
  ],
  fetchOracleStats: mocks.fetchOracleStats,
}));
vi.mock("./dataMesh", () => ({ getCachedMeshProfile: mocks.getCachedMeshProfile }));

import { loadRealEngineInputs } from "./engine";
import type { FixtureLite } from "../espn";

const fixture = {
  id: "refresh-event",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: "2026-12-20T15:00:00Z",
  state: "pre",
  home: { name: "Crystal Palace" },
  away: { name: "Manchester United" },
} as unknown as FixtureLite;

function exhaustedResult() {
  const fields = [
    "team_xG",
    "team_xGA",
    "goals_scored",
    "goals_conceded",
    "corner_average_per_game",
    "raw_corner_count",
  ];
  return {
    stats: null,
    attempts: [],
    from_cache: false,
    lifecycle: Object.fromEntries(fields.map((field) => [field, {
      status: "exhausted",
      n_a_reason: "provider returned no value",
      observations: [],
    }])),
  };
}

beforeEach(() => {
  mocks.fetchOracleStats.mockReset().mockResolvedValue(exhaustedResult());
  mocks.getCachedMeshProfile.mockReset().mockResolvedValue(null);
});

describe("loadRealEngineInputs — explicit provider refresh", () => {
  it("bypasses both team-profile caches and the canonical stats result cache", async () => {
    await loadRealEngineInputs(fixture, undefined, { forceRefresh: true });

    expect(mocks.getCachedMeshProfile).toHaveBeenCalledTimes(2);
    expect(mocks.getCachedMeshProfile).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, true, expect.any(AbortSignal),
    );
    expect(mocks.getCachedMeshProfile).toHaveBeenCalledWith(
      "Manchester United", "eng.1", undefined, true, expect.any(AbortSignal),
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: "refresh-event", homeTeam: "Crystal Palace", awayTeam: "Manchester United" }),
      { force: true },
    );
  });

  it("does not force provider calls during an ordinary ranking request", async () => {
    await loadRealEngineInputs(fixture);

    expect(mocks.getCachedMeshProfile).toHaveBeenCalledTimes(2);
    expect(mocks.getCachedMeshProfile).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, false, expect.any(AbortSignal),
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(expect.any(Object), {});
  });

  it("marks profile total shots available only with exact field-level provider attribution", async () => {
    mocks.getCachedMeshProfile
      .mockResolvedValueOnce({
        teamId: "home-id",
        samples: 5,
        shots: { mean: 12, std: 2, n: 5 },
        providers: ["ESPN Boxscore"],
        fieldSources: { shots: ["ESPN Boxscore"] },
      })
      .mockResolvedValueOnce(null);

    const result = await loadRealEngineInputs(fixture);

    expect(result.teamProfileLookup.totalShots).toEqual({ home: "available", away: "exhausted" });
    expect(result.teamProfileLookup.teams).toEqual({ home: "available", away: "exhausted" });
  });

  it("returns within the profile budget, cancels outstanding provider calls, and reports pending teams", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    mocks.getCachedMeshProfile.mockImplementation(
      (_team: string, _league: string, _before: string | undefined, _refresh: boolean, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise(() => undefined);
      },
    );

    try {
      const load = loadRealEngineInputs(fixture);
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await load;

      expect(result.profiles).toBeUndefined();
      expect(result.teamProfileLookup).toMatchObject({
        status: "deferred",
        teams: { home: "deferred", away: "deferred" },
      });
      expect(result.teamProfileLookup.reason).toContain("3000 ms response budget");
      expect(result.statsLookup.status).toBe("exhausted");
      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
