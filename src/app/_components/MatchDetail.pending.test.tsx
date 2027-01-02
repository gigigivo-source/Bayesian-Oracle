/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult } from "@/lib/engine/types";
import type { FixtureLite } from "@/lib/espn";
import { MatchDetail } from "./MatchDetail";

const fixture: FixtureLite = {
  id: "pending-cache-event",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: "2026-12-20T15:00:00Z",
  state: "pre",
  statusDetail: "Scheduled",
  venue: null,
  neutralSite: false,
  home: {
    id: "home-id",
    name: "Home FC",
    shortName: "Home FC",
    abbrev: "HOM",
    logo: null,
    color: null,
    score: null,
    homeAway: "home",
  },
  away: {
    id: "away-id",
    name: "Away FC",
    shortName: "Away FC",
    abbrev: "AWA",
    logo: null,
    color: null,
    score: null,
    homeAway: "away",
  },
};

function pendingResponse(status: "pending" | "rank-only") {
  const prediction = {
    match: { homeTeam: "Home FC", awayTeam: "Away FC", dataCompletenessScore: 20, fallbackMode: true },
    input: { match: "Home FC vs Away FC", date: "2026-12-20" },
    lambdas: {},
    deepStats: {
      homeXg: 1.2,
      awayXg: 1.1,
      homeXga: null,
      awayXga: null,
      homeShotsAvg: null,
      awayShotsAvg: null,
      homeGfAvg: 0,
      homeGaAvg: 0,
      awayGfAvg: 0,
      awayGaAvg: 0,
      homeSotAvg: 0,
      awaySotAvg: 0,
      homeCornersAvg: 0,
      awayCornersAvg: 0,
      homeCardsAvg: 0,
      awayCardsAvg: 0,
      homeFoulsAvg: 0,
      awayFoulsAvg: 0,
      homePossessionPct: 50,
      awayPossessionPct: 50,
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
        hasUsableEvidence: status === "rank-only",
        dataQuality: status === "rank-only" ? "Mixed" : "Synthetic",
        status,
        reason: "Eligible source requests are still pending.",
        statsLookup: {
          status: "deferred",
          reason: "Canonical providers have not completed.",
          sourcesAttempted: [],
          sourcesContributed: [],
          fieldStatuses: { team_xG: "deferred" },
        },
      },
    },
    agents: [],
    markets: [],
    rankOnlyMarkets: status === "rank-only" ? [{
      id: "rank-only-market",
      name: "Total Goals Over 2.5",
      family: "Goals",
      selection: "Over",
      hitRate: 0.58,
    } as unknown as EngineResult["markets"][number]] : [],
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
    generatedAt: "2026-12-12T00:00:00.000Z",
  } as unknown as EngineResult;

  const ranking = { prediction, boxscore: null, valueBets: [] };
  return {
    fixture,
    summary: null,
    bookOdds: null,
    multiBookOdds: [],
    rankings: { A: ranking, B: ranking, C: ranking, D: ranking, E: ranking },
  };
}

function settledResponse() {
  const response = pendingResponse("rank-only");
  for (const { prediction } of Object.values(response.rankings)) {
    const provenance = prediction.deepStats?.provenance;
    if (!provenance) continue;
    provenance.status = "rank-only";
    provenance.statsLookup = {
      status: "exhausted",
      reason: "Eligible canonical providers completed.",
      sourcesAttempted: ["StatsBomb"],
      sourcesContributed: [],
      fieldStatuses: { team_xG: "exhausted" },
    };
  }
  return response;
}

