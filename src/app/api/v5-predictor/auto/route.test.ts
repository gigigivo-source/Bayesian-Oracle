import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  pairs: [[1.5, 0.5]] as Array<[number, number] | null>,
  sync: vi.fn(),
  settle: vi.fn(),
}));

vi.mock("@/lib/engine", () => {
  throw new Error("V5 auto route must use the server xG adapter, not the Engine entry point");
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

vi.mock("@/lib/v5-predictor-server", () => ({
  resolveV5SlateXg: vi.fn(async () => state.pairs),
}));

vi.mock("@/lib/v4-predictor/autoPersistence", () => ({
  syncAutoRoutePredictions: state.sync,
  settleAutoRouteResults: state.settle,
}));

import { GET } from "./route";

describe("GET /api/v5-predictor/auto", () => {
  beforeEach(() => {
    state.pairs = [[1.5, 0.5]];
    state.sync.mockReset();
    state.settle.mockReset();
    state.sync.mockResolvedValue({ status: "persisted" });
    state.settle.mockResolvedValue({ status: "skipped" });
  });

  it("uses canonical xG and writes a V5-namespaced snapshot", async () => {
    const response = await GET(new Request("http://localhost/api/v5-predictor/auto?week=8"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fixtures[0]).toMatchObject({
      prediction: "1-0",
      category: "V5: XG SAFETY NET",
      targetPts: 20,
    });
    expect(state.sync).toHaveBeenCalledOnce();
    expect(state.sync.mock.calls[0]?.[0]).toMatchObject({
      week: 8,
      model: "v5",
      predictions: [expect.objectContaining({ Prediction: "1-0" })],
    });
  });

  it("fails closed and settles only the V5 namespace when xG is unavailable", async () => {
    state.pairs = [null];
    const response = await GET(new Request("http://localhost/api/v5-predictor/auto?week=8"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "xg_unavailable" });
    expect(state.sync).not.toHaveBeenCalled();
    expect(state.settle).toHaveBeenCalledOnce();
    expect(state.settle.mock.calls[0]?.[0]).toMatchObject({ model: "v5", week: 8 });
  });
});
