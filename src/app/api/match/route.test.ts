import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import type { EngineResult } from "@/lib/engine/types";
import type { PoolClient } from "pg";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticObservations,
  diagnosticSuppressedWrites,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
} from "@/lib/diagnosticReadOnly";

const mocks = vi.hoisted(() => ({
  fetchScoreboard: vi.fn(),
  fetchSummary: vi.fn(),
  loadRealEngineInputs: vi.fn(),
  runEngineFromRealWithProfiles: vi.fn(),
  fetchTheOddsApiBookPrices: vi.fn(),
  evaluateFinishedMatch: vi.fn(),
}));

// Configurable stand-in for the Neon/Postgres store: the frozen-match loader
// reads snapshots + pre-kickoff prediction rows, while the live path only
// inserts. Tests assert on `selectTables` / `insertTables` to prove which
// side of the immutable pre-match rule ran.
const dbMocks = vi.hoisted(() => ({
  snapshotRows: [] as unknown[],
  predictionRows: [] as unknown[],
  // Settled top-10Detail rows served by the outcome overlay (Fix A), plus a
  // switch to make the performance_log SELECT throw (degradation test).
  performanceRows: [] as unknown[],
  throwOnPerformanceSelect: false,
  selectTables: [] as string[],
  insertTables: [] as string[],
}));

