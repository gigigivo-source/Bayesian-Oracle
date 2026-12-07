import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite, MatchSummary } from "@/lib/espn";
import { emptyCanonicalMatchStats, type CanonicalMatchStats, type MatchStatsQuery, type TeamStats } from "@/lib/data/types";
import type { RankingMode } from "@/lib/engine/selector";
import { runEngineFromReal } from "@/lib/engine/engine";

const routeMocks = vi.hoisted(() => ({
  runEngineFromRealWithProfiles: vi.fn(),
  evaluateFinishedMatch: vi.fn(),
  fetchSummary: vi.fn(async () => null),
  loadOpenFootballRecentForm: vi.fn(async (_fixture: unknown, summary: unknown) => summary),
  searchFixture: vi.fn(async () => null),
  getMultiBookOdds: vi.fn(async () => null),
  findValueBets: vi.fn(() => [{ marker: "should-not-become-a-value-bet" }]),
  evaluateLeg: vi.fn(),
  simulateMatch: vi.fn(() => ({
    markets: { homeWin: 0.48, draw: 0.26, awayWin: 0.26 },
    topScorelines: [{ score: "1-0", probability: 0.12 }],
  })),
  dbInsert: vi.fn(),
  dbTransaction: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    insert: routeMocks.dbInsert,
    transaction: routeMocks.dbTransaction,
  },
  pool: {},
}));

vi.mock("@/db/schema", () => ({
  predictions: { table: "predictions" },
  performanceLog: { table: "performanceLog" },
  valueBetLog: { table: "valueBetLog" },
  errorLog: { table: "errorLog" },
}));

vi.mock("@/lib/engine", () => ({
  runEngineFromRealWithProfiles: routeMocks.runEngineFromRealWithProfiles,
  evaluateFinishedMatch: routeMocks.evaluateFinishedMatch,
}));

vi.mock("@/lib/espn", () => ({ fetchSummary: routeMocks.fetchSummary }));
vi.mock("@/lib/engine/openFootballForm", () => ({
  loadOpenFootballRecentForm: routeMocks.loadOpenFootballRecentForm,
}));
vi.mock("@/lib/apiFootball", () => ({
  searchFixture: routeMocks.searchFixture,
  getMultiBookOdds: routeMocks.getMultiBookOdds,
}));
vi.mock("@/lib/engine/value", () => ({ findValueBets: routeMocks.findValueBets }));
vi.mock("@/lib/settlement/evaluate", () => ({ evaluateLeg: routeMocks.evaluateLeg }));
vi.mock("@/lib/data/monteCarlo", () => ({ simulateMatch: routeMocks.simulateMatch }));
vi.mock("@/lib/monitoring", () => ({
  withMonitoring: (_source: string, handler: (request: Request) => Promise<Response>) => handler,
}));

const { POST } = await import("./route");

const MATCH_DATE = "2026-12-06";
const statsQuery: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "mock-arsenal-chelsea",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: MATCH_DATE,
};

const EMPTY_TEAM: TeamStats = {
  goals: null,
  xg: null,
  xga: null,
  xgPerShot: null,
  shots: null,
  shotsOnTarget: null,
  shotsOffTarget: null,
  blockedShots: null,
  corners: null,
  goalKicks: null,
  throwIns: null,
  freeKicks: null,
  penalties: null,
  yellowCards: null,
  redCards: null,
  fouls: null,
  offsides: null,
  possession: null,
  passes: null,
  passAccuracy: null,
  saves: null,
  goalsConceded: null,
  cleanSheet: null,
  dribbling: null,
  aerialBattlesWon: null,
  interceptions: null,
  tackles: null,
  clearances: null,
  avgCornersPerGame: null,
  avgCardsPerGame: null,
};