function qualifiedProvisionalResponse() {
  const response = pendingResponse("rank-only");
  const candidate = {
    ...response.rankings.A.prediction.rankOnlyMarkets![0]!,
    id: "statistical-fallback",
    status: "PROVISIONAL",
    degraded: true,
    degradationReason: "Strict Vault integrity evidence was missing; existing statistical scores were reused.",
  } as EngineResult["markets"][number];

  for (const { prediction } of Object.values(response.rankings)) {
    const provenance = prediction.deepStats?.provenance;
    if (!provenance) continue;
    provenance.status = "qualified";
    provenance.hasUsableEvidence = true;
    provenance.dataQuality = "Real";
    provenance.reason = null;
    provenance.advancedEvidence.qualified = true;
    provenance.statsLookup = {
      status: "exhausted",
      reason: "Eligible canonical providers completed.",
      sourcesAttempted: ["StatsBomb"],
      sourcesContributed: ["StatsBomb"],
      fieldStatuses: { team_xG: "exhausted" },
    };
    prediction.markets = [candidate];
    prediction.rankOnlyMarkets = [];
    prediction.top1 = [candidate];
    prediction.top3 = [candidate];
    prediction.top5 = [candidate];
    prediction.top10 = [candidate];
    prediction.totalMarkets = 1;
    prediction.qualifiedMarkets = 1;
  }
  return response;
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let mockedStatus: "pending" | "rank-only" = "pending";

beforeEach(() => {
  mockedStatus = "pending";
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
  vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => pendingResponse(mockedStatus) })));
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

describe("MatchDetail Rank E empty state", () => {
  it("shows the no-eligible-candidates state when no market survives basic screening", async () => {
    await mountMatchDetail();
    const vaultChip = [...(container?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent?.trim() === "Vault E");

    expect(vaultChip).toBeDefined();
    await act(async () => {
      vaultChip?.click();
      await flushPromises();
    });

    expect(container?.textContent).toContain("RANK E · VAULT SHORTLIST");
    expect(container?.textContent).toContain("NO ELIGIBLE CANDIDATES");
    expect(container?.textContent).toContain("no non-rejected, verifiable market above its shared calibration floor");
  });

  it("shows Rank E's provisional shortlist in the rank-only surface with failed gates", async () => {
    const response = pendingResponse("rank-only");
    const candidate = {
      id: "vault-provisional",
      name: "Total Goals O/U 2.5",
      family: "goals",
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
      factors: {
        "Unanimous Rank A-D Top 1": 1,
        "Extreme λ divergence": 1,
        "Model edge ≥20 percentage points": 0,
        "Odds not drifting against selection": 1,
      },
      rankEStatus: {
        qualified: false,
        passedGates: 3,
        totalGates: 4,
        unanimousTop1: true,
        lambdaDivergence: true,
        valueEdge: false,
        favorableMovement: true,
        failedGates: ["direct model edge is below 20 percentage points"],
        impliedProbability: 0.6,
        modelEdge: 0.12,
      },
    } satisfies EngineResult["markets"][number];
    response.rankings.E.prediction.rankOnlyMarkets = [candidate];
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => response })));

    await mountMatchDetail();
    const vaultChip = [...(container?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent?.trim() === "Vault E");
    await act(async () => {
      vaultChip?.click();
      await flushPromises();
    });

    expect(container?.textContent).toContain("RANK-ONLY CANDIDATES");
    expect(container?.textContent).toContain("PROVISIONAL VAULT CANDIDATE · 3/4 GATES");
    expect(container?.textContent).toContain("direct model edge is below 20 percentage points");
    expect(container?.textContent).toContain("Informational only—not a Vault-qualified bet; outcomes are not guaranteed.");
    expect(container?.textContent).not.toContain("NO ELIGIBLE CANDIDATES");
  });
});

