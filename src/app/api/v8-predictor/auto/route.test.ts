import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  inputs: [] as unknown[],
  results: [] as unknown[],
  diagnostics: [] as Array<Record<string, unknown>>,
  model: { trainingFixtures: 2645 } as unknown,
  modelError: false,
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
  generateV8Predictions: vi.fn((_fixtures: unknown, _inputs: unknown, model: unknown) =>
    model ? state.results : state.results.map(() => ({
      prediction: null,
      reason: "model_unavailable",
      diagnostics: null,
    })),
  ),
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
  observedAt: "2027-10-24T14:30:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities: [0.42, 0.28, 0.3],
  overround: 1.0712,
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
    state.inputs = [{
      homeXg: 1.4,
      awayXg: 0.8,
      features: [1, 1, 1, 1, 5, 1, 1, 1, 1, 5, -1, -1, -1],
      market: MARKET,
    }];
    state.results = [READY];
    state.diagnostics = [];
    state.modelError = false;
    state.sync.mockReset();
    state.settle.mockReset();
    state.sync.mockResolvedValue({ status: "persisted" });
    state.settle.mockResolvedValue({ status: "skipped" });
  });

  it("uses the V8 engine and writes a V8-namespaced complete snapshot", async () => {
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ week: 8, engine: "v8" });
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

  it("turns an unavailable model into data insufficient rather than a 500", async () => {
    state.modelError = true;
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      prediction: null,
      status: "data_insufficient",
      insufficientReason: "model_unavailable",
    });
    expect(state.sync).not.toHaveBeenCalled();
  });

  it("returns data insufficient without a fallback or a new snapshot", async () => {
    state.inputs = [null];
    state.results = [{ prediction: null, reason: "input_unavailable", diagnostics: null }];
    const response = await GET(new Request("http://localhost/api/v8-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      prediction: null,
      category: "V8: DATA INSUFFICIENT",
      targetPts: 0,
      status: "data_insufficient",
      insufficientReason: "input_unavailable",
      v8: null,
    });
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).not.toHaveBeenCalled();
  });

  it("does not expose legacy fallback diagnostics as V8 engine states", async () => {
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
      category: "V8: DATA INSUFFICIENT",
      prediction: null,
      targetPts: 0,
      status: "data_insufficient",
      insufficientReason: "input_unavailable",
      v8: null,
    });
    expect(body.fixtures[0]).not.toHaveProperty("source");
    expect(body.fixtures[0]).not.toHaveProperty("superSport");
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).not.toHaveBeenCalled();
  });
});