vi.mock("@/db", async () => {
  const schema = await vi.importActual<typeof import("@/db/schema")>("@/db/schema");
  const tableKey = (table: unknown): string =>
    table === schema.rankingForecastSnapshots ? "snapshots"
      : table === schema.predictions ? "predictions"
        : table === schema.valueBetLog ? "valueBetLog"
          : table === schema.performanceLog ? "performanceLog"
            : "other";

  const selectQuery = (rows: () => unknown[]) => {
    const query: Record<string, unknown> = {};
    const chain = () => query;
    query.from = chain;
    query.where = chain;
    query.orderBy = chain;
    query.limit = () => Promise.resolve(rows());
    query.then = (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(rows()).then(onFulfilled, onRejected);
    return query;
  };

  return {
    db: {
      select: () => ({
        from: (table: unknown) => {
          const key = tableKey(table);
          dbMocks.selectTables.push(key);
          if (key === "snapshots") return selectQuery(() => dbMocks.snapshotRows);
          if (key === "predictions") return selectQuery(() => dbMocks.predictionRows);
          if (key === "performanceLog") {
            if (dbMocks.throwOnPerformanceSelect) throw new Error("performance_log read failure (test)");
            // Emulate the overlay query's contract: the WHERE clause always
            // carries isNull(feature) (ranking-mode rows only).
            return selectQuery(() =>
              dbMocks.performanceRows.filter(
                (row) => (row as { feature?: unknown }).feature == null,
              ),
            );
          }
          return selectQuery(() => []);
        },
      }),
      insert: (table: unknown) => ({
        values: () => {
          dbMocks.insertTables.push(tableKey(table));
          const inserted = { onConflictDoNothing: () => Promise.resolve(undefined) };
          return Object.assign(Promise.resolve(undefined), inserted);
        },
      }),
    },
  };
});

vi.mock("@/lib/engine", () => ({
  loadRealEngineInputs: mocks.loadRealEngineInputs,
  runEngineFromRealWithProfiles: mocks.runEngineFromRealWithProfiles,
  evaluateFinishedMatch: mocks.evaluateFinishedMatch,
}));

vi.mock("@/lib/espn", () => ({
  fetchScoreboard: mocks.fetchScoreboard,
  fetchSummary: mocks.fetchSummary,
}));

vi.mock("@/lib/monitoring", () => ({
  withMonitoring: (_source: string, handler: (request: Request) => Promise<Response>) => handler,
  captureError: vi.fn(),
}));

vi.mock("@/lib/theOddsApiMarket", () => ({
  fetchTheOddsApiBookPrices: mocks.fetchTheOddsApiBookPrices,
}));
vi.mock("@/app/api/cron/settle/ensureSettled", () => ({
  scheduleEnsureSettled: vi.fn(),
}));

import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import * as monitoring from "@/lib/monitoring";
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

/**
 * Upcoming fixture for live-path tests: the immutable pre-match rule sends
 * finished/stale fixtures to the snapshot reader, so engine behaviour is
 * exercised against a match that has not kicked off yet.
 */
function upcomingFixture(): FixtureLite {
  return {
    ...fixture(),
    date: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    state: "pre",
    statusDetail: "Scheduled",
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

function provisionalPrediction(): EngineResult {
  const prediction = noEvidencePrediction();
  const candidate = {
    id: "statistical-fallback",
    name: "Total Goals O/U 2.5",
    family: "Goals",
    selection: "Over 2.5",
    hitRate: 0.72,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "B",
    confidence: "MEDIUM",
    disagreementIndex: null,
    rejected: false,
    niche: false,
    status: "PROVISIONAL",
    degraded: true,
    degradationReason: "Strict Vault integrity filter returned zero candidates; matched quote and movement evidence are missing.",
  } as unknown as EngineResult["markets"][number];
  prediction.markets = [candidate];
  prediction.top1 = [candidate];
  prediction.top3 = [candidate];
  prediction.top5 = [candidate];
  prediction.top10 = [candidate];
  prediction.totalMarkets = 1;
  prediction.qualifiedMarkets = 1;
  return prediction;
}

function requestForMode(mode: "A" | "B" | "E", fx: FixtureLite = upcomingFixture()): Request {
  return new Request(`http://localhost/api/match?ranking=${mode}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fixture: fx }),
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
    dbMocks.snapshotRows = [];
    dbMocks.predictionRows = [];
    dbMocks.performanceRows = [];
    dbMocks.throwOnPerformanceSelect = false;
    dbMocks.selectTables = [];
    dbMocks.insertTables = [];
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

  it("bounds a diagnostic ESPN fetch that ignores abort and records pending work", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00.000Z"));
    const fetchMock = vi.fn(() => new Promise<never>(() => undefined));
    vi.stubGlobal("fetch", fetchMock);
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    let response: Response | undefined;
    let observations: ReturnType<typeof diagnosticObservations> = [];
    await runDiagnosticReadOnly("live", async () => {
      const pending = POST(new Request("http://localhost/api/match?ranking=A&diagnostic=live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fixture: upcomingFixture() }),
      }));
      for (let i = 0; i < 40 && fetchMock.mock.calls.length === 0; i++) await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8_001);
      response = await pending;
      observations = [...diagnosticObservations()];
    }, { databaseClient: {} as PoolClient });

    expect(response?.status).toBe(200);
    expect(observations).toContainEqual(expect.objectContaining({
      kind: "diagnostic.background",
      data: expect.objectContaining({ label: "espn-route", status: "pending", reason: "timeout" }),
    }));
  });

  it("marks a late diagnostic ESPN response as settled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00.000Z"));
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    await runDiagnosticReadOnly("live", async () => {
      const pending = POST(new Request("http://localhost/api/match?ranking=A&diagnostic=live", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fixture: upcomingFixture() }),
      }));
      for (let i = 0; i < 40 && fetchMock.mock.calls.length === 0; i++) await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8_001);
      await expect(pending).resolves.toMatchObject({ status: 200 });
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      resolveFetch(new Response("{}", { status: 200 }));
      const drained = waitForDiagnosticBackgroundWork(100);
      await vi.advanceTimersByTimeAsync(100);
      await expect(drained).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "espn-route", status: "settled" }),
      }));
    }, { databaseClient: {} as PoolClient });
  });

  it("serializes the all-ranking response as explicit JSON text", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());

    const response = await POST(new Request("http://localhost/api/match?ranking=all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: upcomingFixture() }),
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

  it("preserves A–D provisional fallback metadata in rank-only JSON without tracking it", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(provisionalPrediction());

    const response = await POST(requestForMode("A"));
    const body = await response.json() as { prediction: EngineResult; valueBets: unknown[] };

    expect(response.status).toBe(200);
    expect(body.prediction.top1).toEqual([]);
    expect(body.prediction.top10).toEqual([]);
    expect(body.prediction.rankOnlyMarkets?.map((market) => market.id)).toEqual(["statistical-fallback"]);
    expect(body.prediction.rankOnlyMarkets?.[0]).toMatchObject({
      status: "PROVISIONAL",
      degraded: true,
      degradationReason: expect.stringContaining("matched quote and movement evidence are missing"),
    });
    expect(body.valueBets).toEqual([]);
    expect(dbMocks.insertTables).not.toContain("predictions");
  });

  it("does not treat a provisional fallback as a qualified bet when evidence is qualified", async () => {
    const prediction = provisionalPrediction();
    const provenance = prediction.deepStats?.provenance;
    if (!provenance) throw new Error("Expected test prediction provenance.");
    provenance.hasUsableEvidence = true;
    provenance.advancedEvidence.qualified = true;
    provenance.dataQuality = "Real";
    provenance.status = "qualified";
    provenance.reason = null;
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(prediction);

    const response = await POST(requestForMode("A"));
    const body = await response.json() as { prediction: EngineResult; valueBets: unknown[] };

    expect(response.status).toBe(200);
    expect(body.prediction.top10[0]).toMatchObject({
      id: "statistical-fallback",
      status: "PROVISIONAL",
      degraded: true,
    });
    expect(body.valueBets).toEqual([]);
    expect(dbMocks.insertTables).not.toContain("predictions");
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

describe("POST /api/match immutable pre-match snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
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
    dbMocks.snapshotRows = [];
    dbMocks.predictionRows = [];
    dbMocks.performanceRows = [];
    dbMocks.throwOnPerformanceSelect = false;
    dbMocks.selectTables = [];
    dbMocks.insertTables = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Betting-qualified prediction as stored pre-kickoff (snapshot payload shape). */
  function qualifiedFrozenPrediction(): EngineResult {
    const prediction = pendingPredictionWithMarkets();
    const provenance = prediction.deepStats?.provenance;
    if (!provenance) throw new Error("Expected test prediction provenance.");
    provenance.status = "qualified";
    provenance.hasUsableEvidence = true;
    provenance.dataQuality = "Real";
    provenance.advancedEvidence.qualified = true;
    provenance.advancedEvidence.missing = [];
    provenance.statsLookup = {
      status: "complete",
      reason: null,
      sourcesAttempted: ["StatsBomb"],
      sourcesContributed: ["StatsBomb"],
      fieldStatuses: {},
    };

    const matchResult = {
      id: "match-result-home",
      name: "Match Result: Home FC Win",
      family: "Match Result",
      selection: "Home FC Win",
      hitRate: 0.55,
      rejected: false,
    } as unknown as EngineResult["markets"][number];
    const correctScore = {
      id: "correct-score-2-1",
      name: "Correct Score 2-1",
      family: "Correct Score",
      selection: "2-1",
      hitRate: 0.11,
      rejected: false,
    } as unknown as EngineResult["markets"][number];
    const generated = prediction.markets[0];

    prediction.markets = [matchResult, correctScore, generated];
    prediction.top1 = [matchResult];
    prediction.top3 = [matchResult, correctScore, generated];
    prediction.top5 = [matchResult, correctScore, generated];
    prediction.top10 = [matchResult, correctScore, generated];
    return prediction;
  }

  function snapshotRow(
    mode: string,
    prediction: EngineResult,
    id = 1,
    dataCompletenessScore = 75,
  ) {
    return {
      id,
      eventId: "event-1",
      rankingMode: mode,
      kickoffAt: new Date("2026-12-10T15:00:00Z"),
      capturedAt: new Date("2026-12-10T09:00:00Z"),
      modelVersion: "bayesian-oracle-v1",
      forecastPayload: { schemaVersion: 1, prediction },
      inputProvenance: {},
      snapshotHash: `hash-${mode}-${id}`,
      dataCompletenessScore,
    };
  }

  function matchRequest(fx: FixtureLite, ranking: string): Request {
    return new Request(`http://localhost/api/match?ranking=${ranking}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: fx }),
    });
  }

  it("serves the immutable pre-match snapshot for a finished match without running the engine", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();
    const prediction = qualifiedFrozenPrediction();
    dbMocks.snapshotRows = ["A", "B", "C", "D", "E"].map((mode, index) =>
      snapshotRow(mode, prediction, index + 1),
    );

    const response = await POST(matchRequest(fixture(), "all"));
    const body = await response.json() as {
      frozen?: boolean;
      summary: unknown;
      bookOdds: unknown;
      multiBookOdds: unknown[];
      top10Criteria: { available: boolean } | null;
      monteCarlo: { dataQuality: string } | null;
      rankings: Record<string, {
        prediction: EngineResult & {
          top10Criteria?: { available: boolean; winner?: string };
          monteCarlo?: { dataQuality: string };
        };
        boxscore: Record<string, number> | null;
        valueBets: unknown[];
      }>;
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(Object.keys(body.rankings).sort()).toEqual(["A", "B", "C", "D", "E"]);
    expect(body.summary).toBeNull();
    expect(body.bookOdds).toBeNull();
    expect(body.multiBookOdds).toEqual([]);
    expect(body.rankings.B.boxscore).toBeNull();
    expect(body.rankings.B.valueBets).toEqual([]);

    // Pick payloads are served verbatim; presentation order is hit-rate
    // descending (stored rates: generated 0.62 > match result 0.55 > correct
    // score 0.11) with the tiers re-derived from the same stored picks —
    // "TOP 10 HIGHEST HIT RATE MARKETS" must be literally true.
    expect(body.rankings.B.prediction.top10.map((m: { name: string }) => m.name)).toEqual([
      "Model-generated market",
      "Match Result: Home FC Win",
      "Correct Score 2-1",
    ]);
    expect(body.rankings.B.prediction.top1[0].name).toBe("Model-generated market");
    expect(body.rankings.B.prediction.top3.map((m: { name: string }) => m.name))
      .toEqual(body.rankings.B.prediction.top10.slice(0, 3).map((m: { name: string }) => m.name));
    expect(body.rankings.B.prediction.deepStats?.provenance?.status).toBe("qualified");
    // …with the additive banners re-derived deterministically from frozen inputs.
    expect(body.rankings.B.prediction.top10Criteria).toMatchObject({ available: true, winner: "Home Win" });
    expect(body.rankings.B.prediction.monteCarlo).toMatchObject({ dataQuality: "Real" });
    expect(body.top10Criteria).toMatchObject({ available: true });
    expect(body.monteCarlo).toMatchObject({ dataQuality: "Real" });

    // No live path ran: no engine, no provider/odds/boxscore fetches, no writes.
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(mocks.loadRealEngineInputs).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.fetchTheOddsApiBookPrices).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
    // snapshots, then the settled-outcome overlay read (Fix A).
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
    // Settle-on-arrival: a finished-match view schedules the shared core for
    // this match (runs after the response via after(); mocked here so no
    // settlement executes during the test).
    expect(scheduleEnsureSettled).toHaveBeenCalledWith("event-1");
  });

  /** Full-shape O/U lock candidate plus a stored display-λ map. */
  function predictionWithLockCandidate(): EngineResult {
    const prediction = qualifiedFrozenPrediction();
    const lockMarket = {
      id: "goal-ou-05",
      name: "Total Goals O/U 0.5",
      family: "Goals",
      selection: "Over 0.5",
      hitRate: 0.94,
      grade: "A",
      ciLower: 0.89,
      ciUpper: 0.99,
      rejected: false,
    } as unknown as EngineResult["markets"][number];
    prediction.markets = [lockMarket, ...prediction.markets];
    prediction.top10 = [lockMarket, ...prediction.top10];
    prediction.lambdas = { "λ Home Goals": 1.8, "λ Away Goals": 1.0 };
    return prediction;
  }

  it("derives the SAFEST LOCK response-only from stored λ for non-E modes", async () => {
    const prediction = predictionWithLockCandidate();
    // Rank E keeps its own payload: the frozen loader rejects Vault rows with
    // more than three picks, and the 4-pick lock candidate would trip it.
    const ePrediction = qualifiedFrozenPrediction();
    dbMocks.snapshotRows = [
      ...["A", "B", "C", "D"].map((mode, index) => snapshotRow(mode, prediction, index + 1)),
      snapshotRow("E", ePrediction, 5),
    ];

    const response = await POST(matchRequest(fixture(), "all"));
    const body = await response.json() as {
      rankings: Record<string, { prediction: EngineResult }>;
    };

    const lock = body.rankings.B.prediction.lock;
    expect(lock).not.toBeNull();
    const l = lock!;
    expect(l.market.name).toBe("Total Goals O/U 0.5");
    expect(l.lambda).toBeCloseTo(2.8, 6);
    expect(l.buffer).toBeCloseTo(2.3, 6);
    expect(l.sigma).toBeCloseTo(Math.sqrt(2.8), 6);
    expect(l.band).toBe(0); // old capture: no lambdaUncertainty stored
    expect(l.rank).toBe(1);
    expect(l.pWorst).toBeCloseTo(1 - Math.pow(6 / 8.8, 6), 4); // NB tail guard binds
    expect(l.pWorst).toBeGreaterThanOrEqual(0.85);
    expect(l.calibrated).toBeGreaterThanOrEqual(0.75);
    // Modes A–D all derive; rank E keeps the Vault contract (no lock).
    for (const mode of ["A", "C", "D"] as const) {
      expect(body.rankings[mode].prediction.lock).not.toBeNull();
    }
    expect(body.rankings.E.prediction.lock).toBeUndefined();

    // Response-only overlay: no engine run, no snapshot writes (Fix A).
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
  });

  it("applies the stored real-disagreement band to the frozen worst case", async () => {
    const prediction = predictionWithLockCandidate();
    prediction.lambdaUncertainty = { goals: 0.2 };
    dbMocks.snapshotRows = [
      ...["A", "B", "C", "D"].map((mode, index) => snapshotRow(mode, prediction, index + 1)),
      snapshotRow("E", qualifiedFrozenPrediction(), 5),
    ];

    const response = await POST(matchRequest(fixture(), "all"));
    const body = await response.json() as {
      rankings: Record<string, { prediction: EngineResult }>;
    };

    const lock = body.rankings.B.prediction.lock!;
    expect(lock).not.toBeNull();
    expect(lock.band).toBeCloseTo(0.2, 6);
    // Over side stressed DOWN: worst λ = 2.8 × 0.8 = 2.24 (tail guard binds).
    expect(lock.pWorst).toBeCloseTo(1 - Math.pow(6 / (6 + 2.24), 6), 4);
    expect(lock.pWorst).toBeLessThan(1 - Math.pow(6 / 8.8, 6));
    // Still above the abstention bar → the lock renders, not the abstention card.
    expect(lock.pWorst).toBeGreaterThanOrEqual(0.85);
    // Snapshot bytes untouched — the band lives on the payload, the overlay
    // only reads it.
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("serves the highest-quality snapshot version as the official lock", async () => {
    const stale = qualifiedFrozenPrediction();
    stale.generatedAt = "2026-12-10T07:00:00.000Z";
    const better = qualifiedFrozenPrediction();
    better.generatedAt = "2026-12-10T08:45:00.000Z";
    // Append-only versioning: two immutable rows for the same event+mode.
    // The lower-score row (id 1) must lose to the higher-score row (id 2).
    dbMocks.snapshotRows = [
      snapshotRow("B", stale, 1, 70),
      snapshotRow("B", better, 2, 92),
    ];

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as { frozen?: boolean; prediction: EngineResult };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(body.prediction.generatedAt).toBe("2026-12-10T08:45:00.000Z");
    // Tiers are hit-rate ordered from the same stored picks (0.62 > 0.55 > 0.11).
    expect(body.prediction.top1[0].name).toBe("Model-generated market");
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("attaches settled grades to frozen top-10 picks without mutating the snapshot", async () => {
    const prediction = qualifiedFrozenPrediction();
    // The generated Over 9.5 pick has no decided grade: it must keep its
    // captured PENDING value untouched by the overlay.
    prediction.top10 = prediction.top10.map((pick, index) =>
      index === 2 ? { ...pick, outcome: "PENDING" } : pick,
    ) as typeof prediction.top10;
    dbMocks.snapshotRows = [snapshotRow("B", prediction, 1)];
    // Row shape mirrors the overlay's projection: { top10Detail } only.
    dbMocks.performanceRows = [
      {
        id: 11,
        eventId: "event-1",
        feature: null,
        top10Detail: [
          { name: "Match Result: Home FC Win", selection: "Home FC Win", outcome: "hit" },
          { name: "Correct Score 2-1", selection: "2-1", outcome: "miss" },
        ],
      },
    ];

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as {
      frozen?: boolean;
      prediction: EngineResult & { top10: Array<{ name: string; selection: string; outcome?: string }> };
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    // Served order is hit-rate descending (0.62 > 0.55 > 0.11); grades follow
    // their picks through the re-ordering.
    const served = body.prediction.top10;
    expect(served.map((m: { hitRate: number }) => m.hitRate)).toEqual([0.62, 0.55, 0.11]);
    expect(served[0].outcome).toBe("PENDING");
    expect(served[1].outcome).toBe("HIT");
    expect(served[2].outcome).toBe("MISS");
    expect(served[1].name).toBe("Match Result: Home FC Win");
    // The stored snapshot row is untouched — the overlay is response-only.
    const rawTop10 = (dbMocks.snapshotRows[0] as {
      forecastPayload: { prediction: EngineResult & { top10: Array<{ outcome?: string }> } };
    }).forecastPayload.prediction.top10;
    expect(rawTop10[0].outcome).toBeUndefined();
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("ignores settled feature-row outcomes when overlaying the ranking top-10", async () => {
    const prediction = qualifiedFrozenPrediction();
    dbMocks.snapshotRows = [snapshotRow("B", prediction, 1)];
    // Same pick name as the generated Over 9.5 market, but graded HIT on the
    // CORNERS feature row — the WHERE isNull(feature) clause must keep it out
    // of the ranking view (a leak would overlay "HIT" onto top10[2]).
    dbMocks.performanceRows = [
      {
        id: 21,
        eventId: "event-1",
        feature: "corners",
        top10Detail: [{ name: "Total Corners O/U 9.5", selection: "Over 9.5", outcome: "HIT" }],
      },
    ];

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as {
      frozen?: boolean;
      prediction: EngineResult & { top10: Array<{ name: string; selection: string; outcome?: string }> };
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(body.prediction.top10[2].outcome).toBeUndefined();
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
  });

  it("degrades to the raw frozen payload when the settled-grade lookup fails", async () => {
    const prediction = qualifiedFrozenPrediction();
    dbMocks.snapshotRows = [snapshotRow("B", prediction, 1)];
    dbMocks.throwOnPerformanceSelect = true;

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as {
      frozen?: boolean;
      prediction: EngineResult & { top10: Array<{ name: string; selection: string; outcome?: string }> };
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    // Hit-rate order still applies with the overlay degraded to raw.
    expect(body.prediction.top10.map((m: { hitRate: number }) => m.hitRate)).toEqual([0.62, 0.55, 0.11]);
    expect(body.prediction.top10[0].outcome).toBeUndefined();
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
    expect(vi.mocked(monitoring.captureError)).toHaveBeenCalledWith(
      "api/match:settledOutcomeOverlay",
      expect.any(Error),
      expect.objectContaining({ context: expect.objectContaining({ eventId: "event-1" }) }),
    );
  });

  it("keeps the captured Vault order for Rank E (its label is not hit-rate)", async () => {
    const prediction = qualifiedFrozenPrediction();
    // Vault shortlist (≤3) captured in gate order — deliberately NOT hit-rate
    // order (0.55, 0.11, 0.62): the Vault label/gates define this list, so the
    // response must preserve the stored sequence for mode E.
    prediction.top10 = prediction.top10.slice(0, 3);
    prediction.top1 = [prediction.top10[0]];
    prediction.top3 = prediction.top10.slice(0, 3);
    prediction.top5 = prediction.top10.slice(0, 3);
    dbMocks.snapshotRows = [snapshotRow("E", prediction, 1)];

    const response = await POST(matchRequest(fixture(), "E"));
    const body = await response.json() as {
      frozen?: boolean;
      prediction: EngineResult;
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(body.prediction.top10.map((m) => m.name)).toEqual([
      "Match Result: Home FC Win",
      "Correct Score 2-1",
      "Model-generated market",
    ]);
    expect(body.prediction.top1[0].name).toBe("Match Result: Home FC Win");
    expect(dbMocks.selectTables).toEqual(["snapshots", "performanceLog"]);
  });

  it("serves frozen tiers in strict hit-rate order without mutating the snapshot", async () => {
    const prediction = qualifiedFrozenPrediction();
    // Captured composite order (0.55, 0.11, 0.62) — the reported bug shape:
    // a lower-probability pick sitting above higher-probability ones.
    dbMocks.snapshotRows = [snapshotRow("B", prediction, 1)];

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as {
      frozen?: boolean;
      prediction: EngineResult & { top10: Array<{ name: string; hitRate: number }> };
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    const rates = body.prediction.top10.map((m) => m.hitRate);
    expect(rates).toEqual([0.62, 0.55, 0.11]);
    for (let i = 1; i < rates.length; i++) {
      expect(rates[i]).toBeLessThan(rates[i - 1]);
    }
    expect(body.prediction.top1[0].hitRate).toBe(0.62);
    expect(body.prediction.top3.map((m) => m.id))
      .toEqual(body.prediction.top10.slice(0, 3).map((m) => m.id));
    // The stored row keeps its captured byte order — response presentation only.
    const rawTop10 = (dbMocks.snapshotRows[0] as {
      forecastPayload: { prediction: EngineResult };
    }).forecastPayload.prediction.top10;
    expect(rawTop10.map((m) => m.hitRate)).toEqual([0.55, 0.11, 0.62]);
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("rejects a stale Rank E payload carrying more than three Vault picks", async () => {
    const validA = qualifiedFrozenPrediction();
    const staleE = qualifiedFrozenPrediction();
    // Pre-Vault E rows carried a full Top-10; the Vault contract is ≤3 picks,
    // so a 4-pick E payload must never masquerade as the Vault shortlist.
    const pick = staleE.top10[0];
    staleE.top10 = [0, 1, 2, 3].map((i) => ({ ...pick, id: `stale-e-${i}` })) as typeof staleE.top10;

    dbMocks.snapshotRows = [
      snapshotRow("A", validA, 1, 80),
      snapshotRow("E", staleE, 2, 95), // higher score, but structurally invalid
    ];

    // `all`: mode A serves, the stale E record is rejected, no crash.
    const all = await POST(matchRequest(fixture(), "all"));
    const allBody = await all.json() as { rankings?: Record<string, unknown> };
    expect(all.status).toBe(200);
    expect(allBody.rankings?.A).toBeDefined();
    expect(allBody.rankings?.E).toBeUndefined();

    // Single-mode Vault request: nothing servable → explicit 404, never the
    // stale payload.
    const eOnly = await POST(matchRequest(fixture(), "E"));
    expect(eOnly.status).toBe(404);
  });

  it("rejects a degraded A–D frozen payload instead of serving it as qualified", async () => {
    const validB = qualifiedFrozenPrediction();
    const degradedA = qualifiedFrozenPrediction();
    const pick = degradedA.top10[0]!;
    pick.status = "PROVISIONAL";
    pick.degraded = true;
    pick.degradationReason = "Strict Vault integrity evidence was missing.";

    dbMocks.snapshotRows = [
      snapshotRow("A", degradedA, 1, 95),
      snapshotRow("B", validB, 2, 80),
    ];

    const all = await POST(matchRequest(fixture(), "all"));
    const allBody = await all.json() as { rankings?: Record<string, unknown> };
    expect(all.status).toBe(200);
    expect(allBody.rankings?.A).toBeUndefined();
    expect(allBody.rankings?.B).toBeDefined();

    const aOnly = await POST(matchRequest(fixture(), "A"));
    expect(aOnly.status).toBe(404);
  });

  it("falls back to the newest pre-kickoff prediction row and never serves a post-kickoff recalculation", async () => {
    const preKickoff = qualifiedFrozenPrediction();
    preKickoff.generatedAt = "2026-12-10T09:00:00.000Z";
    const postKickoffRecalc = qualifiedFrozenPrediction();
    postKickoffRecalc.generatedAt = "2026-12-10T17:00:00.000Z";
    // Mock rows arrive newest-first, matching the route's ORDER BY created_at DESC.
    dbMocks.predictionRows = [
      { rankingMode: "B", createdAt: new Date("2026-12-10T17:00:00Z"), result: postKickoffRecalc },
      { rankingMode: "B", createdAt: new Date("2026-12-10T09:00:00Z"), result: preKickoff },
    ];

    const response = await POST(matchRequest(fixture(), "B"));
    const body = await response.json() as {
      frozen?: boolean;
      rankingMode: string;
      prediction: EngineResult;
    };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(body.rankingMode).toBe("B");
    expect(body.prediction.generatedAt).toBe("2026-12-10T09:00:00.000Z");
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(dbMocks.selectTables).toEqual(["snapshots", "predictions", "performanceLog"]);
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("returns an explicit error instead of recalculating when no pre-match record exists", async () => {
    const response = await POST(matchRequest(fixture(), "all"));
    const body = await response.json() as { error?: string; rankings?: unknown };

    expect(response.status).toBe(404);
    expect(body.error).toContain("No pre-match forecast was saved");
    expect(body.rankings).toBeUndefined();
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("freezes a stale pre-kickoff fixture whose kickoff time has already passed", async () => {
    dbMocks.snapshotRows = [snapshotRow("B", qualifiedFrozenPrediction())];
    const stale = { ...fixture(), state: "pre" as const };

    const response = await POST(matchRequest(stale, "B"));
    const body = await response.json() as { frozen?: boolean };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
  });

  it("freezes an in-play match when the pre-match record exists", async () => {
    dbMocks.snapshotRows = [snapshotRow("A", qualifiedFrozenPrediction())];
    const liveFixture = { ...fixture(), state: "in" as const };

    const response = await POST(matchRequest(liveFixture, "A"));
    const body = await response.json() as { frozen?: boolean };

    expect(response.status).toBe(200);
    expect(body.frozen).toBe(true);
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
  });

  it("keeps an in-play match live when no pre-match record was ever captured", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(noEvidencePrediction());
    const liveFixture = { ...fixture(), state: "in" as const };

    const response = await POST(matchRequest(liveFixture, "A"));
    const body = await response.json() as { frozen?: boolean; prediction?: EngineResult };

    expect(response.status).toBe(200);
    expect(body.frozen).toBeUndefined();
    expect(body.prediction).toBeDefined();
    expect(mocks.runEngineFromRealWithProfiles).toHaveBeenCalledTimes(1);
    // The hybrid policy probed the store before falling through to the engine.
    expect(dbMocks.selectTables).toContain("snapshots");
  });

  it("leaves the snapshot store untouched for upcoming matches", async () => {
    // A fully qualified upcoming run still only writes the learning log —
    // the immutable snapshot store is never consulted or written pre-kickoff
    // without ESPN's own confirmation of an upcoming fixture.
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(qualifiedFrozenPrediction());

    const response = await POST(matchRequest(upcomingFixture(), "A"));
    const body = await response.json() as { frozen?: boolean };

    expect(response.status).toBe(200);
    expect(body.frozen).toBeUndefined();
    expect(dbMocks.selectTables).toEqual([]);
    expect(dbMocks.insertTables).toEqual(["predictions"]);
    expect(mocks.runEngineFromRealWithProfiles).toHaveBeenCalledTimes(1);
  });

  it("loads frozen diagnostics from stored rows without engine or settlement writes", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();
    dbMocks.snapshotRows = [snapshotRow("B", qualifiedFrozenPrediction(), 41)];
    const request = new Request("http://localhost/api/match?ranking=all&diagnostic=frozen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: fixture() }),
    });
    let response: Response | undefined;
    let observations: ReturnType<typeof diagnosticObservations> = [];
    await runDiagnosticReadOnly("frozen", async () => {
      response = await POST(request);
      observations = [...diagnosticObservations()];
    }, { databaseClient: {} as PoolClient });

    expect(response?.status).toBe(200);
    const body = await response!.json() as { frozen?: boolean };
    expect(body.frozen).toBe(true);
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(mocks.fetchSummary).not.toHaveBeenCalled();
    expect(vi.mocked(scheduleEnsureSettled)).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
    expect(observations.some((observation) =>
      observation.kind === "frozen.source" && observation.data.snapshotId === 41
    )).toBe(true);
  });

  it("runs live diagnostics through the engine while suppressing prediction persistence", async () => {
    vi.mocked(scheduleEnsureSettled).mockClear();
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(qualifiedFrozenPrediction());
    const request = new Request("http://localhost/api/match?ranking=B&diagnostic=live&refresh=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: upcomingFixture() }),
    });
    let response: Response | undefined;
    let suppressed: ReturnType<typeof diagnosticSuppressedWrites> = [];
    let observations: ReturnType<typeof diagnosticObservations> = [];
    await runDiagnosticReadOnly("live", async () => {
      response = await POST(request);
      suppressed = [...diagnosticSuppressedWrites()];
      observations = [...diagnosticObservations()];
    }, { databaseClient: {} as PoolClient });

    expect(response?.status).toBe(200);
    expect(mocks.loadRealEngineInputs).toHaveBeenCalledWith(
      expect.anything(), undefined, expect.objectContaining({ forceRefresh: true, readOnly: true }),
    );
    expect(mocks.runEngineFromRealWithProfiles).toHaveBeenCalledTimes(1);
    expect(dbMocks.insertTables).toEqual([]);
    expect(vi.mocked(scheduleEnsureSettled)).not.toHaveBeenCalled();
    expect(suppressed.some((write) => write.operation === "predictions.insert")).toBe(true);
    expect(observations.some((observation) =>
      observation.kind === "route.withhold" && observation.data.withheld === false
    )).toBe(true);
  });

  it("does not evaluate a finished fixture during a live diagnostic", async () => {
    mocks.runEngineFromRealWithProfiles.mockResolvedValue(qualifiedFrozenPrediction());
    const finished = {
      ...upcomingFixture(),
      state: "post" as const,
      home: { ...upcomingFixture().home, score: "2" },
      away: { ...upcomingFixture().away, score: "1" },
    };
    const request = new Request("http://localhost/api/match?ranking=B&diagnostic=live", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: finished }),
    });
    let suppressed: ReturnType<typeof diagnosticSuppressedWrites> = [];
    await runDiagnosticReadOnly("live", async () => {
      const response = await POST(request);
      expect(response.status).toBe(200);
      suppressed = [...diagnosticSuppressedWrites()];
    }, { databaseClient: {} as PoolClient });

    expect(mocks.evaluateFinishedMatch).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
    expect(suppressed.some((write) => write.kind === "settlement" && write.operation.includes("evaluateFinishedMatch"))).toBe(true);
  });

  it("refuses a diagnostic URL without a read-only transaction scope", async () => {
    const request = new Request("http://localhost/api/match?ranking=B&diagnostic=live", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: upcomingFixture() }),
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(mocks.runEngineFromRealWithProfiles).not.toHaveBeenCalled();
    expect(dbMocks.insertTables).toEqual([]);
  });
});