describe("MatchDetail A–D statistical fallback", () => {
  it("renders a visual warning and withholds the qualified Top-10 banner", async () => {
    const response = qualifiedProvisionalResponse();
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => response })));

    await mountMatchDetail();

    expect(container?.textContent).toContain("PROVISIONAL · STATISTICAL FALLBACK");
    expect(container?.textContent).toContain("Strict Vault integrity evidence was missing");
    expect(container?.textContent).toContain("Informational only—not Vault-qualified");
    expect(container?.textContent).toContain("PROVISIONAL TOP PICK · NO SAFE LOCK");
    expect(container?.textContent).not.toContain("HIGH-LIKELIHOOD TOP PICK");
    expect(container?.querySelectorAll('[data-testid="provisional-degradation"]').length).toBeGreaterThan(0);
  });

  it("shows the fallback reason in the withheld rank-only surface", async () => {
    const response = pendingResponse("rank-only");
    const candidate = {
      ...response.rankings.A.prediction.rankOnlyMarkets![0]!,
      status: "PROVISIONAL",
      degraded: true,
      degradationReason: "No directly matched current bookmaker quote; not Vault-qualified.",
    } as EngineResult["markets"][number];
    for (const { prediction } of Object.values(response.rankings)) {
      prediction.rankOnlyMarkets = [candidate];
    }
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => response })));

    await mountMatchDetail();

    expect(container?.textContent).toContain("PROVISIONAL STATISTICAL FALLBACK");
    expect(container?.textContent).toContain("No directly matched current bookmaker quote");
    expect(container?.textContent).toContain("Informational only—not Vault-qualified");
  });
});

describe("MatchDetail bookmaker odds rendering", () => {
  it("states explicitly when no odds source returned a quote", async () => {
    await mountMatchDetail();

    expect(container?.textContent).toContain("No bookmaker quote returned");
    expect(container?.textContent).toContain("No bookmaker odds were returned for this fixture.");
  });

  it("renders enriched named-bookmaker odds when ESPN summary and fixture odds are absent", async () => {
    const response = {
      ...pendingResponse("rank-only"),
      bookOdds: { provider: "Pinnacle", homeML: -120, drawML: 240, awayML: 320 },
      multiBookOdds: [],
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => response })));

    await mountMatchDetail();

    expect(container?.textContent).toContain("Pinnacle");
    expect(container?.textContent).toContain("-120");
    expect(container?.textContent).toContain("+240");
    expect(container?.textContent).not.toContain("Pure statistical model mode active.");
  });

  it("renders decimal multi-book quotes when no single named quote is available", async () => {
    const response = {
      ...pendingResponse("rank-only"),
      bookOdds: null,
      multiBookOdds: [{ bookmaker: "Betfair", homeOdds: 1.91, drawOdds: 3.5, awayOdds: 4.2 }],
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => response })));

    await mountMatchDetail();

    expect(container?.textContent).toContain("Betfair");
    expect(container?.textContent).toContain("Decimal odds");
    expect(container?.textContent).toContain("1.91");
    expect(container?.textContent).toContain("3.50");
    expect(container?.textContent).toContain("4.20");
    expect(container?.textContent).not.toContain("Pure statistical model mode active.");
  });
});

describe("MatchDetail deferred-response retry", () => {
  it.each(["pending", "rank-only"] as const)(
    "does not retain a %s result with deferred providers and retries automatically",
    async (status) => {
      mockedStatus = status;
      const fetchMock = vi.mocked(fetch);

      await mountMatchDetail();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(container?.textContent).toContain("Canonical provider status: pending");
      if (status === "rank-only") {
        expect(container?.textContent).toContain("RANK-ONLY CANDIDATES — PROVIDER LOOKUP PENDING");
        expect(container?.textContent).toContain("Not betting-qualified");
        expect(container?.textContent).toContain("retries automatically while open");
        expect(container?.textContent).not.toContain("HIGH-LIKELIHOOD TOP PICK");
        expect(container?.textContent).not.toContain("TOP 10 HIGHEST HIT RATE MARKETS");
      }

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        await flushPromises();
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        root?.unmount();
      });
      root = createRoot(container!);
      await mountMatchDetail();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("stops automatic retries when the providers have settled", async () => {
    let responseIndex = 0;
    const fetchMock = vi.fn(async () => {
      const payload = responseIndex === 0 ? pendingResponse("pending") : settledResponse();
      responseIndex += 1;
      return { json: async () => payload };
    });
    vi.stubGlobal("fetch", fetchMock);

    await mountMatchDetail();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await flushPromises();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container?.textContent).toContain("RANK-ONLY CANDIDATES — LOW CONFIDENCE");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      await flushPromises();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
