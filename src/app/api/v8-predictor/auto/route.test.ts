import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetV8SnapshotStoreForTests } from "@/lib/v8-causal-snapshot/store";

const state = vi.hoisted(() => ({
  inputs: [] as unknown[],
  results: [] as unknown[],
  diagnostics: [] as Array<Record<string, unknown>>,
  model: { trainingFixtures: 2645 } as unknown,
  modelError: false,
  resolveCalls: 0,
  generateCalls: 0,
  crossCutoffDuringResolve: false,
  sync: vi.fn(),
  settle: vi.fn(),
}));

vi.mock("@/lib/engine", () => {
  throw new Error("V8 auto route must not import the V4 Engine entry point");
});

vi.mock("@/lib/espn", () => ({
  fetchScoreboard: vi.fn(),
  getCurrentMatchweek: vi.fn(),
}));

vi.mock("@/lib/v4-predictor-sources", () => ({
  fetchEspnFixtures: vi.fn().mockResolvedValue({
    fixtures: [{
      id: "m1",
      leagueSlug: "eng.1",
      leagueName: "Premier League",
      matchweek: 8,
      date: "2027-10-24T15:00:00Z",
      state: "pre",
      statusDetail: "Scheduled",
      venue: null,
      neutralSite: false,
      home: { name: "Arsenal FC", score: null, logo: null },
      away: { name: "Chelsea FC", score: null, logo: null },
    }],
    attempt: { ok: true },
  }),
  priceFromBzzoiro: vi.fn(),
}));

vi.mock("@/lib/v8-predictor-server", () => ({
  resolveV8SlateInputs: vi.fn(async (
    _fixtures: unknown,
    _names: unknown,
    _now: unknown,
    diagnostics?: Array<Record<string, unknown>>,
  ) => {
    state.resolveCalls += 1;
    if (state.crossCutoffDuringResolve) {
      vi.setSystemTime(new Date("2027-10-24T14:00:00.000Z"));
    }
    if (diagnostics) {
      state.diagnostics.forEach((diagnostic, index) => {
        diagnostics[index] = diagnostic;
      });
    }
    return state.inputs;
  }),
}));

vi.mock("@/lib/backtest/v8ProductionModel", () => ({
  getV8ProductionModel: vi.fn(() => {
    if (state.modelError) throw new Error("artifact unavailable");
    return state.model;
  }),
}));

vi.mock("@/lib/v8-predictor", () => ({
  generateV8Predictions: vi.fn((_fixtures: unknown, _inputs: unknown, model: unknown) => {
    state.generateCalls += 1;
    if (model) return state.results;
    return state.results.map(() => ({
      prediction: null,
      reason: "model_unavailable",
      diagnostics: null,
    }));
  }),
}));

vi.mock("@/lib/v4-predictor/autoPersistence", () => ({
  syncAutoRoutePredictions: state.sync,
  settleAutoRouteResults: state.settle,
}));

import { GET } from "./route";

const MARKET = {
  home: 2.2,
  draw: 3.4,
  away: 3.1,
  bookmaker: "Bet365",
  observedAt: "2027-10-24T13:30:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities: [0.4243156199677939, 0.2745571658615137, 0.30112721417069244],
  overround: 1 / 2.2 + 1 / 3.4 + 1 / 3.1,
};

const READY = {
  prediction: {
    Match: "Arsenal vs Chelsea",
    Category: "V8: NO-CHEAT ENSEMBLE",
    Prediction: "2-1",
    Target_Pts: 20,
  },
  reason: null,
  diagnostics: {
    expectedPoints: 12.5,
    outcomeProbability: 0.56,
    exactProbability: 0.21,
    homeMean: 1.4,
    awayMean: 0.8,
    ensembleWeight: 0.5,
  },
};

