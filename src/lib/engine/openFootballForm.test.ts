import { describe, expect, it } from "vitest";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import type { HistoricalMatch } from "../data/historical";
import { withOpenFootballRecentForm } from "./openFootballForm";

function fixture(state: FixtureLite["state"] = "pre"): FixtureLite {
  const team = (side: "home" | "away", id: string, name: string) => ({
    id,
    name,
    shortName: name,
    abbrev: side === "home" ? "SUN" : "NOT",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "openfootball:eng.1:mw15:2026-12-12:Sunderland AFC-Nottingham Forest FC",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00Z",
    state,
    statusDetail: "Matchday 15",
    venue: null,
    home: team("home", "home-id", "Sunderland AFC"),
    away: team("away", "away-id", "Nottingham Forest FC"),
    neutralSite: false,
  };
}

function result(
  id: string,
  date: string,
  homeTeam: string,
  awayTeam: string,
  homeGoals: number,
  awayGoals: number,
  leagueSlug = "eng.1",
): HistoricalMatch {
  return {
    id,
    homeTeam,
    awayTeam,
    leagueSlug,
    matchDate: `${date}T00:00:00Z`,
    homeGoals,
    awayGoals,
    competitionName: `${leagueSlug} 2026-27`,
    source: "openfootball",
  };
}

function form(teamName: string): TeamForm {
  return {
    teamId: teamName,
    teamName,
    source: "ESPN",
    games: [
      { date: "2026-12-01", opponent: "One", opponentLogo: null, result: "W", scoreFor: 2, scoreAgainst: 0, atVs: "vs", competition: "League" },
      { date: "2026-12-02", opponent: "Two", opponentLogo: null, result: "D", scoreFor: 1, scoreAgainst: 1, atVs: "@", competition: "League" },
      { date: "2026-12-03", opponent: "Three", opponentLogo: null, result: "L", scoreFor: 0, scoreAgainst: 1, atVs: "vs", competition: "League" },
    ],
    gfAvg: 1,
    gaAvg: 2 / 3,
    points: 4,
  };
}

describe("OpenFootball recent-form fallback", () => {
  it("uses completed current-league results before kickoff and derives observed goal averages", () => {
    const matches = [
      result("sun-1", "2026-08-30", "Sunderland AFC", "Fulham FC", 1, 0),
      result("sun-2", "2026-09-05", "Brentford FC", "Sunderland AFC", 1, 1),
      result("sun-3", "2026-09-12", "Sunderland AFC", "Arsenal FC", 0, 2),
      result("sun-4", "2026-09-20", "Manchester City FC", "Sunderland AFC", 5, 3),
      result("sun-future", "2026-12-12", "Sunderland AFC", "Nottingham Forest FC", 99, 0),
      result("sun-other-league", "2026-12-01", "Sunderland AFC", "Leeds United FC", 10, 0, "eng.2"),
      result("not-1", "2026-08-22", "Nottingham Forest FC", "Leeds United FC", 0, 1),
      result("not-2", "2026-08-29", "Liverpool FC", "Nottingham Forest FC", 2, 2),
      result("not-3", "2026-09-05", "Nottingham Forest FC", "Tottenham Hotspur FC", 0, 0),
      result("not-4", "2026-09-12", "Aston Villa FC", "Nottingham Forest FC", 1, 2),
      result("not-5", "2026-09-19", "Nottingham Forest FC", "Coventry City FC", 0, 1),
    ];

    const summary = withOpenFootballRecentForm(fixture(), null, matches);

    expect(summary?.homeForm).toMatchObject({
      source: "OpenFootball completed league results",
      gfAvg: 1.25,
      gaAvg: 2,
      points: 4,
    });
    expect(summary?.homeForm?.games).toHaveLength(4);
    expect(summary?.homeForm?.games[0]).toMatchObject({
      date: "2026-09-20T00:00:00Z",
      opponent: "Manchester City FC",
      result: "L",
      scoreFor: 3,
      scoreAgainst: 5,
      atVs: "@",
    });
    expect(summary?.awayForm).toMatchObject({
      source: "OpenFootball completed league results",
      gfAvg: 0.8,
      gaAvg: 1,
      points: 5,
    });
    expect(summary?.awayForm?.games).toHaveLength(5);
    expect(summary?.homeForm?.games.some((game) => game.date.startsWith("2026-12-12"))).toBe(false);
    expect(summary?.h2h).toEqual([]);
  });

  it("keeps a missing side missing when fewer than three real results exist", () => {
    const matches = [
      result("sun-1", "2026-08-30", "Sunderland AFC", "Fulham FC", 1, 0),
      result("sun-2", "2026-09-05", "Brentford FC", "Sunderland AFC", 1, 1),
      result("sun-3", "2026-09-12", "Sunderland AFC", "Arsenal FC", 0, 2),
      result("not-1", "2026-09-12", "Aston Villa FC", "Nottingham Forest FC", 1, 2),
      result("not-2", "2026-09-19", "Nottingham Forest FC", "Coventry City FC", 0, 1),
    ];

    const summary = withOpenFootballRecentForm(fixture(), null, matches);

    expect(summary?.homeForm?.games).toHaveLength(3);
    expect(summary?.awayForm).toBeNull();
  });

  it("preserves adequate ESPN form and does not attach pre-match history to a live fixture", () => {
    const espnSummary = {
      homeForm: form("Sunderland AFC"),
      awayForm: form("Nottingham Forest FC"),
    } as MatchSummary;
    const matches: HistoricalMatch[] = [];

    expect(withOpenFootballRecentForm(fixture(), espnSummary, matches)).toBe(espnSummary);
    expect(withOpenFootballRecentForm(fixture("in"), null, matches)).toBeNull();
  });
});
