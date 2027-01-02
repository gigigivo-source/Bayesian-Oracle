/* @vitest-environment happy-dom */
// SAFEST LOCK card contract (modes A–D) vs the untouched Vault card (mode E):
// · lock present  → "SAFEST LOCK · calibrated [X.XX]" + Margin of Safety block
// · lock null with a served Top-10 → "NO SAFE LOCK THIS MATCH" (abstention)
// · lock ≠ list #1 → divergence note "Listed #N — chosen on margin of safety"
// · mode E renders the Vault card exactly as before — no lock branding.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineResult, RankEVaultStatus, SafestLock } from "@/lib/engine/types";
import type { FixtureLite } from "@/lib/espn";
import { MatchDetail } from "./MatchDetail";

const fixture: FixtureLite = {
  id: "lock-event",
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

function pick(id: string, hitRate: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Total Goals O/U ${id}`,
    selection: "Over 0.5",
    family: "Goals",
    hitRate,
    grade: "A",
    ciLower: hitRate - 0.05,
    ciUpper: Math.min(1, hitRate + 0.05),
    rejected: false,
    ...extra,
  } as unknown as EngineResult["markets"][number];
}

function lockFixture(): EngineResult {
  const lockMarket = pick("lock-market", 0.94, { name: "Total Goals O/U 0.5" });
  const lock: SafestLock = {
    market: lockMarket,
    rank: 2,
    buffer: 2.3,
    sigma: 1.6733,
    pModel: 0.94,
    pWorst: 0.8995,
    calibrated: 0.7896,
    lambda: 2.8,
    line: 0.5,
    unit: "goals",
    band: 0,
    model: "poisson",
  };
  return {
    match: {
      homeTeam: "Home FC",
      awayTeam: "Away FC",
      dataCompletenessScore: 82,
      fallbackMode: false,
    },
    input: { match: "Home FC vs Away FC", date: "2026-12-19" },
    lambdas: { "λ Home Goals": 1.8, "λ Away Goals": 1.0 },
    agents: [],
    markets: [lockMarket],
    top1: [pick("list-1", 0.96)],
    top3: [],
    top5: [],
    top10: [pick("list-1", 0.96), lockMarket],
    lock,
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: { Goals: 2 },
    totalMarkets: 2,
    qualifiedMarkets: 2,
    calibrationNotes: ["Frozen before kickoff."],
    generatedAt: "2026-12-19T09:00:00.000Z",
  } as unknown as EngineResult;
}

function responseFor(prediction: EngineResult) {
  const ranking = { prediction, boxscore: null, valueBets: [] };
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

async function mountMatchDetail(response: unknown): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/live-centre") || String(input).includes("/api/boxscore")) {
        return { json: async () => ({ error: "not available in tests" }) };
      }
      return { json: async () => response };
    }),
  );
  await act(async () => {
    root?.render(createElement(MatchDetail, { fixture, onClose: vi.fn() }));
    await flushPromises();
  });
  return container?.textContent ?? "";
}

describe("MatchDetail SAFEST LOCK card", () => {
  it("renders the calibrated lock card with the Margin of Safety block and divergence note", async () => {
    const text = await mountMatchDetail(responseFor(lockFixture()));
    expect(text).toContain("SAFEST LOCK · calibrated 0.79");
    expect(text).toContain("Total Goals O/U 0.5");
    expect(text).toContain("Margin of Safety");
    expect(text).toContain("2.3 goals headroom");
    expect(text).toContain("Worst-case p");
    // Lock sits at #2 of the served Top-10 → divergence note, not a hidden swap.
    expect(text).toContain("Listed #2 — chosen on margin of safety");
    expect(text).not.toContain("NO SAFE LOCK THIS MATCH");
    expect(text).not.toContain("HIGH-LIKELIHOOD TOP PICK");
  });

  it("renders NO SAFE LOCK THIS MATCH when the derivation abstains", async () => {
    const prediction = lockFixture();
    prediction.lock = null;
    const text = await mountMatchDetail(responseFor(prediction));
    expect(text).toContain("NO SAFE LOCK THIS MATCH");
    expect(text).toContain("abstains rather than");
    expect(text).not.toContain("SAFEST LOCK");
  });

  it("keeps the Vault card unchanged in mode E (no lock branding)", async () => {
    window.localStorage.setItem("rankingMode", "E");
    const prediction = lockFixture();
    const vaultStatus: RankEVaultStatus = {
      qualified: true,
      passedGates: 4,
      totalGates: 4,
      unanimousTop1: true,
      lambdaDivergence: true,
      valueEdge: true,
      favorableMovement: true,
      failedGates: [],
      impliedProbability: 0.5,
      modelEdge: 0.1,
    };
    prediction.top1 = [pick("vault-1", 0.9, { rankEStatus: vaultStatus })];
    const text = await mountMatchDetail(responseFor(prediction));
    expect(text).toContain("VAULT-QUALIFIED TOP PICK");
    expect(text).not.toContain("SAFEST LOCK");
    expect(text).not.toContain("NO SAFE LOCK");
  });

  it("renders missing A–D unanimity as UNKNOWN and 0/4, never as a pass", async () => {
    window.localStorage.setItem("rankingMode", "E");
    const prediction = lockFixture();
    const vaultStatus: RankEVaultStatus = {
      qualified: false,
      passedGates: 0,
      totalGates: 4,
      unanimousTop1: "UNKNOWN",
      lambdaDivergence: false,
      valueEdge: false,
      favorableMovement: false,
      failedGates: ["Rank A–D Top-1 evidence unavailable; unanimity not evaluated (UNKNOWN)"],
      impliedProbability: null,
      modelEdge: null,
    };
    prediction.top1 = [pick("vault-unknown", 0.9, {
      rankEStatus: vaultStatus,
      factors: {
        "Unanimous Rank A-D Top 1": 0,
        "Extreme λ divergence": 0,
        "Model edge ≥20 percentage points": 0,
        "Odds not drifting against selection": 0,
      },
    })];

    const text = await mountMatchDetail(responseFor(prediction));
    expect(text).toContain("PROVISIONAL VAULT TOP PICK");
    expect(text).toContain("0/4 GATES");
    expect(text).toContain("Unanimous Rank A–D Top 1: UNKNOWN");
    expect(text).toContain("not counted as passed");
  });

  it("renders no crown card when the Top-10 is empty and there is no lock", async () => {
    const prediction = lockFixture();
    prediction.lock = null;
    prediction.top10 = [];
    const text = await mountMatchDetail(responseFor(prediction));
    expect(text).not.toContain("SAFEST LOCK");
    expect(text).not.toContain("NO SAFE LOCK THIS MATCH");
  });
});