describe("GET /api/v8-predictor/auto", () => {
  beforeEach(() => {
    resetV8SnapshotStoreForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-10-24T13:45:00.000Z"));
    state.inputs = [{
      homeXg: 1.4,
      awayXg: 0.8,
      features: [
        1.4, 1, 1, 1, 5, 0.8, 1, 1, 1, 5,
        ...MARKET.probabilities.map((probability) => Math.log(probability)),
      ],
      market: MARKET,
      causalObservedAt: [
        MARKET.observedAt,
        ...Array.from({ length: 10 }, (_, index) => `2027-10-24T12:${String(50 + index).padStart(2, "0")}:00.000Z`),
      ],
    }];
    state.results = [READY];
    state.diagnostics = [];
    state.modelError = false;
    state.resolveCalls = 0;
    state.generateCalls = 0;
    state.crossCutoffDuringResolve = false;
    state.sync.mockReset();
    state.settle.mockReset();
    state.sync.mockResolvedValue({ status: "persisted" });
    state.settle.mockResolvedValue({ status: "skipped" });
  });

  it("uses the V8 engine and writes a V8-namespaced complete snapshot", async () => {
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ week: 8, engine: "v8" });
    expect(body.snapshot).toMatchObject({
      earliestKickoffAt: "2027-10-24T15:00:00.000Z",
      cutoffAt: "2027-10-24T14:00:00.000Z",
      locked: false,
    });
    expect(body.fixtures[0].form).toEqual({ home: null, away: null });
    expect(body.fixtures[0]).toMatchObject({
      category: "V8: NO-CHEAT ENSEMBLE",
      prediction: "2-1",
      targetPts: 20,
      status: "ready",
      v8: { expectedPoints: 12.5, outcomeProbability: 0.56 },
      market: { bookmaker: "Bet365", timestampBasis: "client-observed-response" },
    });
    expect(state.sync).toHaveBeenCalledOnce();
    expect(state.sync.mock.calls[0]?.[0]).toMatchObject({
      week: 8,
      model: "v8",
      predictions: [expect.objectContaining({ Category: "V8: NO-CHEAT ENSEMBLE" })],
    });
  });

  it("returns selected and skipped bookmaker diagnostics in the V8 response", async () => {
    state.diagnostics = [{
      fixtureId: "m1",
      selectedBookmaker: "Bet365",
      skippedBookmakers: [{
        bookmaker: "Incomplete Book",
        reason: "incomplete_h2h",
        missingSelections: ["draw", "away"],
      }],
      issues: [],
    }];

    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    const body = await response.json();
    expect(body.fixtures[0].marketDiagnostics).toEqual(state.diagnostics[0]);
  });

  it("suppresses an unavailable model rather than returning a 500", async () => {
    state.modelError = true;
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      category: "V8: SUPPRESSED",
      prediction: null,
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "prediction_unavailable",
      v8: null,
      market: null,
    });
    expect(state.sync).not.toHaveBeenCalled();
  });

  it("does not persist a raw pick attached to a suppressed snapshot row", async () => {
    state.inputs = [null];
    // A mocked engine result must not bypass the row's missing-market state.
    state.results = [READY];
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      category: "V8: SUPPRESSED",
      prediction: null,
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "causal_input_unavailable",
      v8: null,
      market: null,
    });
    expect(state.sync).not.toHaveBeenCalled();
  });

  it("rejects a market-only causal audit even when the engine returns a pick", async () => {
    state.inputs = [{
      homeXg: 1.4,
      awayXg: 0.8,
      features: [
        1.4, 1, 1, 1, 5, 0.8, 1, 1, 1, 5,
        ...MARKET.probabilities.map((probability) => Math.log(probability)),
      ],
      market: MARKET,
      causalObservedAt: [MARKET.observedAt],
    }];
    state.results = [READY];
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      prediction: null,
      category: "V8: SUPPRESSED",
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "causal_input_unavailable",
      v8: null,
      market: null,
    });
    expect(body.fixtures[0].marketDiagnostics.selectedBookmaker).toBeNull();
    expect(state.sync).not.toHaveBeenCalled();
  });

  it("returns suppressed without a fallback or a new snapshot", async () => {
    state.inputs = [null];
    state.results = [{ prediction: null, reason: "input_unavailable", diagnostics: null }];
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      prediction: null,
      category: "V8: SUPPRESSED",
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "causal_input_unavailable",
      v8: null,
      market: null,
    });
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).not.toHaveBeenCalled();
  });

  it("does not expose legacy fallback diagnostics in suppressed V8 states", async () => {
    state.inputs = [null];
    state.results = [{
      prediction: null,
      reason: "input_unavailable",
      diagnostics: null,
      source: "supersport-causal-csv",
      superSport: {
        status: "unavailable",
        reason: "fallback_unavailable",
        reasons: ["offline"],
        provenance: null,
      },
    }];
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    const body = await response.json();
    expect(body.engine).toBe("v8");
    expect(body.fixtures[0]).toMatchObject({
      category: "V8: SUPPRESSED",
      prediction: null,
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "causal_input_unavailable",
      v8: null,
      market: null,
    });
    expect(body.fixtures[0]).not.toHaveProperty("source");
    expect(body.fixtures[0]).not.toHaveProperty("superSport");
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).not.toHaveBeenCalled();
  });

  it("reuses one immutable snapshot on cache hits and freezes it at the cutoff", async () => {
    const first = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    const firstBody = await first.json();
    expect(firstBody.snapshot.id).toBeTruthy();

    state.results = [{
      ...READY,
      prediction: { ...READY.prediction, Prediction: "0-1" },
    }];
    vi.setSystemTime(new Date("2027-10-24T13:50:00.000Z"));
    const cached = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    const cachedBody = await cached.json();
    expect(cachedBody.snapshot.id).toBe(firstBody.snapshot.id);
    expect(cachedBody.fixtures[0].prediction).toBe("2-1");
    expect(state.resolveCalls).toBe(1);
    expect(state.generateCalls).toBe(1);

    vi.setSystemTime(new Date(firstBody.snapshot.cutoffAt));
    const frozen = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    const frozenBody = await frozen.json();
    expect(frozenBody.snapshot).toMatchObject({ locked: true, nextUpdateAt: null });
    expect(frozenBody.fixtures[0].prediction).toBe("2-1");
    expect(state.resolveCalls).toBe(1);
    expect(state.generateCalls).toBe(1);
  });

  it("does not enter the prediction engine when provider resolution crosses the freeze", async () => {
    state.crossCutoffDuringResolve = true;
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(503);
    expect(state.resolveCalls).toBe(1);
    expect(state.generateCalls).toBe(0);
    expect(state.sync).not.toHaveBeenCalled();
  });

  it("does not generate or persist a first snapshot at or after the absolute freeze", async () => {
    vi.setSystemTime(new Date("2027-10-24T14:00:00.000Z"));
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(503);
    expect(state.resolveCalls).toBe(0);
    expect(state.generateCalls).toBe(0);
    expect(state.sync).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetV8SnapshotStoreForTests();
  });
});
