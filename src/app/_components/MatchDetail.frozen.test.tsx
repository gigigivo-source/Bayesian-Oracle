/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult } from "@/lib/engine/types";
import type { FixtureLite } from "@/lib/espn";
import { MatchDetail } from "./MatchDetail";

const fixture: FixtureLite = {
  id: "frozen-event",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: "2026-12-19T15:00:00Z",
  state: "post",
  statusDetail: "Full Time",
  venue: null,
  neutralSite: false,
  home: {
    id: "home-id",
    name: "Home FC",
    shortName: "Home FC",
    abbrev: "HOM",
    logo: null,
    color: null,
    score: "2",
    homeAway: "home",
  },
  away: {
    id: "away-id",
    name: "Away FC",
    shortName: "Away FC",
    abbrev: "AWA",
    logo: null,
    color: null,
    score: "1",
    homeAway: "away",
  },
};

/** Frozen pre-match payload as served by /api/match for a finished match. */
function frozenPrediction(): EngineResult {
  return {
    match: {
      homeTeam: "Home FC",
      awayTeam: "Away FC",
      dataCompletenessScore: 82,
      fallbackMode: false,
    },
    input: { match: "Home FC vs Away FC", date: "2026-12-19" },
    lambdas: { "λ Home Goals": 1.6, "λ Away Goals": 1.1 },
    deepStats: {
      homeXg: 1.6,
      awayXg: 1.1,
      homeXga: null,
      awayXga: null,
      homeShotsAvg: null,
      awayShotsAvg: null,
      homeGfAvg: 1.7,
      homeGaAvg: 1.1,
      awayGfAvg: 1.2,
      awayGaAvg: 1.3,
      homeSotAvg: 4.8,
      awaySotAvg: 4.1,
      homeCornersAvg: 5.2,
      awayCornersAvg: 4.4,
      homeCardsAvg: 1.8,
      awayCardsAvg: 2.1,
      homeFoulsAvg: 10.5,
      awayFoulsAvg: 11.2,
      homePossessionPct: 54,
      awayPossessionPct: 46,
      sources: [],
      provenance: {
        fields: { home: {}, away: {} },
        advancedEvidence: {
          home: { xg: true, xga: true, shots: true },
          away: { xg: true, xga: true, shots: true },
          minimumPerTeam: 2,
          requiredTotal: 4,
          observedTotal: 6,
          qualified: true,
          missing: [],
        },
        hasUsableEvidence: true,
        dataQuality: "Real",
        status: "qualified",
        reason: null,
        // Deliberately deferred: without the frozen flag this would trigger
        // the automatic pending-source refetch loop.
        statsLookup: {
          status: "deferred",
          reason: "Canonical providers are still loading.",
          sourcesAttempted: ["StatsBomb"],
          sourcesContributed: [],
          fieldStatuses: { team_xG: "deferred" },
        },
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
    calibrationNotes: ["Frozen before kickoff."],
    generatedAt: "2026-12-19T09:00:00.000Z",
  } as unknown as EngineResult;
}

function frozenResponse() {
  const ranking = { prediction: frozenPrediction(), boxscore: null, valueBets: [] };
  return {
    fixture,
    summary: null,
    bookOdds: null,
    multiBookOdds: [],
    rankings: { A: ranking, B: ranking, C: ranking, D: ranking, E: ranking },
    frozen: true,
    frozenCapturedAt: "2026-12-19T09:00:00.000Z",
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  window.localStorage.clear();
  const cache = (globalThis as typeof globalThis & {
    __matchDetailRankingsCache?: Map<string, unknown>;
  }).__matchDetailRankingsCache;
  cache?.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountMatchDetail(): Promise<void> {
  await act(async () => {
    root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
    await flushPromises();
  });
}

/** Shared non-empty Top-10 — the convergence signal the badge must catch. */
function sharedPick(id: string) {
  return {
    id,
    name: "Total Goals O/U 2.5",
    selection: "Over 2.5",
    family: "Goals",
    hitRate: 0.72,
    rejected: false,
  } as unknown as EngineResult["top10"][number];
}

/** All five modes returning the byte-identical Top-10 (thin data pool). */
function convergedResponse() {
  const base = frozenPrediction();
  base.top10 = [sharedPick("conv-pick")];
  const ranking = { prediction: base, boxscore: null, valueBets: [] };
  return {
    ...frozenResponse(),
    rankings: { A: ranking, B: ranking, C: ranking, D: ranking, E: ranking },
  };
}

/** Five present modes whose Top-10s genuinely differ. */
function distinctResponse() {
  const response = convergedResponse();
  const rankings = {} as typeof response.rankings;
  for (const mode of ["A", "B", "C", "D", "E"] as const) {
    const pred = frozenPrediction();
    pred.top10 = [{ ...sharedPick(`pick-${mode}`), id: `pick-${mode}`, name: `Distinct pick ${mode}` }];
    rankings[mode] = { prediction: pred, boxscore: null, valueBets: [] };
  }
  response.rankings = rankings;
  return response;
}

describe("MatchDetail immutable pre-match snapshot", () => {
  it("labels the frozen view and never retry-refreshes a deferred frozen payload", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      // Sub-panels (match centre, boxscore) hit their own endpoints — answer
      // with an error payload so they stay idle instead of consuming the
      // frozen rankings response.
      if (String(input).includes("/api/live-centre") || String(input).includes("/api/boxscore")) {
        return { json: async () => ({ error: "not available in tests" }) };
      }
      return { json: async () => frozenResponse() };
    });
    vi.stubGlobal("fetch", fetchMock);
    const matchCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/match")).length;

    await mountMatchDetail();
    expect(matchCalls()).toBe(1);
    expect(container?.textContent).toContain("IMMUTABLE PRE-MATCH SNAPSHOT");
    expect(container?.textContent).toContain("Captured Sat 19 Dec 2026, 09:00 UTC");
    expect(container?.textContent).toContain("DEEP STATISTICAL VECTOR");

    // A deferred provider note inside frozen data must not start the retry loop.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushPromises();
    });
    expect(matchCalls()).toBe(1);

    // …and the frozen entry stays cached across remounts.
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await mountMatchDetail();
    expect(matchCalls()).toBe(1);
  });

  it("shows an honest convergence badge when all five modes share one Top 10", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/live-centre") || String(input).includes("/api/boxscore")) {
        return { json: async () => ({ error: "not available in tests" }) };
      }
      return { json: async () => convergedResponse() };
    });
    vi.stubGlobal("fetch", fetchMock);

    await mountMatchDetail();

    expect(container?.textContent).toContain(
      "Modes converged — all five ranks returned the identical Top 10",
    );
    expect(container?.textContent).toContain("thin data pool");
  });

  it("stays silent when the five modes return genuinely distinct Top 10s", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/live-centre") || String(input).includes("/api/boxscore")) {
        return { json: async () => ({ error: "not available in tests" }) };
      }
      return { json: async () => distinctResponse() };
    });
    vi.stubGlobal("fetch", fetchMock);

    await mountMatchDetail();

    expect(container?.textContent).not.toContain("Modes converged");
  });

  it("does not flag empty Top-10s as convergence (withheld evidence, not a thin pool)", async () => {
    const response = convergedResponse();
    const rankings = {} as typeof response.rankings;
    for (const mode of ["A", "B", "C", "D", "E"] as const) {
      const pred = frozenPrediction();
      pred.top10 = [];
      rankings[mode] = { prediction: pred, boxscore: null, valueBets: [] };
    }
    response.rankings = rankings;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/live-centre") || String(input).includes("/api/boxscore")) {
        return { json: async () => ({ error: "not available in tests" }) };
      }
      return { json: async () => response };
    });
    vi.stubGlobal("fetch", fetchMock);

    await mountMatchDetail();

    expect(container?.textContent).not.toContain("Modes converged");
  });

  it("explains when the selected ranking mode has no frozen forecast", async () => {
    const response = frozenResponse();
    // Only mode A was captured before kickoff; the default selection is B.
    response.rankings = { A: response.rankings.A } as typeof response.rankings;
    const fetchMock = vi.fn(async () => ({ json: async () => response }));
    vi.stubGlobal("fetch", fetchMock);

    await mountMatchDetail();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container?.textContent).toContain("NO FROZEN FORECAST · RANKING MODE B");
    expect(container?.textContent).toContain("the engine will not be re-run with hindsight data");
    expect(container?.textContent).toContain("A (Classic)");
    expect(container?.textContent).not.toContain("DEEP STATISTICAL VECTOR");
  });
});
