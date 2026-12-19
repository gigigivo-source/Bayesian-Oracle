import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import type { EngineResult } from "@/lib/engine/types";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  fetchSummary: vi.fn(),
  loadRealEngineInputs: vi.fn(),
  runEngineFromRealWithProfiles: vi.fn(),
  fetchTheOddsApiBookPrices: vi.fn(),
}));

vi.mock("@/lib/engine", () => ({
  loadRealEngineInputs: mocks.loadRealEngineInputs,
  runEngineFromRealWithProfiles: mocks.runEngineFromRealWithProfiles,
  evaluateFinishedMatch: vi.fn(),
}));

vi.mock("@/lib/espn", () => ({
  fetchScoreboard: mocks.fetchScoreboard,
  fetchSummary: mocks.fetchSummary,
}));

vi.mock("@/lib/monitoring", () => ({
  withMonitoring: (_source: string, handler: (request: Request) => Promise<Response>) => handler,
}));

vi.mock("@/lib/theOddsApiMarket", () => ({
  fetchTheOddsApiBookPrices: mocks.fetchTheOddsApiBookPrices,
}));

import { POST } from "./route";

function fixture(): FixtureLite {
  return {
    id: "event-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-10T15:00:00Z",
    state: "post",
    statusDetail: "Full Time",
    venue: null,
    neutralSite: false,
    home: {
      id: "home-1",
      name: "Home FC",
      shortName: "Home FC",
      abbrev: "HOM",
      logo: null,
      color: null,
      score: null,
      homeAway: "home",
    },
    away: {
      id: "away-1",
      name: "Away FC",
      shortName: "Away FC",
      abbrev: "AWA",
      logo: null,
      color: null,
      score: null,
      homeAway: "away",
    },
  };
}

function noEvidencePrediction(): EngineResult {
  return {
    match: {
      homeTeam: "Home FC",
      awayTeam: "Away FC",
      venue: "Home FC (Home)",
      venueType: "HOME",
      date: "2026-12-10",
      timeUtc: "15:00 UTC",
      tournamentStage: "League Match",
      refereeName: "Unknown",
      weatherForecast: "Unavailable",
      keyInjuryFlags: [],
      dataCompletenessScore: 0,
      fallbackMode: true,
    },
    input: { auto: true, match: "Home FC vs Away FC", league: "Premier League", date: "2026-12-10" },
    lambdas: {},
    deepStats: {
      homeXg: 1,
      awayXg: 1,
      homeXga: null,
      awayXga: null,
      homeShotsAvg: null,
      awayShotsAvg: null,
      homeGfAvg: 1,
      homeGaAvg: 1,
      awayGfAvg: 1,
      awayGaAvg: 1,
      homeSotAvg: 1,
      awaySotAvg: 1,
      homeCornersAvg: 1,
      awayCornersAvg: 1,
      homeCardsAvg: 1,
      awayCardsAvg: 1,
      homeFoulsAvg: 1,
      awayFoulsAvg: 1,
      homePossessionPct: 50,
      awayPossessionPct: 50,
      marketHomeProb: null,
      marketDrawProb: null,
      marketAwayProb: null,
      sources: [],
      provenance: {
        fields: { home: {}, away: {} },
        advancedEvidence: {
          home: { xg: false, xga: false, shots: false },
          away: { xg: false, xga: false, shots: false },
          minimumPerTeam: 2,
          requiredTotal: 4,
          observedTotal: 0,
          qualified: false,
          missing: ["home.xg", "home.xga", "home.shots", "away.xg", "away.xga", "away.shots"],
        },
        hasUsableEvidence: false,
        dataQuality: "Synthetic",
        status: "no-data",
        reason: "No source-backed evidence was available.",
      },
    },
    agents: [],
    markets: [],
    top1: [],
    top3: [],
    top5: [],
    top10: [],
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: {},
    totalMarkets: 0,
    qualifiedMarkets: 0,
    calibrationNotes: [],
    generatedAt: "2026-12-10T15:00:00.000Z",
  };
}

