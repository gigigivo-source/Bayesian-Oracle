import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResult } from "../http";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import { clearPitchApiCachesForTests, pitchApiSource, resolvePitchApiMatch } from "./pitchApi";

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

const PRE_MATCH: MatchStatsQuery = {
  ...MATCH,
  date: "2026-09-02T19:00:00.000Z",
  state: "pre",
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
    env: (name) => name === "PITCH_API_KEY" ? apiKey : "",
    timeoutMs: 3_000,
    now: () => Date.parse("2026-08-21T20:15:00Z"),
    log: vi.fn(),
    ...extra,
  };
  return { context, calls };
}

const ok = (data: unknown): HttpResult => ({ status: "ok", data, httpStatus: 200 });

beforeEach(() => {
  clearPitchApiCachesForTests();
});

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

  it("averages only completed current-season matches strictly before the verified kickoff", async () => {
    const targetFixture = {
      id: "m_pitch_target",
      time_utc: PRE_MATCH.date,
      status: "scheduled",
      league: { id: "league-1", season: "2026" },
      home_team: { id: "pitch-home", name: "Arsenal FC" },
      away_team: { id: "pitch-away", name: "Chelsea" },
    };
    const history = [
      {
        id: "arsenal-home",
        time_utc: "2026-08-10T12:00:00.000Z",
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "opp-1", name: "Liverpool" },
        score_home: 2,
        score_away: 1,
      },
      {
        id: "arsenal-away",
        time_utc: "2026-08-17T12:00:00.000Z",
        status: "played",
        league: { season: "2026" },
        home_team: { id: "opp-2", name: "Manchester City" },
        away_team: { id: "pitch-home", name: "Arsenal FC" },
        score_home: 2,
        score_away: 0,
      },
      {
        id: "arsenal-partial",
        time_utc: "2026-08-18T12:00:00.000Z",
        status: "played",
        league: { season: "2026" },
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "opp-9", name: "Everton" },
        score_home: 1,
        score_away: 0,
      },
      {
        id: "chelsea-home",
        time_utc: "2026-08-11T12:00:00.000Z",
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "pitch-away", name: "Chelsea" },
        away_team: { id: "opp-3", name: "Fulham" },
        score_home: 1,
        score_away: 0,
      },
      {
        id: "chelsea-away",
        time_utc: "2026-08-18T12:00:00.000Z",
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "opp-4", name: "Tottenham" },
        away_team: { id: "pitch-away", name: "Chelsea" },
        score_home: 2,
        score_away: 0,
      },
      {
        id: "same-kickoff",
        time_utc: PRE_MATCH.date,
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "opp-5", name: "West Ham" },
        score_home: 1,
        score_away: 0,
      },
      {
        id: "future-game",
        time_utc: "2026-09-03T12:00:00.000Z",
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "pitch-away", name: "Chelsea" },
        away_team: { id: "opp-6", name: "Everton" },
        score_home: 1,
        score_away: 0,
      },
      {
        id: "previous-season",
        time_utc: "2026-07-20T12:00:00.000Z",
        status: "finished",
        league: { season: "2025" },
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "opp-7", name: "Brighton" },
        score_home: 3,
        score_away: 0,
      },
      {
        id: "not-completed",
        time_utc: "2026-08-19T12:00:00.000Z",
        status: "in_progress",
        league: { season: "2026" },
        home_team: { id: "pitch-away", name: "Chelsea" },
        away_team: { id: "opp-8", name: "Newcastle" },
        score_home: 1,
        score_away: 0,
      },
      targetFixture,
    ];
    const dateFixtures = { data: { date: "2026-09-02", matches: [targetFixture] } };
    const leagueMatches = {
      data: { league: { id: "league-1", season: "2026" }, matches: history },
    };
    const statsById: Record<string, {
      home: number;
      away: number | null;
      homeCorners?: number;
      awayCorners?: number | null;
    }> = {
      "arsenal-home": { home: 1.5, away: 0.5, homeCorners: 6, awayCorners: 4 },
      "arsenal-away": { home: 2, away: 1, homeCorners: 7, awayCorners: 5 },
      "arsenal-partial": { home: 1.25, away: null, homeCorners: 9 },
      "chelsea-home": { home: 1.2, away: 0.8, homeCorners: 3, awayCorners: 8 },
      "chelsea-away": { home: 2, away: 1, homeCorners: 4, awayCorners: 6 },
    };
    const reports = { basis: vi.fn(), samples: vi.fn(), failure: vi.fn() };
    const { context, calls } = makeContext("test-key", async (url) => {
      if (url.includes("/date/")) return ok(dateFixtures);
      if (url.includes("/leagues/league-1/matches")) return ok(leagueMatches);
      const id = Object.keys(statsById).find((candidate) => url.includes(`/matches/${candidate}/stats`));
      const values = id ? statsById[id] : null;
      if (!id || !values) return { status: "not-found", httpStatus: 404 };
      return ok({
        data: {
          match_id: id,
          home_team: { name: history.find(({ id: matchId }) => matchId === id)?.home_team.name },
          away_team: { name: history.find(({ id: matchId }) => matchId === id)?.away_team.name },
          periods: [{
            period: "Match",
            groups: [
              {
                group_name: "Expected goals",
                items: [{ key: "expected_goals", home: String(values.home), away: String(values.away) }],
              },
              {
                group_name: "Attacking",
                items: [{
                  key: "corners",
                  home: values.homeCorners == null ? null : String(values.homeCorners),
                  away: values.awayCorners == null ? null : String(values.awayCorners),
                }],
              },
            ],
          }],
        },
      });
    }, {
      reportMeasurementBasis: reports.basis,
      reportFieldSampleSizes: reports.samples,
      reportFailure: reports.failure,
    });

    const result = await pitchApiSource.fetch(PRE_MATCH, context);

    expect(result).toEqual({
      home: {
        goals: 1,
        goalsConceded: 1,
        xg: 1.25,
        xga: 1.25,
        avgCornersPerGame: 6.667,
      },
      away: {
        goals: 0.5,
        goalsConceded: 1,
        xg: 1.1,
        xga: 1.4,
        avgCornersPerGame: 4.5,
      },
    });
    expect(reports.basis).toHaveBeenCalledWith("season_average");
    expect(reports.samples).toHaveBeenCalledWith({
      home: { goals: 3, goalsConceded: 3, xg: 3, xga: 2, avgCornersPerGame: 3 },
      away: { goals: 2, goalsConceded: 2, xg: 2, xga: 2, avgCornersPerGame: 2 },
    });
    expect(reports.failure).not.toHaveBeenCalled();
    expect(calls[0].url).toBe("https://api.pitchapi.dev/v1/date/2026-09-02?status=all");
    expect(calls[1].url).toBe("https://api.pitchapi.dev/v1/leagues/league-1/matches?status=all&season=2026");
    expect(calls.slice(2).map(({ url }) => url)).toHaveLength(5);
    expect(calls.slice(2).every(({ url }) =>
      ["arsenal-home", "arsenal-away", "arsenal-partial", "chelsea-home", "chelsea-away"]
        .some((id) => url.includes(`/matches/${id}/stats`)),
    )).toBe(true);
  });

  it("Refresh All bypasses PitchAPI's cached match-stat payload", async () => {
    const statsResponse = (homeXg: number, awayXg: number) => ({
      data: {
        match_id: "m_pitch_42",
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "pitch-away", name: "Chelsea" },
        periods: [{
          period: "Match",
          groups: [{
            group_name: "Expected goals",
            items: [{
              key: "expected_goals",
              home: String(homeXg),
              away: String(awayXg),
              format_type: "double",
            }],
          }],
        }],
      },
    });
    const responses = [statsResponse(1.35, 0.42), statsResponse(2.1, 0.8)];
    let statRequest = 0;
    const { context, calls } = makeContext("test-key", async (url) => {
      if (url.includes("/date/")) return ok(DATE_FIXTURES);
      return ok(responses[statRequest++]);
    });

    const initial = await pitchApiSource.fetch(MATCH, context);
    const refreshed = await pitchApiSource.fetch(MATCH, { ...context, forceRefresh: true });

    expect(initial).toMatchObject({ home: { xg: 1.35, xga: 0.42 } });
    expect(refreshed).toMatchObject({ home: { xg: 2.1, xga: 0.8 } });
    expect(calls.filter(({ url }) => url.endsWith("/stats"))).toHaveLength(2);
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
