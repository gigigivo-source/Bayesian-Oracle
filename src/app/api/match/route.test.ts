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

function requestForMode(mode: "A" | "B"): Request {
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it("keeps the pending advanced-evidence reason while exposing Monte Carlo as Mixed", async () => {
    const prediction = noEvidencePrediction();
    const provenance = prediction.deepStats!.provenance!;
    const pendingReason = "Team profile provider lookup is still running for both teams.";
    provenance.hasUsableEvidence = true;
    provenance.dataQuality = "Mixed";
    provenance.status = "pending";
    provenance.reason = pendingReason;
    provenance.statsLookup = {
      status: "exhausted",
      reason: "Canonical xG and xGA providers completed without qualifying evidence.",
      sourcesAttempted: ["Understat"],
      sourcesContributed: [],
      fieldStatuses: { team_xG: "exhausted", team_xGA: "exhausted" },
    };
    prediction.lambdas = { "λ Home Goals": 1.6, "λ Away Goals": 1.0 };
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(prediction);

    const response = await POST(requestForMode("A"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.top10Criteria).toMatchObject({
      available: false,
      dataQuality: "Mixed",
      reason: pendingReason,
    });
    expect(body.monteCarlo).toMatchObject({ dataQuality: "Mixed" });
    expect(body.monteCarlo.winnerProbability).toBeGreaterThan(0);
  });
});
