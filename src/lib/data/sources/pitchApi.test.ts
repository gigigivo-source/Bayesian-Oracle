import { describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResult } from "../http";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import { pitchApiSource, resolvePitchApiMatch } from "./pitchApi";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "post",
};

const DATE_FIXTURES = {
  data: {
    date: "2026-08-21",
    matches: [{
      id: "m_pitch_42",
      time_utc: "2026-08-21T19:00:00.000Z",
      status: "finished",
      home_team: { id: "pitch-home", name: "Arsenal FC" },
      away_team: { id: "pitch-away", name: "Chelsea" },
      score_home: 2,
      score_away: 0,
    }],
  },
};

const MATCH_STATS = {
  data: {
    match_id: "m_pitch_42",
    home_team: { id: "pitch-home", name: "Arsenal" },
    away_team: { id: "pitch-away", name: "Chelsea" },
    periods: [
      {
        period: "FirstHalf",
        groups: [{
          group_name: "Attacking",
          items: [{ key: "total_shots", title: "Total shots", home: "99", away: "99", format_type: "integer" }],
        }],
      },
      {
        period: "Match",
        groups: [
          {
            group_name: "Expected goals",
            items: [{ key: "expected_goals", title: "Expected goals (xG)", home: "1.35", away: "0.42", format_type: "double" }],
          },
          {
            group_name: "Attacking",
            items: [
              { key: "total_shots", title: "Total shots", home: "12", away: "5", format_type: "integer" },
              { key: "shots_on_target", title: "Shots on target", home: "5", away: "1", format_type: "integer" },
              { key: "blocked_shots", title: "Blocked shots", home: "2", away: "1", format_type: "integer" },
              { key: "corners", title: "Corners", home: "8", away: "2", format_type: "integer" },
            ],
          },
          {
            group_name: "Discipline",
            items: [
              { key: "fouls", title: "Fouls", home: "8", away: "12", format_type: "integer" },
              { key: "yellow_cards", title: "Yellow cards", home: "1", away: "2", format_type: "integer" },
              { key: "red_cards", title: "Red cards", home: "0", away: "0", format_type: "integer" },
              { key: "offsides", title: "Offsides", home: "3", away: "1", format_type: "integer" },
            ],
          },
          {
            group_name: "Passing",
            items: [
              { key: "passes", title: "Passes", home: "512", away: "340", format_type: "integer" },
              { key: "pass_accuracy", title: "Pass accuracy", home: "86.1%", away: "78.5%", format_type: "double" },
            ],
          },
          {
            group_name: "Possession",
            items: [{ key: "ball_possession", title: "Possession", home: "59%", away: "41%", format_type: "integerWithPercentage" }],
          },
        ],
      },
      {
        period: "SecondHalf",
        groups: [{
          group_name: "Attacking",
          items: [{ key: "total_shots", title: "Total shots", home: "77", away: "77", format_type: "integer" }],
        }],
      },
    ],
  },
};

function makeContext(
  apiKey: string,
  http: (url: string, options?: HttpRequestOptions) => Promise<HttpResult>,
  extra: Partial<SourceContext> = {},
): { context: SourceContext; calls: Array<{ url: string; options?: HttpRequestOptions }> } {
  const calls: Array<{ url: string; options?: HttpRequestOptions }> = [];
  const context: SourceContext = {
    http: async (url, options) => {
      calls.push({ url, options });
      return http(url, options);
    },
    env: (name) => name === "PITCHAPI_API_KEY" ? apiKey : "",
    timeoutMs: 3_000,
    now: () => Date.parse("2026-08-21T20:15:00Z"),
    log: vi.fn(),
    ...extra,
  };
  return { context, calls };
}

const ok = (data: unknown): HttpResult => ({ status: "ok", data, httpStatus: 200 });

