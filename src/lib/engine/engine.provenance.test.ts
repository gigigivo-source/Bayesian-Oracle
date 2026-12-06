import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeshProfile } from "./dataMesh";
import type { FixtureLite } from "../espn";
import type { StatsFetchResult } from "../data/aggregator";
import { emptyCanonicalMatchStats } from "../data/types";

const meshProfiles = vi.hoisted(() => ({
  fetch: vi.fn(async (_team: string, _league: string, _beforeDate?: string): Promise<unknown> => null),
}));

vi.mock("@/db", () => ({ db: {}, pool: {} }));
vi.mock("./dataMesh", () => ({ getCachedMeshProfile: meshProfiles.fetch }));

import { getCachedMeshProfile } from "./dataMesh";
import { statsAggregator } from "../data/aggregator";
import { runEngineFromRealWithProfiles } from "./engine";

const fixture = (): FixtureLite => {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "HOM" : "AWY",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "profile-coverage-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-09-19T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Home FC"),
    away: team("away", "Away FC"),
    neutralSite: false,
  };
};

const distribution = (mean: number) => ({ mean, std: 0, n: 4 });
const noDistribution = { mean: null, std: null, n: 0 };

function profile(
  teamId: string,
  overrides: Partial<MeshProfile> = {},
): MeshProfile {
  return {
    teamId,
    samples: 4,
    shots: distribution(12),
    sot: distribution(4),
    corners: distribution(5),
    cards: distribution(1),
    fouls: distribution(10),
    offsides: distribution(1),
    saves: distribution(3),
    possession: distribution(50),
    passes: distribution(0), // observed zero still counts as covered data
    passAccuracy: distribution(80),
    crosses: distribution(15),
    longBalls: distribution(40),
    tackles: distribution(12),
    clearances: distribution(20),
    interceptions: distribution(7),
    blockedShots: distribution(2),
    providers: ["ESPN Boxscore"],
    providerCount: 1,
    ...overrides,
  };
}

function tracedStats(fx: FixtureLite, source = "SportScore"): StatsFetchResult {
  const stats = emptyCanonicalMatchStats({
    leagueSlug: fx.leagueSlug,
    eventId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    date: fx.date,
  });
  stats.home.xg = 1.2;
  stats.away.xg = 0.8;
  stats.metadata.source = source;
  stats.metadata.sources = [source];
  return {
    stats,
    cacheKey: `stats:${fx.leagueSlug}:${fx.id}`,
    attempts: [
      { source, status: "ok", fields: 2, reason: "merged" },
      { source: "TheSportsDB", status: "empty", fields: 0, reason: "empty-payload" },
    ],
    fieldSources: {
      home: { xg: source },
      away: { xg: source },
    },
  };
}

beforeEach(() => {
  meshProfiles.fetch.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runEngineFromRealWithProfiles — coverage-aware aggregator decision", () => {
  it("uses summary xG and complete profiles without an aggregator walk when no missing-field source is available", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    vi.spyOn(statsAggregator, "hasAvailableSourceForField").mockReturnValue(false);
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace");
    const sum = { __homeXg: 1.7, __awayXg: 0.8, __homeXgSource: "bzzoiro-match" } as never;

    const result = await runEngineFromRealWithProfiles(fixture(), sum);

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(result.deepStats?.homeXg).toBe(1.7);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.deepStats?.sources).toContainEqual({
      name: "ESPN Boxscore",
      trust: null,
      coverage: "home team profile, away team profile",
    });
  });

  it("queries an available source for canonical-only lambda fields despite complete profiles and summary xG", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    vi.spyOn(statsAggregator, "hasAvailableSourceForField")
      .mockImplementation((field) => field === "aerialBattlesWon");
    const trace = tracedStats(fixture(), "SportScore");
    trace.stats!.home.aerialBattlesWon = 8;
    trace.stats!.away.aerialBattlesWon = 6;
    trace.fieldSources.home.aerialBattlesWon = "SportScore";
    trace.fieldSources.away.aerialBattlesWon = "SportScore";
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace").mockResolvedValue(trace);
    const sum = { __homeXg: 1.4, __awayXg: 0.9 } as never;

    const result = await runEngineFromRealWithProfiles(fixture(), sum);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(result.lambdas["λ Total Aerial Duels Won"]).toBe(14);
    expect(result.deepStats?.sources).toContainEqual(expect.objectContaining({ name: "SportScore" }));
  });

  it("fetches available API-Football xG even when profiles cover all secondary fields", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    const trace = tracedStats(fixture(), "API-Football");
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace").mockResolvedValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(fetchTrace).toHaveBeenCalledWith(expect.objectContaining({
      leagueSlug: "eng.1",
      eventId: "profile-coverage-1",
      state: "pre",
    }));
    expect(result.deepStats?.homeXg).toBe(1.2);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.lambdas["λ Home Goals"]).toBe(1.2);
    expect(result.lambdas["λ Away Goals"]).toBe(0.8);
    expect(result.lambdas["P(Red Card)"]).toBeNull();
    expect(result.match.refereeName).toBe("Not reported by feed");
    expect(result.deepStats?.sources).toContainEqual({
      name: "API-Football",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("uses cached aggregator data on the complete-profile fast path when no missing-field source is available", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    vi.spyOn(statsAggregator, "hasAvailableSourceForField").mockReturnValue(false);
    const trace = tracedStats(fixture(), "API-Football");
    vi.spyOn(statsAggregator, "peekWithTrace").mockReturnValue(trace);
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace");

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(result.deepStats?.homeXg).toBe(1.2);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.deepStats?.sources).toContainEqual({
      name: "API-Football",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("runs the aggregator when a sampled profile has missing fields and carries only actual contributors", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team, {
      ...(team === "Home FC" ? { interceptions: noDistribution } : {}),
    }));
    const trace = tracedStats(fixture());
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace").mockResolvedValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(fetchTrace).toHaveBeenCalledWith(expect.objectContaining({
      leagueSlug: "eng.1",
      eventId: "profile-coverage-1",
    }));
    expect(result.deepStats?.sources).toContainEqual({
      name: "SportScore",
      trust: null,
      coverage: "home.xg, away.xg",
    });
    expect(result.deepStats?.sources.some((source) => source.name === "TheSportsDB")).toBe(false);
    expect(vi.mocked(getCachedMeshProfile)).toHaveBeenCalledTimes(2);
  });

  it("keeps cached field attribution even when the cache-hit trace has no attempts", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team, {
      ...(team === "Home FC" ? { interceptions: noDistribution } : {}),
    }));
    const cachedTrace = tracedStats(fixture());
    cachedTrace.attempts = [];
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace").mockResolvedValue(cachedTrace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(cachedTrace.attempts).toEqual([]);
    expect(result.deepStats?.sources).toContainEqual({
      name: "SportScore",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("preserves the point-in-time no-aggregator restriction for incomplete profiles", async () => {
    meshProfiles.fetch.mockResolvedValue(profile("historical", {
      interceptions: noDistribution,
    }));
    const fetchTrace = vi.spyOn(statsAggregator, "fetchWithTrace");

    await runEngineFromRealWithProfiles(fixture(), null, null, "B", "2020-09-15T00:00:00Z");

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(meshProfiles.fetch).toHaveBeenCalledWith(
      "Home FC",
      "eng.1",
      "2020-09-15T00:00:00Z",
    );
  });
});
