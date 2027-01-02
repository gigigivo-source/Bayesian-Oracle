import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticObservations,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
} from "../diagnosticReadOnly";

const mocks = vi.hoisted(() => ({
  fetchOracleStats: vi.fn(),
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
}));
vi.mock("./dataMesh", () => ({ getCachedMeshProfileWithStatus: mocks.getCachedMeshProfileWithStatus }));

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

  it("does not force provider calls during an ordinary ranking request", async () => {
    await loadRealEngineInputs(fixture);

    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, false, expect.any(AbortSignal),
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(expect.any(Object), {});
  });

  it("passes read-only through profile and canonical stats loaders", async () => {
    await loadRealEngineInputs(fixture, undefined, { readOnly: true });

    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Crystal Palace", "eng.1", undefined, false, expect.any(AbortSignal), { readOnly: true },
    );
    expect(mocks.getCachedMeshProfileWithStatus).toHaveBeenCalledWith(
      "Manchester United", "eng.1", undefined, false, expect.any(AbortSignal), { readOnly: true },
    );
    expect(mocks.fetchOracleStats).toHaveBeenCalledWith(expect.any(Object), { readOnly: true });
  });

  it("allows a bounded pre-match history source to finish beyond the old 4s cutoff", async () => {
    vi.useFakeTimers();
    mocks.fetchOracleStats.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(exhaustedResult()), 10_000);
    }));

    try {
      const pending = loadRealEngineInputs(fixture);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result.statsLookup.status).toBe("exhausted");
      expect(result.statsLookup.reason).toBe(
        "All eligible canonical-stat source attempts completed; no usable canonical stats were returned.",
      );
      expect(result.statsLookup.reason).not.toContain("response budget");
    } finally {
      vi.useRealTimers();
    }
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

  it("lets a multi-request ESPN profile walk finish within its aggregate budget", async () => {
    vi.useFakeTimers();
    mocks.getCachedMeshProfileWithStatus.mockImplementation(
      () => new Promise((resolve) => {
        setTimeout(() => resolve({
          profile: {
            teamId: "espn-team-id",
            samples: 1,
            shots: { mean: 12, std: 0, n: 1 },
            providers: ["ESPN Boxscore"],
            fieldSources: { shots: ["ESPN Boxscore"] },
          },
          status: "available",
          reason: null,
          failedProviders: [],
        }), 20_000);
      }),
    );

    try {
      const load = loadRealEngineInputs(fixture);
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await load;

      expect(result.teamProfileLookup).toMatchObject({
        status: "complete",
        teams: { home: "available", away: "available" },
        totalShots: { home: "available", away: "available" },
      });
      expect(result.profiles?.home?.fieldSources?.shots).toEqual(["ESPN Boxscore"]);
    } finally {
      vi.useRealTimers();
    }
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
      await vi.advanceTimersByTimeAsync(25_000);
      const result = await load;

      expect(result.profiles).toBeUndefined();
      expect(result.teamProfileLookup).toMatchObject({
        status: "deferred",
        teams: { home: "deferred", away: "deferred" },
      });
      expect(result.teamProfileLookup.reason).toContain("25000 ms response budget");
      expect(result.statsLookup.status).toBe("exhausted");
      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds diagnostic settle time and records stalled provider work", async () => {
    vi.useFakeTimers();
    mocks.getCachedMeshProfileWithStatus.mockImplementation(() => new Promise(() => undefined));
    let observations: ReturnType<typeof diagnosticObservations> = [];
    try {
      const pending = runDiagnosticReadOnly("live", async () => {
        const loaded = await loadRealEngineInputs(fixture);
        observations = [...diagnosticObservations()];
        return loaded;
      }, { databaseClient: {} as PoolClient });
      // Advance the ordinary profile budget and the diagnostic settle grace.
      await vi.advanceTimersByTimeAsync(30_000);
      const loaded = await pending;
      expect(loaded.teamProfileLookup.status).toBe("deferred");
      expect(observations.some((observation) =>
        observation.kind === "diagnostic.background" && observation.data.label === "team-profiles"
      )).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears diagnostic pending when stalled profile work later settles", async () => {
    vi.useFakeTimers();
    const completions: Array<() => void> = [];
    mocks.getCachedMeshProfileWithStatus.mockImplementation(() => new Promise((resolve) => {
      completions.push(() => resolve({
        profile: null,
        status: "exhausted",
        reason: null,
        failedProviders: [],
      }));
    }));

    try {
      await runDiagnosticReadOnly("live", async () => {
        const loadedPromise = loadRealEngineInputs(fixture);
        await vi.advanceTimersByTimeAsync(30_000);
        const loaded = await loadedPromise;
        expect(countPendingDiagnosticBackgroundWork()).toBe(1);
        expect(completions).toHaveLength(2);

        completions.forEach((complete) => complete());
        const drained = waitForDiagnosticBackgroundWork(100);
        await vi.advanceTimersByTimeAsync(100);
        await expect(drained).resolves.toBe(true);
        expect(countPendingDiagnosticBackgroundWork()).toBe(0);
        expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
          kind: "diagnostic.background",
          data: expect.objectContaining({ label: "team-profiles", status: "settled" }),
        }));
        return loaded;
      }, { databaseClient: {} as PoolClient });
    } finally {
      vi.useRealTimers();
    }
  });
});