describe("PitchAPI native match-stat handler", () => {
  it("resolves a unique provider fixture and maps only its verified full-match stats", async () => {
    const reports = { basis: vi.fn(), failure: vi.fn(), rateLimit: vi.fn() };
    const { context, calls } = makeContext("test-key", async (url) =>
      url.includes("/date/") ? ok(DATE_FIXTURES) : ok(MATCH_STATS), {
        reportMeasurementBasis: reports.basis,
        reportFailure: reports.failure,
        reportRateLimit: reports.rateLimit,
      });

    expect(pitchApiSource.available(MATCH, context)).toBe(true);
    expect(resolvePitchApiMatch(DATE_FIXTURES, MATCH)).toEqual({ id: "m_pitch_42" });
    expect(resolvePitchApiMatch({ data: DATE_FIXTURES.data.matches }, MATCH)).toEqual({ id: "m_pitch_42" });
    const result = await pitchApiSource.fetch(MATCH, context);

    expect(result).toMatchObject({
      home: {
        goals: 2,
        goalsConceded: 0,
        cleanSheet: true,
        xg: 1.35,
        xga: 0.42,
        xgPerShot: 0.113,
        shots: 12,
        shotsOnTarget: 5,
        blockedShots: 2,
        corners: 8,
        fouls: 8,
        yellowCards: 1,
        redCards: 0,
        offsides: 3,
        possession: 59,
        passes: 512,
        passAccuracy: 86.1,
      },
      away: {
        goals: 0,
        goalsConceded: 2,
        cleanSheet: false,
        xg: 0.42,
        xga: 1.35,
        shots: 5,
        corners: 2,
        possession: 41,
        passes: 340,
      },
    });
    expect(reports.basis).toHaveBeenCalledWith("match_observation");
    expect(reports.failure).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://api.pitchapi.dev/v1/date/2026-08-21?status=played");
    expect(calls[1].url).toBe("https://api.pitchapi.dev/v1/matches/m_pitch_42/stats");
    expect(calls.every(({ options }) =>
      options?.headers?.["X-API-KEY"] === "test-key" &&
      (options.timeoutMs ?? 4_000) <= 3_000,
    )).toBe(true);
  });

  it("does not make requests for missing keys, pre-match fixtures, or invalid dates", async () => {
    const http = vi.fn(async () => ok(DATE_FIXTURES));
    const { context: noKey } = makeContext("", http);
    const { context: keyed } = makeContext("test-key", http);

    expect(pitchApiSource.available(MATCH, noKey)).toBe(false);
    expect(pitchApiSource.available({ ...MATCH, state: "pre" }, keyed)).toBe(false);
    expect(pitchApiSource.available({ ...MATCH, date: "invalid" }, keyed)).toBe(false);
    expect(await pitchApiSource.fetch({ ...MATCH, state: "pre" }, keyed)).toBeNull();
    expect(http).not.toHaveBeenCalled();
  });

  it("refuses duplicate, reversed, not-started, and wrong-date fixtures", async () => {
    const duplicate = {
      data: {
        ...DATE_FIXTURES.data,
        matches: [
          ...DATE_FIXTURES.data.matches,
          { ...DATE_FIXTURES.data.matches[0], id: "m_pitch_43" },
        ],
      },
    };
    expect(resolvePitchApiMatch(duplicate, MATCH)).toBeNull();
    expect(resolvePitchApiMatch({
      data: { ...DATE_FIXTURES.data, matches: [{
        ...DATE_FIXTURES.data.matches[0],
        home_team: DATE_FIXTURES.data.matches[0].away_team,
        away_team: DATE_FIXTURES.data.matches[0].home_team,
      }] },
    }, MATCH)).toBeNull();
    expect(resolvePitchApiMatch({
      data: { ...DATE_FIXTURES.data, matches: [{ ...DATE_FIXTURES.data.matches[0], status: "not_started" }] },
    }, MATCH)).toBeNull();
    expect(resolvePitchApiMatch({
      data: { date: "2026-08-22", matches: DATE_FIXTURES.data.matches },
    }, MATCH)).toBeNull();
  });

  it("does not treat half-only stats as full-match totals", async () => {
    const statsWithoutFullPeriod = {
      data: {
        ...MATCH_STATS.data,
        periods: [MATCH_STATS.data.periods[0], MATCH_STATS.data.periods[2]],
      },
    };
    const { context } = makeContext("test-key", async (url) =>
      url.includes("/date/") ? ok(DATE_FIXTURES) : ok(statsWithoutFullPeriod));

    const result = await pitchApiSource.fetch(MATCH, context);
    expect(result).toMatchObject({
      home: { goals: 2, goalsConceded: 0, cleanSheet: true },
      away: { goals: 0, goalsConceded: 2, cleanSheet: false },
    });
    expect(result?.home.shots).toBeUndefined();
    expect(result?.away.shots).toBeUndefined();
    expect(result?.home.xg).toBeUndefined();
  });

  it("fails softly and reports a rate limit", async () => {
    const reportRateLimit = vi.fn();
    const { context, calls } = makeContext("test-key", async () => ({
      status: "rate-limited",
      httpStatus: 429,
    }), { reportRateLimit });

    expect(await pitchApiSource.fetch(MATCH, context)).toBeNull();
    expect(reportRateLimit).toHaveBeenCalledWith("PitchAPI HTTP 429");
    expect(calls).toHaveLength(1);
  });
});