function mockStats(): CanonicalMatchStats {
  const team = (xg: number, corners: number, shots: number): TeamStats => ({
    ...EMPTY_TEAM,
    goals: 1.3,
    xg,
    xga: 1.1,
    xgPerShot: 0.1,
    shots,
    shotsOnTarget: 4.5,
    shotsOffTarget: 5,
    blockedShots: 3,
    corners,
    goalKicks: 8,
    throwIns: 18,
    freeKicks: 11,
    penalties: 0,
    yellowCards: 2,
    redCards: 0,
    fouls: 12,
    offsides: 1,
    possession: 50,
    passes: 430,
    passAccuracy: 82,
    saves: 3,
    goalsConceded: 1,
    cleanSheet: false,
    dribbling: 9,
    aerialBattlesWon: 20,
    interceptions: 8,
    tackles: 14,
    clearances: 21,
    avgCornersPerGame: corners,
    avgCardsPerGame: 2,
  });
  const result = emptyCanonicalMatchStats(statsQuery);
  result.home = team(1.5, 5.4, 13);
  result.away = team(1.2, 4.6, 11);
  result.metadata.source = "test-observation";
  result.metadata.fetchedAt = `${MATCH_DATE}T12:00:00Z`;
  return result;
}

function mockFixture(state: "pre" | "post" = "pre"): FixtureLite {
  const team = (side: "home" | "away", name: string, abbrev: string, score: string | null) => ({
    id: `${side}-${name.toLowerCase()}`,
    name,
    shortName: name,
    abbrev,
    logo: null,
    color: null,
    score,
    homeAway: side,
  });
  return {
    id: "mock-arsenal-chelsea",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: `${MATCH_DATE}T15:00:00Z`,
    state,
    statusDetail: state === "post" ? "Final" : "Scheduled",
    venue: null,
    home: team("home", "Arsenal", "ARS", state === "post" ? "2" : null),
    away: team("away", "Chelsea", "CHE", state === "post" ? "1" : null),
    neutralSite: false,
  };
}

