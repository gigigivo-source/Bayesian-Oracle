/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult, Market } from "@/lib/engine/types";
import { assessAdvancedMetricQualification } from "@/lib/engine/qualification";
import type { FixtureLite } from "@/lib/espn";
import { MOCK_ORACLE_FIELD_LIFECYCLE } from "./__fixtures__/oracleFieldLifecycle";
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
  statsFieldLifecycle: MOCK_ORACLE_FIELD_LIFECYCLE,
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

function observedLifecycleField(
  metric: "team_xG" | "team_xGA",
  sourceName: string,
  fetchMethod?: "python_scraper" | "local_dataset",
) {
  return {
    status: "observed",
    metric,
    observations: [{
      metric,
      value: 1.25,
      unit: "goals",
      measurement_basis: "rolling_average",
      subject: {
        entity_type: "team",
        canonical_team_id: "team:eng-1:home",
        canonical_competition_id: "competition:eng-1",
        canonical_event_id: "event:eng-1:mock",
        home_away_orientation: "home",
      },
      provenance: {
        source_name: sourceName,
        timestamp: "2026-12-05T12:00:00.000Z",
        as_of_date: "2026-12-04",
        measurement_basis: "rolling_average",
        sample_size: 5,
        ...(fetchMethod ? { fetch_method: fetchMethod } : {}),
      },
    }],
    failures: [],
    pending_source_names: [],
  };
}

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
    expect(text).toContain("Registry fallback status is visible for diagnosis only.");
    expect(text).toContain("Total Goals Over 2.5");
    expect(text).toContain("Over 2.5");
    expect(text).toContain("Insufficient Data");
    expect(text).toContain("Canonical stats source lifecycle");
    expect(text).toContain("1.45 xG");
    expect(text).toContain("1.60 xGA");
    expect(text).toContain("N/A (All eligible sources exhausted)");
    expect(text).toContain("Pending (Time budget expired, enriching in background)");
    expect(text).toContain("RANK-ONLY / LOW CONFIDENCE");
    expect(text).toContain("0/3 qualifying observed metrics; 2 required. No eligible live/Python-scraper provenance was reported.");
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

  it("qualifies only the primary Top-1 when two of three advanced metrics are observed from eligible sources", async () => {
    const lifecycle = {
      ...MOCK_ORACLE_FIELD_LIFECYCLE,
      team_xG: observedLifecycleField("team_xG", "API-Football"),
      team_xGA: observedLifecycleField("team_xGA", "OpenFootAPI", "python_scraper"),
    } as unknown as EngineResult["statsFieldLifecycle"];
    const primaryPick = {
      ...missingDataPick,
      inputEvidence: { status: "observed", lambdaFields: ["homeGoals"], sources: ["API-Football"] },
      qualification: { status: "betting-qualified", reason: "Server-qualified primary Top-1." },
    } as unknown as Market;
    const secondaryPick = {
      ...missingDataPick,
      id: "secondary-goals-pick",
      name: "Home FC Goals Over 0.5",
      qualification: { status: "rank-only", reason: "Only the primary Top-1 can be betting-qualified." },
    } as Market;
    const advancedMetrics = assessAdvancedMetricQualification({ statsFieldLifecycle: lifecycle });
    const qualifiedPrediction = {
      ...prediction,
      match: { ...prediction.match, fallbackMode: false, dataCompletenessScore: 92 },
      top1: [primaryPick],
      top10: [primaryPick, secondaryPick],
      registryFallback: false,
      rankOnlyRanking: false,
      statsFieldLifecycle: lifecycle,
      qualification: {
        status: "betting-qualified",
        reason: "Server-qualified primary Top-1.",
        advancedMetrics,
      },
      top10Criteria: {
        winner: null,
        winnerProbability: null,
        scoreline: null,
        scorelineProbability: null,
        dataQuality: "Real",
        available: false,
        reason: "No outcome market was supplied in this fixture response.",
      },
    } as unknown as EngineResult;
    const payload = { prediction: qualifiedPrediction, boxscore: null, valueBets: [] };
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

    const primaryBadge = container?.querySelector<HTMLElement>("#sec-top-pick [data-testid='pick-qualification-badge']");
    const rankedBadges = Array.from(container?.querySelectorAll<HTMLElement>("#sec-top-10 [data-testid='pick-qualification-badge']") ?? []);
    expect(primaryBadge?.dataset.qualification).toBe("betting-qualified");
    expect(rankedBadges.map((badge) => badge.dataset.qualification)).toEqual(["betting-qualified", "rank-only"]);
    expect(container?.textContent).toContain("2/3 qualifying observed metrics; 2 required: team_xG (API-Football [live]); team_xGA (OpenFootAPI [python_scraper])");
    expect(container?.textContent).toContain("BETTING-QUALIFIED");
    expect(container?.textContent).toContain("RANK-ONLY / LOW CONFIDENCE");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("does not promote a locally evidence-backed pick without explicit server qualification", async () => {
    const lifecycle = {
      ...MOCK_ORACLE_FIELD_LIFECYCLE,
      team_xG: observedLifecycleField("team_xG", "API-Football"),
      team_xGA: observedLifecycleField("team_xGA", "OpenFootAPI", "python_scraper"),
    } as unknown as EngineResult["statsFieldLifecycle"];
    const unqualifiedPick = {
      ...missingDataPick,
      inputEvidence: { status: "observed", lambdaFields: ["homeGoals"], sources: ["API-Football"] },
    } as unknown as Market;
    const payload = {
      prediction: {
        ...prediction,
        match: { ...prediction.match, fallbackMode: false, dataCompletenessScore: 92 },
        top1: [unqualifiedPick],
        top10: [unqualifiedPick],
        registryFallback: false,
        rankOnlyRanking: false,
        statsFieldLifecycle: lifecycle,
        top10Criteria: { dataQuality: "Real" },
      } as unknown as EngineResult,
      boxscore: null,
      valueBets: [],
    };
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

    const badge = container?.querySelector<HTMLElement>("#sec-top-pick [data-testid='pick-qualification-badge']");
    expect(badge?.dataset.qualification).toBe("rank-only");
    expect(container?.textContent).toContain("2/3 qualifying observed metrics; 2 required");
  });

  it("keeps a Real-quality Top-1 rank-only when only one eligible metric is observed", async () => {
    const lifecycle = {
      ...MOCK_ORACLE_FIELD_LIFECYCLE,
      team_xG: observedLifecycleField("team_xG", "API-Football"),
      team_xGA: observedLifecycleField("team_xGA", "Oracle Academy", "local_dataset"),
    } as unknown as EngineResult["statsFieldLifecycle"];
    const localShotBaseline = {
      homeSotAvg: 4.2,
      awaySotAvg: 3.1,
      provenance: {
        homeSotAvg: { source: "Oracle Academy", samples: 3, basis: "profile-mean" },
      },
      sources: [],
    } as unknown as EngineResult["deepStats"];
    const rankOnlyPrediction = {
      ...prediction,
      match: { ...prediction.match, fallbackMode: false, dataCompletenessScore: 92 },
      top1: [missingDataPick],
      top10: [missingDataPick],
      registryFallback: false,
      statsFieldLifecycle: lifecycle,
      deepStats: localShotBaseline,
      top10Criteria: {
        winner: null,
        winnerProbability: null,
        scoreline: null,
        scorelineProbability: null,
        dataQuality: "Real",
        available: false,
        reason: null,
      },
    } as unknown as EngineResult;
    const payload = { prediction: rankOnlyPrediction, boxscore: null, valueBets: [] };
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

    const badge = container?.querySelector<HTMLElement>("#sec-top-pick [data-testid='pick-qualification-badge']");
    expect(badge?.dataset.qualification).toBe("rank-only");
    expect(container?.textContent).toContain("1/3 qualifying observed metrics; 2 required: xG (API-Football [live])");
    expect(container?.textContent).toContain("Deep-stat threshold not met");
  });

  it("accepts directly reported shots-on-target as the third advanced metric", async () => {
    const lifecycle = {
      ...MOCK_ORACLE_FIELD_LIFECYCLE,
      team_xG: observedLifecycleField("team_xG", "API-Football"),
    } as unknown as EngineResult["statsFieldLifecycle"];
    const reportedShotStats = {
      homeSotAvg: 4.2,
      awaySotAvg: 3.1,
      provenance: {
        homeSotAvg: { source: "API-Football", samples: 5, basis: "reported-stat" },
      },
      sources: [],
    } as unknown as EngineResult["deepStats"];
    const primaryPick = {
      ...missingDataPick,
      inputEvidence: { status: "observed", lambdaFields: ["homeGoals"], sources: ["API-Football"] },
      qualification: { status: "betting-qualified", reason: "Server-qualified primary Top-1." },
    } as unknown as Market;
    const advancedMetrics = assessAdvancedMetricQualification({
      statsFieldLifecycle: lifecycle,
      deepStats: reportedShotStats,
    });
    const qualifiedPrediction = {
      ...prediction,
      match: { ...prediction.match, fallbackMode: false, dataCompletenessScore: 92 },
      top1: [primaryPick],
      top10: [primaryPick],
      registryFallback: false,
      rankOnlyRanking: false,
      statsFieldLifecycle: lifecycle,
      deepStats: reportedShotStats,
      qualification: {
        status: "betting-qualified",
        reason: "Server-qualified primary Top-1.",
        advancedMetrics,
      },
      top10Criteria: {
        winner: null,
        winnerProbability: null,
        scoreline: null,
        scorelineProbability: null,
        dataQuality: "Real",
        available: false,
        reason: null,
      },
    } as unknown as EngineResult;
    const payload = { prediction: qualifiedPrediction, boxscore: null, valueBets: [] };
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

    const badge = container?.querySelector<HTMLElement>("#sec-top-pick [data-testid='pick-qualification-badge']");
    expect(badge?.dataset.qualification).toBe("betting-qualified");
    expect(container?.textContent).toContain("2/3 qualifying observed metrics; 2 required: team_xG (API-Football [live]); shots_on_target (API-Football [live reported-stat])");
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

  it("renders lifecycle states instead of formatting null deep stats", async () => {
    const lifecycle = {
      ...MOCK_ORACLE_FIELD_LIFECYCLE,
      team_xG: {
        status: "exhausted",
        metric: "team_xG",
        n_a_reason: "all-eligible-sources-exhausted",
        failures: [],
      },
      team_xGA: {
        status: "deferred",
        metric: "team_xGA",
        reason: "global-deadline-expired",
        pending_source_names: ["Understat"],
        failures: [],
      },
      goals_scored: {
        status: "deferred",
        metric: "goals_scored",
        reason: "global-deadline-expired",
        pending_source_names: ["StatsBomb"],
        failures: [],
      },
      goals_conceded: {
        status: "exhausted",
        metric: "goals_conceded",
        n_a_reason: "all-eligible-sources-exhausted",
        failures: [],
      },
      corner_average_per_game: {
        status: "exhausted",
        metric: "corner_average_per_game",
        n_a_reason: "all-eligible-sources-exhausted",
        failures: [],
      },
    } as unknown as EngineResult["statsFieldLifecycle"];
    const nullDeepStats = {
      homeXg: null,
      awayXg: null,
      homeXga: null,
      awayXga: null,
      homeGfAvg: null,
      homeGaAvg: null,
      awayGfAvg: null,
      awayGaAvg: null,
      homeSotAvg: null,
      awaySotAvg: null,
      homeCornersAvg: null,
      awayCornersAvg: null,
      homeCardsAvg: null,
      awayCardsAvg: null,
      homeFoulsAvg: null,
      awayFoulsAvg: null,
      homePossessionPct: null,
      awayPossessionPct: null,
      marketHomeProb: null,
      marketDrawProb: null,
      marketAwayProb: null,
      sources: [],
    } as NonNullable<EngineResult["deepStats"]>;
    const predictionWithNullStats = {
      ...prediction,
      deepStats: nullDeepStats,
      statsFieldLifecycle: lifecycle,
    } as EngineResult;
    const payload = { prediction: predictionWithNullStats, boxscore: null, valueBets: [] };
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

    const dashboard = container?.querySelector<HTMLElement>("#sec-deep-stats");
    const rowValues = (label: string): [string | undefined, string | undefined] => {
      const row = Array.from(dashboard?.querySelectorAll<HTMLTableRowElement>("tbody tr") ?? [])
        .find((candidate) => candidate.children.item(1)?.textContent?.trim() === label);
      return [
        row?.children.item(0)?.querySelector("div")?.textContent?.trim(),
        row?.children.item(2)?.querySelector("div")?.textContent?.trim(),
      ];
    };

    expect(rowValues("Expected Goals (xG)")).toEqual(["N/A", "N/A"]);
    expect(rowValues("Expected Goals Against (xGA)")).toEqual(["Pending", "Pending"]);
    expect(rowValues("Goals Scored / Conceded per 90")).toEqual([
      "Pending / N/A",
      "Pending / N/A",
    ]);
    expect(rowValues("SOT per match")).toEqual(["Not reported", "Not reported"]);
    expect(rowValues("Corners per match")).toEqual(["N/A", "N/A"]);
  });

  it("renders the SSE source manifest and live context/Oracle events before applying rankings", async () => {
    rankingsCache().delete(fixture.id);
    const rankingPayload = { prediction, boxscore: null, valueBets: [] };
    const finalPayload = {
      fixture,
      summary: null,
      bookOdds: null,
      multiBookOdds: [],
      rankings: { A: rankingPayload, B: rankingPayload, C: rankingPayload, D: rankingPayload },
      partial: true,
      lifecycle: {
        deadline_ms: 300_000,
        elapsed_ms: 300_000,
        deadline_expired: true,
        fields: {
          summary: { status: "complete", label: "Complete" },
          recent_form: { status: "complete", label: "Complete" },
          live_stats: { status: "complete", label: "Complete" },
          bookmaker_odds: { status: "complete", label: "Complete" },
          real_match_enrichment: { status: "complete", label: "Complete" },
          ranking_modes: {
            A: { status: "complete", label: "Complete" },
            B: { status: "complete", label: "Complete" },
            C: { status: "complete", label: "Complete" },
            D: { status: "complete", label: "Complete" },
          },
          persistence: { status: "deferred", label: "Pending", reason: "global-deadline-expired" },
        },
      },
    };
    const events: Array<[string, unknown]> = [
      ["manifest", {
        budget_ms: 300_000,
        per_source_timeout_ms: 60_000,
        sources: [{
          id: "open-meteo",
          name: "Open-Meteo",
          group: "Context",
          integration: "public-api",
          status: "pending",
          message: "Registered public weather feed.",
          sourceNames: ["Open-Meteo"],
        }, {
          id: "api-football",
          name: "API-Football",
          group: "Live Statistics",
          integration: "rest-api",
          status: "pending",
          message: "Registered canonical statistics feed.",
          sourceNames: ["API-Football"],
        }],
      }],
      ["progress", { type: "phase", phase: "context", status: "fetching" }],
      ["progress", {
        type: "source-event",
        sourceEvent: { type: "source-started", source_name: "Open-Meteo" },
      }],
      ["progress", {
        type: "source-event",
        sourceEvent: {
          type: "source-result",
          source_name: "Open-Meteo",
          status: "succeeded",
          detail: "Open-Meteo supplied kickoff weather in Lusaka: 12°C.",
          data_points: 2,
        },
      }],
      ["progress", {
        type: "oracle-source-event",
        sourceEvent: {
          type: "wave-started",
          wave_number: 1,
          sources: [{ source_name: "API-Football", fields: ["team_xG"] }],
        },
      }],
      ["progress", {
        type: "oracle-source-event",
        sourceEvent: { type: "source-started", source_name: "API-Football", fields: ["team_xG"] },
      }],
      ["progress", {
        type: "oracle-source-event",
        sourceEvent: {
          type: "source-succeeded",
          source_name: "API-Football",
          fields: ["team_xG"],
          data_points: 2,
        },
      }],
      ["rankings", finalPayload],
      ["complete", { status: 200, partial: true, ranking: "all" }],
    ];
    const wire = events.map(([eventName, data]) =>
      `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`,
    ).join("");
    const bytes = new TextEncoder().encode(wire);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 37) {
          controller.enqueue(bytes.slice(offset, offset + 37));
        }
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })));

    await act(async () => {
      root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const text = container?.textContent ?? "";
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "/api/match?ranking=all",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "text/event-stream" }),
      }),
    );
    expect(text).toContain("Live Oracle Feed");
    expect(text).toContain("Open-Meteo supplied kickoff weather in Lusaka: 12°C.");
    expect(text).toContain("2 validated observation(s) accepted for team_xG.");
    expect(text).toContain("Wave 1 started for API-Football.");
    expect(text).toContain("Live source log");
    expect(text).toContain("Partial match response · deadline reached");
    expect(text).toContain("300000 ms / 300000 ms");
    expect(text).toContain("RANK-ONLY / LOW CONFIDENCE");
  });

  it("falls back to the JSON match response when no SSE stream is returned", async () => {
    rankingsCache().delete(fixture.id);
    const rankingPayload = { prediction, boxscore: null, valueBets: [] };
    const jsonPayload = {
      fixture,
      summary: null,
      bookOdds: null,
      multiBookOdds: [],
      rankings: { A: rankingPayload, B: rankingPayload, C: rankingPayload, D: rankingPayload },
      partial: false,
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(jsonPayload)));

    await act(async () => {
      root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const text = container?.textContent ?? "";
    expect(text).toContain("Live Oracle Feed");
    expect(text).toContain("The JSON response did not include a source manifest.");
    expect(text).toContain("Total Goals Over 2.5");
    expect(text).not.toContain("Failed to reach oracle.");
  });
});
