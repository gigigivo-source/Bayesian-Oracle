import { describe, expect, it, vi } from "vitest";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import {
  ESPN_CAPABILITIES,
  ESPN_STAT_NAME_FIELDS,
  espnSource,
  espnStatField,
  normaliseEspnSummary,
} from "./espn";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00Z",
  state: "post",
};

const SUMMARY = {
  header: {
    competitions: [{
      status: { type: { state: "post" } },
      competitors: [
        { homeAway: "home", score: "0" },
        { homeAway: "away", score: "2" },
      ],
    }],
  },
  boxscore: {
    teams: [
      { homeAway: "home", statistics: [
        { name: "totalShots", displayValue: "0" },
        { name: "wonCorners", displayValue: "-" },
        { name: "possession", displayValue: "51%" },
        { name: "totalPasses", displayValue: "408" },
        { name: "passAccuracy", displayValue: "82.5%" },
      ] },
      { homeAway: "away", statistics: [
        { name: "totalShots", displayValue: "13" },
        { name: "wonCorners", displayValue: "7" },
        { name: "yellowCards", displayValue: "0" },
      ] },
    ],
  },
};

function contextFor(data: unknown): SourceContext {
  return {
    http: vi.fn(async () => ({ status: "ok" as const, data, httpStatus: 200 })),
    env: () => "",
    timeoutMs: 30_000,
    now: Date.now,
    log: vi.fn(),
  };
}