function pendingPredictionWithMarkets(): EngineResult {
  const prediction = noEvidencePrediction();
  const provenance = prediction.deepStats?.provenance;
  if (!provenance) throw new Error("Expected test prediction provenance.");
  provenance.hasUsableEvidence = true;
  provenance.dataQuality = "Mixed";
  provenance.status = "pending";
  provenance.reason = "Eligible canonical providers remain pending.";
  provenance.statsLookup = {
    status: "deferred",
    reason: "Provider search exceeded its response budget.",
    sourcesAttempted: ["StatsBomb"],
    sourcesContributed: [],
    fieldStatuses: { team_xG: "deferred" },
  };
  const market = {
    id: "pending-market",
    name: "Model-generated market",
    selection: "Over",
    hitRate: 0.62,
  } as unknown as EngineResult["markets"][number];
  prediction.lambdas = { "λ Home Goals": 1.6 };
  prediction.markets = [market];
  prediction.top1 = [market];
  prediction.top3 = [market];
  prediction.top5 = [market];
  prediction.top10 = [market];
  prediction.totalMarkets = 1;
  prediction.qualifiedMarkets = 1;
  return prediction;
}

function requestForMode(mode: "A" | "B" | "E"): Request {
  return new Request(`http://localhost/api/match?ranking=${mode}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fixture: fixture() }),
  });
}

describe("POST /api/match ranking mode isolation", () => {
  let previousRankingMode: string | undefined;

  beforeEach(() => {
    previousRankingMode = process.env.RANKING_MODE;
    process.env.RANKING_MODE = "D";
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));

    mocks.fetchScoreboard.mockResolvedValue([]);
    mocks.fetchSummary.mockResolvedValue(null);
    mocks.fetchTheOddsApiBookPrices.mockResolvedValue([]);
    mocks.loadRealEngineInputs.mockResolvedValue({
      profiles: undefined,
      stats: null,
      statsLookup: {
        status: "exhausted",
        reason: "Eligible providers were exhausted without contributing data.",
        sourcesAttempted: [],
        sourcesContributed: [],
        fieldStatuses: {},
      },
    });
  });

  afterEach(() => {
    if (previousRankingMode === undefined) delete process.env.RANKING_MODE;
    else process.env.RANKING_MODE = previousRankingMode;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("bounds the ESPN boxscore fetch while retaining Next.js revalidation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00.000Z"));
    const fetchMock = vi.fn()
      .mockImplementationOnce((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
        }),
      )
      .mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    const liveFixture = { ...fixture(), state: "in" as const };
    const pending = POST(new Request("http://localhost/api/match?ranking=A", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: liveFixture }),
    }));
    for (let i = 0; i < 40 && fetchMock.mock.calls.length === 0; i++) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(8_001);
    const response = await pending;
    const init = fetchMock.mock.calls[0]?.[1] as (RequestInit & { next?: { revalidate?: number } }) | undefined;

    expect(response.status).toBe(200);
    expect(init?.signal?.aborted).toBe(true);
    expect(init?.next).toEqual({ revalidate: 300 });
  });

  it("serializes the all-ranking response as explicit JSON text", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    const response = await POST(new Request("http://localhost/api/match?ranking=all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: fixture() }),
    }));
    const body = await response.json() as {
      rankings: Record<string, { prediction: EngineResult }>;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(Object.keys(body.rankings).sort()).toEqual(["A", "B", "C", "D", "E"]);
    expect(mocks.runEngineFromRealWithProfiles.mock.calls.map((call) => call[3])).toEqual([
      "A", "B", "C", "D", "E",
    ]);
  });

  it("accepts a direct Rank E request without using the environment fallback", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    const response = await POST(requestForMode("E"));
    const body = await response.json() as { rankingMode: string };

    expect(response.status).toBe(200);
    expect(body.rankingMode).toBe("E");
    expect(mocks.runEngineFromRealWithProfiles.mock.calls[0]?.[3]).toBe("E");
  });

  it("keeps Rank E's three provisional candidates visible when model-only picks are withheld", async () => {
    const prediction = noEvidencePrediction();
    const candidates = ["goals", "corners", "cards"].map((family, index) => ({
      id: `vault-candidate-${family}`,
      name: `Total ${family} O/U ${index + 2}.5`,
      family,
      selection: `Over ${index + 2}.5`,
      hitRate: 0.72 - index * 0.02,
      ciLower: null,
      ciUpper: null,
      ciWidth: null,
      fairOddsBest: null,
      fairOddsWorst: null,
      mqs: null,
      grade: "B" as const,
      confidence: "MEDIUM" as const,
      disagreementIndex: null,
      rejected: false,
      niche: false,
      rankEStatus: {
        qualified: false,
        passedGates: 2,
        totalGates: 4,
        unanimousTop1: false,
        lambdaDivergence: true,
        valueEdge: false,
        favorableMovement: true,
        failedGates: ["not unanimous Rank A–D final Top 1", "no directly matched current bookmaker quote"],
        impliedProbability: null,
        modelEdge: null,
      },
    }));
    prediction.markets = candidates as unknown as EngineResult["markets"];
    prediction.top1 = [candidates[0]] as unknown as EngineResult["top1"];
    prediction.top3 = candidates as unknown as EngineResult["top3"];
    prediction.top5 = candidates as unknown as EngineResult["top5"];
    prediction.top10 = candidates as unknown as EngineResult["top10"];
    prediction.totalMarkets = 237;
    prediction.qualifiedMarkets = 237;
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(prediction);

    const response = await POST(requestForMode("E"));
    const body = await response.json() as { prediction: EngineResult; valueBets: unknown[] };

    expect(response.status).toBe(200);
    expect(body.prediction.top1).toEqual([]);
    expect(body.prediction.top10).toEqual([]);
    expect(body.prediction.rankOnlyMarkets).toHaveLength(3);
    expect(body.prediction.rankOnlyMarkets?.every((market) => market.rankEStatus?.qualified === false)).toBe(true);
    expect(body.prediction.rankOnlyMarkets?.every((market) =>
      market.rankEStatus !== undefined && market.rankEStatus.failedGates.length > 0,
    )).toBe(true);
    expect(body.valueBets).toEqual([]);
  });

  it("returns Odds API prices for the selected match so the UI can render them", async () => {
    const preFixture = {
      ...fixture(),
      date: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      state: "pre" as const,
    };
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());
    mocks.fetchTheOddsApiBookPrices.mockResolvedValue([
      { bookmaker: "Pinnacle", home: 2.0, draw: 3.6, away: 4.4 },
      { bookmaker: "Betfair", home: 1.8, draw: 3.4, away: 4.5 },
    ]);

    const response = await POST(new Request("http://localhost/api/match?ranking=A", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: preFixture }),
    }));
    const body = await response.json() as {
      bookOdds: { provider: string; homeML?: number; drawML?: number; awayML?: number } | null;
      multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
    };

    expect(response.status).toBe(200);
    expect(mocks.fetchTheOddsApiBookPrices).toHaveBeenCalledWith(
      "eng.1", "Home FC", "Away FC", preFixture.date,
    );
    expect(body.bookOdds).toEqual({
      provider: "Pinnacle",
      homeML: 100,
      drawML: 260,
      awayML: 340,
    });
    expect(body.multiBookOdds).toEqual([
      { bookmaker: "Pinnacle", homeOdds: 2.0, drawOdds: 3.6, awayOdds: 4.4 },
      { bookmaker: "Betfair", homeOdds: 1.8, drawOdds: 3.4, awayOdds: 4.5 },
    ]);
  });

  it("uses the global-search competition slug for stats and odds providers", async () => {
    const globalFixture = {
      ...fixture(),
      leagueSlug: "all",
      competitionSlug: "eng.1",
      date: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      state: "pre" as const,
    };
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());
    mocks.fetchTheOddsApiBookPrices.mockResolvedValue([
      { bookmaker: "Pinnacle", home: 2, draw: 3.5, away: 4.6 },
    ]);

    const response = await POST(new Request("http://localhost/api/match?ranking=A", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: globalFixture }),
    }));
    const body = await response.json() as { fixture: FixtureLite };

    expect(response.status).toBe(200);
    expect(mocks.fetchScoreboard).toHaveBeenCalledWith("all", expect.any(String));
    expect(mocks.fetchSummary).toHaveBeenCalledWith("all", globalFixture.id);
    expect(mocks.fetchTheOddsApiBookPrices).toHaveBeenCalledWith(
      "eng.1", "Home FC", "Away FC", globalFixture.date,
    );
    expect(mocks.loadRealEngineInputs).toHaveBeenCalledWith(
      expect.objectContaining({ leagueSlug: "eng.1", competitionSlug: "eng.1" }),
      undefined,
      { forceRefresh: false },
    );
    expect(body.fixture.leagueSlug).toBe("eng.1");
  });

  it("keeps concurrent A/B requests isolated from the process-wide fallback mode", async () => {
    const observed: Array<{ mode: string; ambientMode: string | undefined }> = [];
    let started = 0;
    let releaseBoth: () => void = () => undefined;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const watchdog = setTimeout(releaseBoth, 1_000);

    mocks.runEngineFromRealWithProfiles.mockImplementation(async (...args: unknown[]) => {
      const mode = args[3];
      started++;
      if (started === 2) releaseBoth();
      await bothStarted;
      observed.push({ mode: String(mode), ambientMode: process.env.RANKING_MODE });
      return noEvidencePrediction();
    });

    const [responseA, responseB] = await Promise.all([
      POST(requestForMode("A")),
      POST(requestForMode("B")),
    ]);
    clearTimeout(watchdog);

    expect(responseA.status).toBe(200);
    expect(responseB.status).toBe(200);
    expect(started).toBe(2);
    expect(observed).toEqual(expect.arrayContaining([
      { mode: "A", ambientMode: "D" },
      { mode: "B", ambientMode: "D" },
    ]));
    expect(process.env.RANKING_MODE).toBe("D");
  });

  it("withholds rank-only markets and Monte Carlo output while source lookup is pending", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(pendingPredictionWithMarkets());

    const response = await POST(requestForMode("A"));
    const body = await response.json() as {
      prediction: EngineResult & { monteCarlo?: unknown };
      monteCarlo: unknown;
      valueBets: unknown[];
    };

    expect(response.status).toBe(200);
    expect(body.prediction.deepStats?.provenance?.hasUsableEvidence).toBe(true);
    expect(body.prediction.deepStats?.provenance?.status).toBe("pending");
    expect(body.prediction.markets).toEqual([]);
    expect(body.prediction.top1).toEqual([]);
    expect(body.prediction.lambdas).toEqual({});
    expect(body.prediction.rankOnlyMarkets?.map((candidate) => candidate.id)).toEqual(["pending-market"]);
    expect(body.prediction.monteCarlo).toBeUndefined();
    expect(body.monteCarlo).toBeNull();
    expect(body.valueBets).toEqual([]);
  });

  it("keeps qualified Top Picks visible while the overall lookup state remains pending", async () => {
    const prediction = pendingPredictionWithMarkets();
    const provenance = prediction.deepStats?.provenance;
    if (!provenance) throw new Error("Expected test prediction provenance.");
    provenance.advancedEvidence.qualified = true;
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(prediction);

    const response = await POST(requestForMode("A"));
    const body = await response.json() as { prediction: EngineResult };

    expect(response.status).toBe(200);
    expect(body.prediction.deepStats?.provenance?.status).toBe("pending");
    expect(body.prediction.markets).toHaveLength(1);
    expect(body.prediction.top1).toHaveLength(1);
    expect(body.prediction.lambdas).toEqual({ "λ Home Goals": 1.6 });
    expect(body.prediction.rankOnlyMarkets).toBeUndefined();
  });
});
