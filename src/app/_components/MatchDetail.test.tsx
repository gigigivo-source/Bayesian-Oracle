/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult, Market } from "@/lib/engine/types";
import type { FixtureLite } from "@/lib/espn";
import { MatchDetail } from "./MatchDetail";

const fixture: FixtureLite = {
  id: "null-safe-match-detail",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: "2026-12-05T15:00:00Z",
  state: "pre",
  statusDetail: "Scheduled",
  venue: null,
  neutralSite: false,
  home: {
    id: "home",
    name: "Home FC",
    shortName: "Home",
    abbrev: "HOM",
    logo: null,
    color: null,
    score: null,
    homeAway: "home",
  },
  away: {
    id: "away",
    name: "Away FC",
    shortName: "Away",
    abbrev: "AWY",
    logo: null,
    color: null,
    score: null,
    homeAway: "away",
  },
};

const missingDataPick = {
  id: "missing-goals-over-2-5",
  name: "Total Goals Over 2.5",
  family: "Goals",
  selection: "Over 2.5",
  hitRate: null,
  ciLower: null,
  ciUpper: null,
  ciWidth: null,
  fairOddsBest: null,
  fairOddsWorst: null,
  mqs: null,
  grade: "D",
  confidence: "LOW",
  disagreementIndex: null,
  rejected: false,
  niche: false,
  factors: { calibration: Number.NaN },
  compositeScore: null,
} as unknown as Market;

const prediction = {
  match: {
    homeTeam: "Home FC",
    awayTeam: "Away FC",
    venue: "Home FC (Home)",
    venueType: "HOME",
    date: "2026-12-05",
    timeUtc: "15:00 UTC",
    tournamentStage: "League Match",
    refereeName: "Not reported by feed",
    weatherForecast: "No weather feed integrated",
    keyInjuryFlags: [],
    dataCompletenessScore: 0,
    fallbackMode: true,
  },
  input: { auto: true, match: "Home FC vs Away FC", league: "Premier League", date: "2026-12-05" },
  lambdas: { "λ Home Goals": null },
  lambdaStatuses: { "λ Home Goals": { status: "insufficient_data", reason: "No xG or form evidence." } },
  omittedMarketFamilies: [],
  deepStats: null,
  agents: [],
  markets: [missingDataPick],
  top1: [],
  top3: [],
  top5: [],
  top10: [missingDataPick],
  registryFallback: true,
  safeMode: [],
  ultraSafe: [],
  rejected: [],
  familyCounts: { Goals: 1 },
  totalMarkets: 1,
  qualifiedMarkets: 1,
  calibrationNotes: [],
  generatedAt: "2026-12-05T15:00:00.000Z",
} as unknown as EngineResult;

const partialValueBet = {
  market: { name: "Total Goals Over 2.5", selection: "Over 2.5", hitRate: null, family: "Goals" },
  oracleProbability: null,
  bookImpliedProbability: null,
  valueEdge: 0.12,
  bookDecimalOdds: null,
  kellyStake: null,
  expectedROI: null,
  clvDirection: null,
  provider: "test feed",
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function rankingsCache(): Map<string, unknown> {
  return (globalThis as typeof globalThis & {
    __matchDetailRankingsCache: Map<string, unknown>;
  }).__matchDetailRankingsCache;
}

describe("MatchDetail null-safe rendering", () => {
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    rankingsCache().clear();
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    const payload = { prediction, boxscore: null, valueBets: [partialValueBet] };
    rankingsCache().set(fixture.id, {
      fixture,
      summary: null,
      bookOdds: null,
      multiBookOdds: [],
      rankings: { A: payload, B: payload, C: payload, D: payload },
      timestamp: Date.now(),
    });
    root = createRoot(container);
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("cached render should not fetch"))));
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
  });

  it("renders Insufficient Data states and keeps a null-valued market visible", async () => {
    await act(async () => {
      root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
    });

    const text = container?.textContent ?? "";
    expect(text).toContain("RANKED MARKET — VERIFY STATUS");
    expect(text).toContain("Normal qualification gates returned no conventional picks.");
    expect(text).toContain("Total Goals Over 2.5");
    expect(text).toContain("Over 2.5");
    expect(text).toContain("Insufficient Data");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Top 1: —");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    const factorToggle = Array.from(container?.querySelectorAll("button") ?? [])
      .find((button) => button.textContent?.includes("Show Ranking Factors"));
    expect(factorToggle).toBeDefined();
    await act(async () => {
      factorToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(container?.textContent).toContain("Insufficient Data");
    expect(container?.textContent).not.toContain("Top 1: —");
    expect(container?.textContent).not.toContain("NaN");
  });

  it("does not display a rejected registry market as Top-1", async () => {
    const rejectedPick = { ...missingDataPick, rejected: true, rejectReason: "Insufficient data" } as Market;
    const rejectedPrediction = {
      ...prediction,
      top1: [rejectedPick],
      top10: [rejectedPick],
      markets: [rejectedPick],
      rejected: [rejectedPick],
      registryFallback: true,
    } as EngineResult;
    const payload = { prediction: rejectedPrediction, boxscore: null, valueBets: [] };
    rankingsCache().set(fixture.id, {
      fixture,
      summary: null,
      bookOdds: null,
      multiBookOdds: [],
      rankings: { A: payload, B: payload, C: payload, D: payload },
      timestamp: Date.now(),
    });

    await act(async () => {
      root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
    });

    const text = container?.textContent ?? "";
    expect(text).toContain("Top 1: No eligible non-rejected market");
    expect(text).toContain("Insufficient Data — no eligible top pick is available for this match.");
    expect(text).not.toContain("RANKED MARKET — VERIFY STATUS");
    expect(text).not.toContain("Top 1: —");
  });
});
