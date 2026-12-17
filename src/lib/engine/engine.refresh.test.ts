import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchOracleStats: vi.fn(),
  peekOracleStats: vi.fn(),
  getCachedMeshProfileWithStatus: vi.fn(),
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
  peekOracleStats: mocks.peekOracleStats,
}));
vi.mock("./dataMesh", () => ({ getCachedMeshProfileWithStatus: mocks.getCachedMeshProfileWithStatus }));

import { loadRealEngineInputs, runEngineFromRealWithProfiles } from "./engine";
import { emptyCanonicalMatchStats } from "../data/types";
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

function sourcedCachedResult() {
  const stats = emptyCanonicalMatchStats({
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date,
    state: fixture.state,
  });
  stats.home.xg = 1.43;
  stats.away.xg = 0.96;
  stats.home.xga = 1.17;
  stats.away.xga = 1.42;
  stats.home.goals = 1.6;
  stats.away.goals = 1.1;
  stats.metadata.source = "Cached Stats Provider";
  stats.metadata.sources = ["Cached Stats Provider"];
  stats.metadata.fieldSources = {
    home: { xg: "Cached Stats Provider", xga: "Cached Stats Provider", goals: "Cached Stats Provider" },
    away: { xg: "Cached Stats Provider", xga: "Cached Stats Provider", goals: "Cached Stats Provider" },
  };
  stats.metadata.fieldMeasurementBasis = {
    home: { xg: "rolling_average", xga: "rolling_average" },
    away: { xg: "rolling_average", xga: "rolling_average" },
  };
  const lifecycle = exhaustedResult().lifecycle as Record<string, { status: string; observations: unknown[]; n_a_reason?: string }>;
  lifecycle.team_xG = { status: "observed", observations: [] };
  lifecycle.team_xGA = { status: "observed", observations: [] };
  lifecycle.goals_scored = { status: "observed", observations: [] };
  return {
    stats,
    cacheKey: "cached-event",
    attempts: [{ source: "Cached Stats Provider", status: "success", fields: 4 }],
    fieldSources: stats.metadata.fieldSources,
    lifecycle,
    requested_fields: ["team_xG", "team_xGA", "goals_scored", "goals_conceded", "corner_average_per_game", "raw_corner_count"],
    version: 2,
    initial_deadline_expired: false,
    from_cache: true,
  };
}

beforeEach(() => {
  mocks.fetchOracleStats.mockReset().mockResolvedValue(exhaustedResult());
  mocks.peekOracleStats.mockReset().mockReturnValue(null);
  mocks.getCachedMeshProfileWithStatus.mockReset().mockResolvedValue({
    profile: null,
    status: "exhausted",
    reason: "Eligible profile providers completed without source-backed data.",
    failedProviders: [],
  });
});

