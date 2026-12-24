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
    timeoutMs: 3000,
    now: Date.now,
    log: vi.fn(),
  };
}

describe("ESPN canonical stats source", () => {
  it("declares measured boxscore capabilities and only accepts ESPN-native non-pregame IDs", () => {
    expect(ESPN_CAPABILITIES).toContain("corners");
    expect(ESPN_CAPABILITIES).toContain("goalsConceded");
    expect(espnSource.available(MATCH, contextFor({}))).toBe(true);
    expect(espnSource.available({ ...MATCH, eventId: "apif:401879288" }, contextFor({}))).toBe(false);
    expect(espnSource.available({ ...MATCH, state: "pre" }, contextFor({}))).toBe(false);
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
      { timeoutMs: 3000 },
    );
    expect(payload?.home.goals).toBe(0);
  });
});
