import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/api/first-5-minutes/core", () => ({
  GET: async () => Response.json({
    matches: [{
      fixtureId: "fixture-1", leagueSlug: "eng.1", league: "Premier League",
      leagueTier: 1, homeTeam: "Home", awayTeam: "Away",
      date: "2099-01-01T12:00:00Z",
      markets: [{
        label: "Goal in First 5 Minutes", shortLabel: "Goal", outcome: "No",
        hitRate: 0.95, odds: { selected: 2 }, no: { odds1xBet: 2 },
        confidenceScore: 85, dataQuality: "real", dataSourceDetail: "ESPN",
      }],
    }],
  }),
}));
vi.mock("@/app/api/sure-corners/route", () => ({
  GET: async () => Response.json({ matches: [], totalFixturesChecked: 0 }),
}));
vi.mock("@/lib/espn", async () => {
  const actual = await vi.importActual<typeof import("@/lib/espn")>("@/lib/espn");
  return { ...actual, fetchScoreboard: vi.fn().mockResolvedValue([]) };
});

const { GET } = await import("./route");

describe("First 5 model-price isolation", () => {
  it("never reports a model ladder price as a real bookmaker opportunity", async () => {
    const response = await GET(new Request("http://localhost/api/profit-maximizer?refresh=true&minEv=0"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.totalMarketsScanned).toBe(1);
    expect(body.summary.fairOddsOnly).toBe(1);
    expect(body.summary.withRealBookmakerOdds).toBe(0);
    expect(body.summary.positiveEvMarkets).toBe(0);
    expect(body.qualifyingMarkets).toEqual([]);
    expect(body.methodology.notes.join(" ")).toContain("model-derived");
  });
});