function pickerResponse(): Response {
  return Response.json({
    pickcenter: [{
      provider: { name: "Mock Sportsbook" },
      overUnder: 2.5,
      moneyline: {
        home: { close: { odds: 145 } },
        draw: { close: { odds: 225 } },
        away: { close: { odds: 205 } },
      },
      total: {
        over: { close: { odds: -110 } },
        under: { close: { odds: -110 } },
      },
    }],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  routeMocks.runEngineFromRealWithProfiles.mockImplementation(async (
    fixture: FixtureLite,
    summary: MatchSummary | null,
    _liveStats: Record<string, number> | null,
    rankingMode: RankingMode,
  ) => runEngineFromReal(fixture, summary, undefined, {
    rankingMode,
    stats: mockStats(),
  }));
  vi.stubGlobal("fetch", vi.fn(async () => pickerResponse()));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/match?ranking=all — server Rank-Only qualification", () => {
  it("returns all four actual engine Top-10 arrays and blocks prediction/value-bet persistence", async () => {
    const fixture = mockFixture();
    const request = new Request("http://localhost:3000/api/match?ranking=all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    });

    const response = await POST(request);
    const body = await response.json() as {
      bookOdds: { provider?: string } | null;
      rankings: Record<RankingMode, {
        prediction: Awaited<ReturnType<typeof runEngineFromReal>> & {
          top10Criteria?: { dataQuality?: string | null };
        };
        valueBets: unknown[];
      }>;
    };
    const modes: RankingMode[] = ["A", "B", "C", "D"];
    const sequences = Object.fromEntries(modes.map((mode) => [
      mode,
      body.rankings[mode].prediction.top10.map((pick) => pick.id),
    ])) as Record<RankingMode, string[]>;
    const pairwiseDivergence = modes.flatMap((mode, index) =>
      modes.slice(index + 1)
        .filter((other) => sequences[mode].join("|") !== sequences[other].join("|"))
        .map((other) => `${mode}≠${other}`),
    );
    const distinctTop10Sequences = new Set(modes.map((mode) => sequences[mode].join("|"))).size;
    const sideBySideTop10 = Array.from({ length: 10 }, (_, index) => {
      const marketFor = (mode: RankingMode) => {
        const pick = body.rankings[mode].prediction.top10[index];
        return pick ? `${pick.id}: ${pick.name} — ${pick.selection}` : null;
      };
      return {
        rank: index + 1,
        A: marketFor("A"),
        B: marketFor("B"),
        C: marketFor("C"),
        D: marketFor("D"),
      };
    });
    const modeFlags = Object.fromEntries(modes.map((mode) => {
      const prediction = body.rankings[mode].prediction;
      return [mode, {
        rankOnlyRanking: prediction.rankOnlyRanking,
        registryFallback: prediction.registryFallback,
        noUsableEvidence: prediction.noUsableEvidence,
        qualificationStatus: prediction.qualification?.status,
        advancedMetrics: `${prediction.qualification?.advancedMetrics.observedCount}/3; ${prediction.qualification?.advancedMetrics.required} required`,
        allTop10Rejected: prediction.top10.every((pick) => pick.rejected),
        allTop10EvidenceBacked: prediction.top10.every((pick) => pick.inputEvidence?.status === "observed" || pick.inputEvidence?.status === "form-derived"),
        allTop10RankOnly: prediction.top10.every((pick) => pick.qualification?.status === "rank-only"),
        valueBetCount: body.rankings[mode].valueBets.length,
      }];
    }));
    const proof = {
      bookOdds: body.bookOdds,
      distinctTop10Sequences,
      pairwiseDivergence,
      sideBySideTop10,
      modeFlags,
    };

    expect(response.status).toBe(200);
    expect(body.bookOdds?.provider).toBe("Mock Sportsbook");
    expect(Object.keys(body.rankings).sort()).toEqual(modes.slice().sort());
    for (const mode of modes) {
      const prediction = body.rankings[mode].prediction;
      expect(prediction.top10).toHaveLength(10);
      expect(prediction.rankOnlyRanking).toBe(true);
      expect(prediction.registryFallback).toBe(false);
      expect(prediction.noUsableEvidence).toBe(false);
      expect(prediction.qualification?.status).toBe("rank-only");
      expect(prediction.qualification?.advancedMetrics).toMatchObject({
        required: 2,
        observedCount: 0,
        qualifies: false,
      });
      expect(prediction.top1).toHaveLength(0);
      expect(prediction.top10.every((pick) => pick.rejected)).toBe(true);
      expect(prediction.top10.every((pick) => pick.qualification?.status === "rank-only")).toBe(true);
      expect(prediction.top10.every((pick) => pick.inputEvidence?.status === "observed" || pick.inputEvidence?.status === "form-derived")).toBe(true);
      for (const pick of prediction.top10) {
        const original = prediction.markets.find((market) => market.id === pick.id);
        expect(original).toBeDefined();
        expect(pick.rejected).toBe(original?.rejected);
        expect(pick.rejectReason).toBe(original?.rejectReason);
      }
      expect(body.rankings[mode].valueBets).toEqual([]);
    }
    expect(distinctTop10Sequences).toBe(4);
    expect(pairwiseDivergence).toHaveLength(6);
    expect(routeMocks.findValueBets).not.toHaveBeenCalled();
    expect(routeMocks.dbTransaction).not.toHaveBeenCalled();
    expect(routeMocks.dbInsert).not.toHaveBeenCalled();
    console.log(`RANKING_ALL_HANDLER_PROOF=${JSON.stringify(proof, null, 2)}`);
  });

  it("does not log post-match performance for Rank-Only output", async () => {
    const fixture = mockFixture("post");
    const response = await POST(new Request("http://localhost:3000/api/match?ranking=all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));

    expect(response.status).toBe(200);
    expect(routeMocks.evaluateFinishedMatch).not.toHaveBeenCalled();
    expect(routeMocks.dbTransaction).not.toHaveBeenCalled();
    expect(routeMocks.dbInsert).not.toHaveBeenCalled();
  });
});