describe("loadRealEngineInputs — explicit provider refresh", () => {
  it("bypasses both team-profile caches and the canonical stats result cache", async () => {
    await loadRealEngineInputs(fixture, undefined, { forceRefresh: true });

    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, true, expect.any(AbortSignal),
    );
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Manchester United", "eng.1", undefined, true, expect.any(AbortSignal),
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: "refresh-event", homeTeam: "Crystal Palace", awayTeam: "Manchester United" }),
      { force: true },
    );
  });

  it("uses a still-fresh cached source snapshot when Refresh All exceeds its budget", async () => {
    vi.useFakeTimers();
    const cached = sourcedCachedResult();
    mocks.peekOracleStats.mockReturnValue(cached);
    mocks.fetchOracleStats.mockReturnValue(new Promise(() => undefined));

    try {
      const loading = loadRealEngineInputs(fixture, undefined, { forceRefresh: true });
      await vi.advanceTimersByTimeAsync(4_000);
      const inputs = await loading;

      expect(inputs.stats).toBe(cached.stats);
      expect(inputs.statsLookup).toMatchObject({
        status: "deferred",
        fromCache: true,
        fallbackFromCache: true,
      });
      expect(inputs.statsLookup.reason).toContain("not fresh results from this refresh");
      expect(inputs.statsLookup.fieldLifecycle).toBe(cached.lifecycle);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the cached snapshot after a completed refresh returns no source data without relabeling exhaustion", async () => {
    const cached = sourcedCachedResult();
    mocks.peekOracleStats.mockReturnValue(cached);
    mocks.fetchOracleStats.mockResolvedValue(exhaustedResult());

    const inputs = await loadRealEngineInputs(fixture, undefined, { forceRefresh: true });

    expect(inputs.stats).toBe(cached.stats);
    expect(inputs.statsLookup).toMatchObject({
      status: "exhausted",
      fromCache: true,
      fallbackFromCache: true,
    });
    expect(inputs.statsLookup.fieldStatuses.team_xGA).toBe("exhausted");
    expect(inputs.statsLookup.reason).toContain("All eligible canonical-stat source attempts completed");
    expect(inputs.statsLookup.reason).toContain("not fresh results from this refresh");
  });

  it("rejects a cached canonical snapshot with placeholder source attribution", async () => {
    const cached = sourcedCachedResult();
    cached.stats.metadata.source = "unknown";
    cached.stats.metadata.sources = ["unknown"];
    cached.stats.metadata.fieldSources = { home: {}, away: {} };
    mocks.peekOracleStats.mockReturnValue(cached);
    mocks.fetchOracleStats.mockResolvedValue(exhaustedResult());

    const inputs = await loadRealEngineInputs(fixture, undefined, { forceRefresh: true });

    expect(inputs.stats).toBeNull();
    expect(inputs.statsLookup.fallbackFromCache).toBeUndefined();
  });

  it("uses a cached source snapshot when the Refresh All orchestrator fails", async () => {
    const cached = sourcedCachedResult();
    mocks.peekOracleStats.mockReturnValue(cached);
    mocks.fetchOracleStats.mockRejectedValue(new Error("provider orchestration failed"));

    const inputs = await loadRealEngineInputs(fixture, undefined, { forceRefresh: true });

    expect(inputs.stats).toBe(cached.stats);
    expect(inputs.statsLookup).toMatchObject({ status: "deferred", fallbackFromCache: true });
    expect(inputs.statsLookup.reason).toContain("orchestration failed");
  });

  it("keeps cached values and markets visible as provisional while Refresh All is pending", async () => {
    vi.useFakeTimers();
    const cached = sourcedCachedResult();
    mocks.peekOracleStats.mockReturnValue(cached);
    mocks.fetchOracleStats.mockReturnValue(new Promise(() => undefined));

    try {
      const loading = loadRealEngineInputs(fixture, undefined, { forceRefresh: true });
      await vi.advanceTimersByTimeAsync(4_000);
      const inputs = await loading;
      const prediction = await runEngineFromRealWithProfiles(
        fixture, null, null, "B", undefined, inputs,
      );

      expect(prediction.deepStats?.provenance).toMatchObject({
        hasUsableEvidence: true,
        status: "qualified",
        statsLookup: { status: "deferred", fallbackFromCache: true },
      });
      expect(prediction.deepStats?.homeXga).toBe(1.17);
      expect(prediction.deepStats?.awayXga).toBe(1.42);
      expect(prediction.markets.length).toBeGreaterThan(0);
      expect(prediction.totalMarkets).toBe(prediction.markets.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not use the cached fallback during an ordinary ranking request", async () => {
    const cached = sourcedCachedResult();
    mocks.peekOracleStats.mockReturnValue(cached);

    const inputs = await loadRealEngineInputs(fixture);

    expect(inputs.stats).toBeNull();
    expect(mocks.peekOracleStats).not.toHaveBeenCalled();
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, false, expect.any(AbortSignal),
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(expect.any(Object), {});
  });

  it("marks profile total shots available only with exact field-level provider attribution", async () => {
    mocks.getCachedMeshProfileWithStatus
      .mockResolvedValueOnce({
        profile: {
          teamId: "home-id",
          samples: 5,
          shots: { mean: 12, std: 2, n: 5 },
          providers: ["ESPN Boxscore"],
          fieldSources: { shots: ["ESPN Boxscore"] },
        },
        status: "available",
        reason: null,
        failedProviders: [],
      })
      .mockResolvedValueOnce({
        profile: null,
        status: "exhausted",
        reason: "Eligible profile providers completed without source-backed data.",
        failedProviders: [],
      });

    const result = await loadRealEngineInputs(fixture);

    expect(result.teamProfileLookup.totalShots).toEqual({ home: "available", away: "exhausted" });
    expect(result.teamProfileLookup.teams).toEqual({ home: "available", away: "exhausted" });
  });

  it("preserves a soft-failed profile provider as deferred rather than exhausted", async () => {
    mocks.getCachedMeshProfileWithStatus
      .mockResolvedValueOnce({
        profile: null,
        status: "deferred",
        reason: "ESPN profile request failed; source exhaustion could not be verified.",
        failedProviders: ["ESPN"],
      })
      .mockResolvedValueOnce({
        profile: null,
        status: "exhausted",
        reason: "Eligible profile providers completed without source-backed data.",
        failedProviders: [],
      });

    const result = await loadRealEngineInputs(fixture);

    expect(result.teamProfileLookup.status).toBe("deferred");
    expect(result.teamProfileLookup.teams).toEqual({ home: "deferred", away: "exhausted" });
    expect(result.teamProfileLookup.totalShots).toEqual({ home: "deferred", away: "exhausted" });
    expect(result.teamProfileLookup.reason).toContain("ESPN profile request failed");
  });

  it("keeps total shots deferred when a partial profile hides a failed provider response", async () => {
    mocks.getCachedMeshProfileWithStatus
      .mockResolvedValueOnce({
        profile: {
          teamId: "home-id",
          samples: 1,
          shots: { mean: 0, std: 0, n: 0 },
          corners: { mean: 5, std: 0, n: 1 },
          providers: ["ESPN Boxscore"],
          fieldSources: { corners: ["ESPN Boxscore"] },
        },
        status: "available",
        reason: "ESPN Core failed; some profile fields may be incomplete.",
        failedProviders: ["ESPN Core"],
      })
      .mockResolvedValueOnce({
        profile: null,
        status: "exhausted",
        reason: "Eligible profile providers completed without source-backed data.",
        failedProviders: [],
      });

    const result = await loadRealEngineInputs(fixture);

    expect(result.teamProfileLookup.teams).toEqual({ home: "available", away: "exhausted" });
    expect(result.teamProfileLookup.totalShots).toEqual({ home: "deferred", away: "exhausted" });
    expect(result.teamProfileLookup.status).toBe("deferred");
    expect(result.teamProfileLookup.reason).toContain("ESPN Core failed");
  });

  it("returns within the profile budget, cancels outstanding provider calls, and reports pending teams", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    mocks.getCachedMeshProfileWithStatus.mockImplementation(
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