describe("ESPN canonical stats source", () => {
  it("declares measured boxscore capabilities and gates ESPN-native pre/post fixtures", () => {
    expect(ESPN_CAPABILITIES).toContain("corners");
    expect(ESPN_CAPABILITIES).toContain("goalsConceded");
    expect(espnSource.available(MATCH, contextFor({}))).toBe(true);
    expect(espnSource.available({ ...MATCH, eventId: "apif:401879288" }, contextFor({}))).toBe(false);
    const preContext = { ...contextFor({}), now: () => Date.parse("2026-08-21T18:00:00Z") };
    expect(espnSource.available({ ...MATCH, state: "pre" }, preContext)).toBe(true);
    expect(espnSource.available({ ...MATCH, state: "pre", date: "2026-08-21T17:00:00Z" }, preContext)).toBe(false);
  });

  it("derives capabilities from the shared stat-name map so handler and settlement gap-filler cannot drift", () => {
    // Every field the map can fill is declared as a capability…
    for (const field of new Set(Object.values(ESPN_STAT_NAME_FIELDS))) {
      expect(ESPN_CAPABILITIES, `capability missing for mapped field ${field}`).toContain(field);
    }
    // …plus the score-derived trio synthesised from the match header.
    expect(ESPN_CAPABILITIES).toContain("goals");
    expect(ESPN_CAPABILITIES).toContain("goalsConceded");
    expect(ESPN_CAPABILITIES).toContain("cleanSheet");

    // The settlement gap-filler resolves names through this same map
    // (normalised lookup: any casing/punctuation ESPN emits).
    expect(espnStatField("wonCorners")).toBe("corners");
    expect(espnStatField("Total Shots")).toBe("shots");
    expect(espnStatField("possessionPct")).toBe("possession");
    expect(espnStatField("tacklesWon")).toBe("tackles");
    // ESPN's boxscore does not carry these — the gap-filler must not pretend.
    expect(espnStatField("goalKicks")).toBeUndefined();
    expect(espnStatField("throwIns")).toBeUndefined();
  });

  it("preserves observed zeroes, leaves omitted fields absent, and maps score/boxscore by side", () => {
    const payload = normaliseEspnSummary(SUMMARY);

    expect(payload?.home).toMatchObject({
      goals: 0,
      goalsConceded: 2,
      cleanSheet: false,
      shots: 0,
      possession: 51,
      passes: 408,
      passAccuracy: 82.5,
    });
    expect(payload?.away).toMatchObject({
      goals: 2,
      goalsConceded: 0,
      cleanSheet: true,
      shots: 13,
      corners: 7,
      yellowCards: 0,
    });
    expect(payload?.home).not.toHaveProperty("corners");
    expect(payload?.home).not.toHaveProperty("redCards");
  });

  it("does not interpret scheduled 0-0 as a completed or observed score", () => {
    const scheduled = {
      ...SUMMARY,
      header: {
        competitions: [{
          status: { type: { state: "pre" } },
          competitors: [
            { homeAway: "home", score: "0" },
            { homeAway: "away", score: "0" },
          ],
        }],
      },
    };
    expect(normaliseEspnSummary(scheduled)).toBeNull();
  });

  it("uses the ESPN event id and returns the normalized summary without guessing another source id", async () => {
    const context = contextFor(SUMMARY);
    const payload = await espnSource.fetch(MATCH, context);

    expect(context.http).toHaveBeenCalledWith(
      "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/summary?event=401879288",
      { timeoutMs: 30_000 },
    );
    expect(payload?.home.goals).toBe(0);
  });

  it("retains HTTP status and provider body diagnostics on a failed summary request", async () => {
    const reportFailure = vi.fn();
    const log = vi.fn();
    const context: SourceContext = {
      ...contextFor(null),
      http: vi.fn(async () => ({
        status: "http-error" as const,
        httpStatus: 503,
        body: "ESPN upstream unavailable",
      })),
      reportFailure,
      log,
    };

    await expect(espnSource.fetch(MATCH, context)).resolves.toBeNull();

    expect(reportFailure).toHaveBeenCalledWith(
      "environment-unreachable",
      expect.stringContaining("HTTP 503"),
    );
    expect(reportFailure.mock.calls[0][1]).toContain("ESPN upstream unavailable");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ESPN upstream unavailable"));
  });

  it("maps dated pre-match last-five scores to rolling goal averages with samples", async () => {
    const preMatch = { ...MATCH, state: "pre" as const };
    const summary = {
      lastFiveGames: [
        {
          team: { id: "home-id", displayName: "Arsenal FC" },
          events: [
            { gameDate: "2026-08-10", gameResult: "W", homeTeamId: "home-id", awayTeamId: "opp-1", homeTeamScore: "2", awayTeamScore: "1" },
            { gameDate: "2026-08-17T15:00:00Z", gameResult: "L", homeTeamId: "opp-2", awayTeamId: "home-id", homeTeamScore: "3", awayTeamScore: "1" },
            { gameDate: "2026-08-20T15:00:00Z", homeTeamId: "home-id", awayTeamId: "opp-scheduled", homeTeamScore: "0", awayTeamScore: "0" },
            { gameDate: "2026-08-21", gameResult: "W", homeTeamId: "home-id", awayTeamId: "opp-date-only", homeTeamScore: "9", awayTeamScore: "9" },
            { gameDate: "2026-08-21T18:30:00Z", gameResult: "W", homeTeamId: "home-id", awayTeamId: "opp-late", homeTeamScore: "9", awayTeamScore: "9" },
            { gameDate: preMatch.date, gameResult: "W", homeTeamId: "home-id", awayTeamId: "opp-3", homeTeamScore: "9", awayTeamScore: "9" },
            { homeTeamId: "home-id", awayTeamId: "opp-4", homeTeamScore: "9", awayTeamScore: "9" },
          ],
        },
        {
          team: { id: "away-id", displayName: "Chelsea" },
          events: [
            { gameDate: "2026-08-11T15:00:00Z", gameResult: "W", homeTeamId: "away-id", awayTeamId: "opp-5", homeTeamScore: "1", awayTeamScore: "0" },
            { gameDate: "2026-08-18T15:00:00Z", gameResult: "L", homeTeamId: "opp-6", awayTeamId: "away-id", homeTeamScore: "2", awayTeamScore: "0" },
          ],
        },
      ],
    };
    const basis = vi.fn();
    const samples = vi.fn();
    const context: SourceContext = {
      ...contextFor(summary),
      now: () => Date.parse("2026-08-21T18:00:00Z"),
      reportMeasurementBasis: basis,
      reportFieldSampleSizes: samples,
    };

    expect(espnSource.available(preMatch, context)).toBe(true);
    const payload = await espnSource.fetch(preMatch, context);
    expect(payload).toEqual({
      home: { goals: 1.5, goalsConceded: 2 },
      away: { goals: 0.5, goalsConceded: 1 },
    });
    expect(basis).toHaveBeenCalledWith("rolling_average");
    expect(samples).toHaveBeenCalledWith({
      home: { goals: 2, goalsConceded: 2 },
      away: { goals: 2, goalsConceded: 2 },
    });
  });
});
