// Tests for the /api/backtest calibration route.
//
// The route receives finished fixtures but deliberately blinds the result
// before prediction. Since this path supplies no historical form, xG, or
// canonical team observations, the real-data engine must omit goal markets
// instead of filling them from league/model defaults. The route may therefore
// process the fixtures while correctly returning an empty calibration table.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite, TeamLite } from "@/lib/espn";

vi.mock("@/db", () => ({ db: {}, pool: {} }));

const fetchScoreboard = vi.fn<(slug: string, dates?: string) => Promise<FixtureLite[]>>();
vi.mock("@/lib/espn", () => ({
  fetchScoreboard: (slug: string, dates?: string) => fetchScoreboard(slug, dates),
}));

import { POST } from "./route";
import { runEngineFromReal } from "@/lib/engine";

interface BacktestResponse {
  ok: boolean;
  elapsedMs: number;
  matchesFound: number;
  matchesProcessed: number;
  totalPredictions: number;
  buckets: Array<{ claimed: number; n: number; hits: number; actual: number; diff: number }>;
}

function team(name: string, abbrev: string, homeAway: "home" | "away", score: string | null): TeamLite {
  return {
    id: `${abbrev.toLowerCase()}-${homeAway}`,
    name,
    shortName: name,
    abbrev,
    logo: null,
    color: null,
    score,
    homeAway,
    record: null,
    form: null,
  };
}

function finishedFixture(
  id: string,
  slug: string,
  leagueName: string,
  date: string,
  home: [name: string, abbrev: string, score: string],
  away: [name: string, abbrev: string, score: string],
): FixtureLite {
  return {
    id,
    leagueSlug: slug,
    leagueName,
    date,
    state: "post",
    statusDetail: "FT",
    venue: null,
    home: team(home[0], home[1], "home", home[2]),
    away: team(away[0], away[1], "away", away[2]),
    neutralSite: false,
    odds: null,
  };
}

const FINISHED_FIXTURES: Record<string, FixtureLite> = {
  "ger.1": finishedFixture("bt-1", "ger.1", "German Bundesliga", "2026-09-15T18:30:00Z", ["Bayern München", "BAY", "2"], ["Borussia Dortmund", "BOR", "1"]),
  "ned.1": finishedFixture("bt-2", "ned.1", "Dutch Eredivisie", "2026-09-10T19:00:00Z", ["SC Cambuur", "CAM", "0"], ["De Graafschap", "GRA", "0"]),
  "ita.1": finishedFixture("bt-3", "ita.1", "Italian Serie A", "2026-09-13T18:45:00Z", ["Juventus", "JUV", "1"], ["AC Milan", "MIL", "1"]),
  "fra.1": finishedFixture("bt-4", "fra.1", "French Ligue 1", "2026-09-13T19:45:00Z", ["Paris Saint-Germain", "PSG", "3"], ["Olympique Lyonnais", "LYO", "0"]),
  "usa.1": finishedFixture("bt-5", "usa.1", "MLS", "2026-09-13T23:30:00Z", ["Inter Miami CF", "MIA", "2"], ["FC Cincinnati", "CIN", "2"]),
};
const LEAGUES = Object.keys(FINISHED_FIXTURES);

/** Blind pre-match fixture: scores, odds, and source-provided form are removed. */
function blindFixture(fx: FixtureLite): FixtureLite {
  const blind = (t: TeamLite, homeAway: "home" | "away"): TeamLite => ({
    id: t.id,
    name: t.name,
    shortName: t.shortName,
    abbrev: t.abbrev,
    logo: null,
    color: null,
    score: null,
    homeAway,
    record: null,
    form: null,
  });
  return {
    id: fx.id,
    leagueSlug: fx.leagueSlug,
    leagueName: fx.leagueName,
    date: fx.date,
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: blind(fx.home, "home"),
    away: blind(fx.away, "away"),
    neutralSite: false,
    odds: null,
  };
}

describe("/api/backtest — real-evidence gate", () => {
  beforeEach(() => {
    fetchScoreboard.mockReset();
    fetchScoreboard.mockImplementation(async (slug) => (FINISHED_FIXTURES[slug] ? [FINISHED_FIXTURES[slug]] : []));
  });

  async function runRoute(): Promise<BacktestResponse> {
    const response = await POST(
      new Request(`http://localhost/api/backtest?days=1&leagues=${LEAGUES.join(",")}`, { method: "POST" }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as BacktestResponse;
  }

  it("processes finished fixtures but emits no calibration claims without pre-match evidence", async () => {
    const data = await runRoute();

    expect(data.ok).toBe(true);
    expect(data.matchesFound).toBe(LEAGUES.length);
    expect(data.matchesProcessed).toBe(LEAGUES.length);
    expect(data.totalPredictions).toBe(0);
    expect(data.buckets).toEqual([]);

    // One fetch per league, always for a single day.
    expect(fetchScoreboard).toHaveBeenCalledTimes(LEAGUES.length);
    for (const slug of LEAGUES) {
      expect(fetchScoreboard).toHaveBeenCalledWith(slug, expect.stringMatching(/^\d{8}$/));
    }
  });

  it("does not infer goal rates from the settled score after the fixture is blinded", () => {
    const finished = FINISHED_FIXTURES["ger.1"];
    const blind = blindFixture(finished);
    expect(blind.home.score).toBeNull();
    expect(blind.away.score).toBeNull();

    const result = runEngineFromReal(blind, null);
    expect(result.lambdas["λ Home Goals"]).toBeNull();
    expect(result.lambdas["λ Away Goals"]).toBeNull();
    expect(result.markets.some((market) => market.family === "Goals")).toBe(false);
    expect(result.omittedMarketFamilies?.some((entry) => entry.family === "Goals")).toBe(true);
  });
});
