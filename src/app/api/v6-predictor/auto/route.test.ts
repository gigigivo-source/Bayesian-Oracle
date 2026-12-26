import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  pairs: [[1.5, 0.5]] as Array<[number, number] | null>,
  markets: [] as Array<Record<string, unknown> | null>,
  sync: vi.fn(),
  settle: vi.fn(),
}));

vi.mock("@/lib/engine", () => {
  throw new Error("V6 auto route must not import the V4 Engine entry point");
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

vi.mock("@/lib/v6-predictor-server", () => ({
  resolveV6SlateXg: vi.fn(async () => state.pairs),
  resolveV6SlateMarkets: vi.fn(async () => state.markets),
}));

vi.mock("@/lib/v4-predictor/autoPersistence", () => ({
  syncAutoRoutePredictions: state.sync,
  settleAutoRouteResults: state.settle,
}));

import { GET } from "./route";

const MARKET = {
  home: 1.5,
  draw: 4,
  away: 6,
  bookmaker: "Bet365",
  observedAt: "2027-10-24T14:30:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities: [0.6153846154, 0.2307692308, 0.1538461538],
  overround: 1.0833333333,
};

describe("GET /api/v6-predictor/auto", () => {
  beforeEach(() => {
    state.pairs = [[1.5, 0.5]];
    state.markets = [{ ...MARKET }];
    state.sync.mockReset();
    state.settle.mockReset();
    state.sync.mockResolvedValue({ status: "persisted" });
    state.settle.mockResolvedValue({ status: "skipped" });
  });

  it("uses canonical xG and timestamped book odds and writes a V6-namespaced snapshot", async () => {
    const response = await GET(new Request("http://localhost/api/v6-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      category: "V6: HYBRID MARKET",
      targetPts: 20,
      market: { bookmaker: "Bet365", timestampBasis: "client-observed-response" },
    });
    expect(body.fixtures[0].prediction).toMatch(/^\d+-\d+$/);
    expect(state.sync).toHaveBeenCalledOnce();
    expect(state.sync.mock.calls[0]?.[0]).toMatchObject({
      week: 8,
      model: "v6",
      predictions: [expect.objectContaining({ Category: "V6: HYBRID MARKET" })],
    });
  });

  it("fails closed without inventing odds and settles only the V6 namespace", async () => {
    state.markets = [null];
    const response = await GET(new Request("http://localhost/api/v6-predictor/auto?week=8"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "market_unavailable" });
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).toHaveBeenCalledOnce();
    expect(state.settle.mock.calls[0]?.[0]).toMatchObject({ model: "v6", week: 8 });
  });

  it("reports missing canonical xG separately", async () => {
    state.pairs = [null];
    const response = await GET(new Request("http://localhost/api/v6-predictor/auto?week=8"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "xg_unavailable" });
    expect(state.settle.mock.calls[0]?.[0]).toMatchObject({ model: "v6", week: 8 });
  });
});
