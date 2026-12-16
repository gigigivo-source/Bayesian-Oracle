import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResult } from "../http";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import {
  resetStrikerApiTeamStatsLogForTests,
  resolveStrikerApiGame,
  STRIKER_API_KEY_ENV_ALIASES,
  strikerApiSource,
} from "./strikerApi";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "post",
};

const PRE_MATCH: MatchStatsQuery = {
  ...MATCH,
  date: "2026-09-02T19:00:00.000Z",
  state: "pre",
};

const GAMES = {
  data: {
    games: [{
      game_id: "provider-42",
      date: "2026-08-21",
      starts_at: "2026-08-21T19:00:00.000Z",
      status: "final",
      home: { team_id: "home-1", name: "Arsenal FC" },
      away: { team_id: "away-1", name: "Chelsea" },
    }],
  },
};

const GAME = {
  data: {
    game: {
      game_id: "provider-42",
      date: "2026-08-21",
      starts_at: "2026-08-21T19:00:00.000Z",
      home: { team_id: "home-1", name: "Arsenal", score: 2 },
      away: { team_id: "away-1", name: "Chelsea", score: 0 },
    },
    team_stats: [
      {
        team_id: "home-1", home: true, goals: 2, xg: 1.4,
        possession_pct: 58.6, shots: 10, shots_on_target: 4, blocked_shots: 1,
        corners: 7, fouls: 8, yellow_cards: 1, red_cards: 0, offsides: 2,
        saves: 0, passes: 498, accurate_passes: 424, tackles: 12,
        interceptions: 9, clearances: 20,
      },
      {
        team_id: "away-1", home: false, goals: 0, xg: 0.4,
        possession_pct: 41.4, shots: 5, shots_on_target: 1, blocked_shots: 2,
        corners: 3, fouls: 11, yellow_cards: 2, red_cards: 0, offsides: 1,
        saves: 2, passes: 348, accurate_passes: 262, tackles: 15,
        interceptions: 7, clearances: 24,
      },
    ],
    // This response may contain odds; the canonical stats handler ignores them.
    odds: [{ provider: "Bookmaker", home_ml_close: 2.1 }],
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
    env: (name) => name === "STRIKER_API_KEY" ? apiKey : "",
    timeoutMs: 3_000,
    now: () => Date.parse("2026-08-21T20:15:00Z"),
    log: vi.fn(),
    ...extra,
  };
  return { context, calls };
}

const ok = (data: unknown): HttpResult => ({ status: "ok", data, httpStatus: 200 });

beforeEach(() => {
  resetStrikerApiTeamStatsLogForTests();
});

describe("StrikerAPI native match-stat handler", () => {
  it("resolves and verifies its provider fixture, then maps real boxscore fields", async () => {
    const reports = { basis: vi.fn(), failure: vi.fn(), rateLimit: vi.fn() };
    const { context, calls } = makeContext("test-key", async (url) =>
      url.endsWith("/list_games") ? ok(GAMES) : ok(GAME), {
        reportMeasurementBasis: reports.basis,
        reportFailure: reports.failure,
        reportRateLimit: reports.rateLimit,
      });

    expect(strikerApiSource.available(MATCH, context)).toBe(true);
    expect(resolveStrikerApiGame({ data: GAMES.data.games }, MATCH)).toEqual({
      id: "provider-42",
      homeTeamId: "home-1",
      awayTeamId: "away-1",
      kickoffMs: Date.parse(MATCH.date),
    });
    const result = await strikerApiSource.fetch(MATCH, context);

    expect(result).toMatchObject({
      home: {
        goals: 2,
        goalsConceded: 0,
        cleanSheet: true,
        xg: 1.4,
        xga: 0.4,
        xgPerShot: 0.14,
        shots: 10,
        shotsOnTarget: 4,
        blockedShots: 1,
        corners: 7,
        possession: 58.6,
        passAccuracy: 85.14,
      },
      away: {
        goals: 0,
        goalsConceded: 2,
        cleanSheet: false,
        xg: 0.4,
        xga: 1.4,
        shots: 5,
        corners: 3,
        possession: 41.4,
      },
    });
    expect(result && "odds" in result).toBe(false);
    expect(reports.basis).toHaveBeenCalledWith("match_observation");
    expect(reports.failure).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    expect(calls.map(({ url }) => url)).toEqual([
      "https://mcp.strikerapi.com/v1/list_games",
      "https://mcp.strikerapi.com/v1/get_game",
    ]);
    expect(calls[0].options).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": "test-key" },
      timeoutMs: 3_000,
    });
    expect(JSON.parse(String(calls[0].options?.body))).toEqual({
      league: "soccer",
      date: "2026-08-21",
      limit: 50,
    });
    expect(JSON.parse(String(calls[1].options?.body))).toEqual({
      game_id: "provider-42",
      league: "soccer",
    });
    expect(calls.every(({ options }) => (options?.timeoutMs ?? 4_000) <= 3_000)).toBe(true);
    expect(context.log).toHaveBeenCalledWith(
      `[StrikerAPI] First successful API response (list_games) raw JSON: ${JSON.stringify(GAMES)}`,
    );
  });

  it("uses STRIKER_API_KEY for eligibility and authenticated requests", async () => {
    const { context, calls } = makeContext(
      "configured-key",
      async (url) => url.endsWith("/list_games") ? ok(GAMES) : ok(GAME),
    );

    expect(strikerApiSource.available(MATCH, context)).toBe(true);
    await strikerApiSource.fetch(MATCH, context);
    expect(calls).toHaveLength(2);
    expect(calls[0].options?.headers).toMatchObject({ "x-api-key": "configured-key" });
  });

  it.each(STRIKER_API_KEY_ENV_ALIASES.slice(1))(
    "accepts %s as a StrikerAPI key alias",
    async (envName) => {
      const { context, calls } = makeContext(
        "",
        async (url) => url.endsWith("/list_games") ? ok(GAMES) : ok(GAME),
        { env: (name) => name === envName ? "alias-key" : "" },
      );

      expect(strikerApiSource.available(MATCH, context)).toBe(true);
      await strikerApiSource.fetch(MATCH, context);
      expect(calls[0].options?.headers).toMatchObject({ "x-api-key": "alias-key" });
    },
  );

  it("averages only completed same-season fixtures strictly before the verified kickoff", async () => {
    const makeFixture = (
      id: string,
      kickoff: string,
      homeId: string,
      homeName: string,
      awayId: string,
      awayName: string,
      status = "finished",
      season = "2026/2027",
    ) => ({
      game_id: id,
      starts_at: kickoff,
      status,
      season,
      home: { team_id: homeId, name: homeName },
      away: { team_id: awayId, name: awayName },
      score_home: 1,
      score_away: 0,
    });
    const target = makeFixture(
      "provider-target",
      PRE_MATCH.date,
      "home-1",
      "Arsenal FC",
      "away-1",
      "Chelsea",
      "scheduled",
    );
    const arsenalHome = makeFixture(
      "arsenal-home",
      "2026-08-10T12:00:00.000Z",
      "home-1",
      "Arsenal",
      "opp-1",
      "Liverpool",
    );
    const arsenalAway = makeFixture(
      "arsenal-away",
      "2026-08-17T12:00:00.000Z",
      "opp-2",
      "Manchester City",
      "home-1",
      "Arsenal FC",
      "played",
    );
    const chelseaHome = makeFixture(
      "chelsea-home",
      "2026-08-11T12:00:00.000Z",
      "away-1",
      "Chelsea",
      "opp-3",
      "Fulham",
    );
    const chelseaAway = makeFixture(
      "chelsea-away",
      "2026-08-18T12:00:00.000Z",
      "opp-4",
      "Tottenham",
      "away-1",
      "Chelsea",
    );
    const sameKickoff = makeFixture(
      "same-kickoff",
      PRE_MATCH.date,
      "home-1",
      "Arsenal",
      "opp-5",
      "West Ham",
    );
    const future = makeFixture(
      "future-game",
      "2026-09-03T12:00:00.000Z",
      "away-1",
      "Chelsea",
      "opp-6",
      "Everton",
    );
    const otherSeason = makeFixture(
      "previous-season",
      "2026-07-20T12:00:00.000Z",
      "home-1",
      "Arsenal",
      "opp-7",
      "Brighton",
      "finished",
      "2025/2026",
    );
    const inProgress = makeFixture(
      "in-progress",
      "2026-08-19T12:00:00.000Z",
      "away-1",
      "Chelsea",
      "opp-8",
      "Newcastle",
      "in_progress",
    );
    const historyByTeam: Record<string, unknown[]> = {
      "home-1": [arsenalHome, arsenalAway, sameKickoff, future, otherSeason, inProgress, target],
      "away-1": [chelseaHome, chelseaAway, sameKickoff, future, otherSeason, inProgress, target],
    };
    const historyBoxscores: Record<string, {
      home: { id: string; name: string; xg: number };
      away: { id: string; name: string; xg: number };
    }> = {
      "arsenal-home": {
        home: { id: "home-1", name: "Arsenal", xg: 1.5 },
        away: { id: "opp-1", name: "Liverpool", xg: 0.5 },
      },
      "arsenal-away": {
        home: { id: "opp-2", name: "Manchester City", xg: 2 },
        away: { id: "home-1", name: "Arsenal FC", xg: 1 },
      },
      "chelsea-home": {
        home: { id: "away-1", name: "Chelsea", xg: 1.2 },
        away: { id: "opp-3", name: "Fulham", xg: 0.8 },
      },
      "chelsea-away": {
        home: { id: "opp-4", name: "Tottenham", xg: 2 },
        away: { id: "away-1", name: "Chelsea", xg: 1 },
      },
    };
    const reports = { basis: vi.fn(), samples: vi.fn(), failure: vi.fn() };
    const { context, calls } = makeContext("test-key", async (url, options) => {
      if (!url.endsWith("/list_games") && !url.endsWith("/get_game")) {
        return { status: "not-found", httpStatus: 404 };
      }
      if (url.endsWith("/list_games")) {
        const requestBody = JSON.parse(String(options?.body)) as { team?: string };
        return requestBody.team
          ? ok({ data: { games: historyByTeam[requestBody.team] ?? [] } })
          : ok({ data: { games: [target] } });
      }
      const { game_id: id } = JSON.parse(String(options?.body)) as { game_id: string };
      const stat = historyBoxscores[id];
      const fixture = [...historyByTeam["home-1"], ...historyByTeam["away-1"]]
        .find((row) => (row as { game_id: string }).game_id === id) as {
          game_id: string;
          starts_at: string;
        } | undefined;
      if (!stat || !fixture) return { status: "not-found", httpStatus: 404 };
      return ok({ data: {
        game: {
          game_id: id,
          starts_at: fixture.starts_at,
          home: { team_id: stat.home.id, name: stat.home.name },
          away: { team_id: stat.away.id, name: stat.away.name },
        },
        team_stats: [
          { team_id: stat.home.id, home: true, xg: stat.home.xg },
          { team_id: stat.away.id, home: false, xg: stat.away.xg },
        ],
      } });
    }, {
      timeoutMs: 10_000,
      reportMeasurementBasis: reports.basis,
      reportFieldSampleSizes: reports.samples,
      reportFailure: reports.failure,
    });

    const result = await strikerApiSource.fetch(PRE_MATCH, context);

    expect(result).toEqual({
      home: { xg: 1.25, xga: 1.25 },
      away: { xg: 1.1, xga: 1.4 },
    });
    expect(reports.basis).toHaveBeenCalledWith("average");
    expect(reports.samples).toHaveBeenCalledWith({
      home: { xg: 2, xga: 2 },
      away: { xg: 2, xga: 2 },
    });
    expect(reports.failure).not.toHaveBeenCalled();
    expect(JSON.parse(String(calls[0].options?.body))).toEqual({
      league: "soccer",
      date: "2026-09-02",
      limit: 50,
      season: 2026,
    });
    const listRequests = calls.filter(({ url }) => url.endsWith("/list_games"));
    const boxscoreRequests = calls.filter(({ url }) => url.endsWith("/get_game"));
    expect(listRequests).toHaveLength(3);
    expect(boxscoreRequests.map(({ options }) =>
      (JSON.parse(String(options?.body)) as { game_id: string }).game_id,
    ).sort()).toEqual(["arsenal-away", "arsenal-home", "chelsea-away", "chelsea-home"]);
    expect(boxscoreRequests.every(({ options }) =>
      (JSON.parse(String(options?.body)) as { league: string }).league === "soccer",
    )).toBe(true);
    expect(calls.every(({ options }) => (options?.timeoutMs ?? 4_000) <= 3_000)).toBe(true);
  });

  it("Refresh All bypasses StrikerAPI's cached history and boxscore payloads", async () => {
    const target = {
      game_id: "provider-target",
      starts_at: PRE_MATCH.date,
      season: "2026/2027",
      status: "scheduled",
      home: { team_id: "home-1", name: "Arsenal" },
      away: { team_id: "away-1", name: "Chelsea" },
    };
    const previous = {
      game_id: "history-42",
      starts_at: "2026-08-21T12:00:00.000Z",
      season: "2026/2027",
      status: "finished",
      home: { team_id: "home-1", name: "Arsenal" },
      away: { team_id: "away-1", name: "Chelsea" },
      score_home: 1,
      score_away: 0,
    };
    const historicalXg = [
      { home: 1.4, away: 0.4 },
      { home: 2, away: 0.7 },
    ];
    let historicalRequest = 0;
    const { context, calls } = makeContext("test-key", async (url, options) => {
      if (url.endsWith("/list_games")) {
        const body = JSON.parse(String(options?.body)) as { team?: string };
        return body.team ? ok({ data: { games: [previous] } }) : ok({ data: { games: [target] } });
      }
      if (url.endsWith("/get_game")) {
        const values = historicalXg[historicalRequest++];
        return ok({
          data: {
            game: {
              game_id: "history-42",
              starts_at: previous.starts_at,
              home: previous.home,
              away: previous.away,
            },
            team_stats: [
              { team_id: "home-1", home: true, xg: values.home },
              { team_id: "away-1", home: false, xg: values.away },
            ],
          },
        });
      }
      return { status: "not-found", httpStatus: 404 };
    }, { timeoutMs: 10_000 });

    const initial = await strikerApiSource.fetch(PRE_MATCH, context);
    const refreshed = await strikerApiSource.fetch(PRE_MATCH, { ...context, forceRefresh: true });

    expect(initial).toEqual({
      home: { xg: 1.4, xga: 0.4 },
      away: { xg: 0.4, xga: 1.4 },
    });
    expect(refreshed).toEqual({
      home: { xg: 2, xga: 0.7 },
      away: { xg: 0.7, xga: 2 },
    });
    expect(calls.filter(({ url }) => url.endsWith("/list_games"))).toHaveLength(6);
    expect(calls.filter(({ url }) => url.endsWith("/get_game"))).toHaveLength(2);
  });

  it("does not make a request for missing keys, pre-match fixtures, invalid dates, or unmapped leagues", async () => {
    const http = vi.fn(async () => ok(GAMES));
    const { context: noKey } = makeContext("", http);
    const { context: keyed } = makeContext("test-key", http);

    expect(strikerApiSource.available(MATCH, noKey)).toBe(false);
    expect(strikerApiSource.available({ ...MATCH, state: "pre" }, keyed)).toBe(false);
    expect(strikerApiSource.available({ ...MATCH, date: "not-a-date" }, keyed)).toBe(false);
    expect(strikerApiSource.available({ ...MATCH, leagueSlug: "eng.3" }, keyed)).toBe(false);
    expect(await strikerApiSource.fetch({ ...MATCH, state: "pre" }, keyed)).toBeNull();
    expect(http).not.toHaveBeenCalled();
  });

  it("refuses ambiguous or reversed fixture identities and never requests their boxscore", async () => {
    const duplicate = {
      data: {
        games: [
          ...GAMES.data.games,
          { ...GAMES.data.games[0], game_id: "provider-43" },
        ],
      },
    };
    const http = vi.fn(async () => ok(duplicate));
    const { context } = makeContext("test-key", http);

    expect(resolveStrikerApiGame(duplicate, MATCH)).toBeNull();
    expect(await strikerApiSource.fetch(MATCH, context)).toBeNull();
    expect(http).toHaveBeenCalledOnce();

    const reversed = {
      data: { games: [{ ...GAMES.data.games[0], home: GAMES.data.games[0].away, away: GAMES.data.games[0].home }] },
    };
    expect(resolveStrikerApiGame(reversed, MATCH)).toBeNull();
  });

  it("fails softly and reports rate limits without attempting a fallback endpoint", async () => {
    const reportRateLimit = vi.fn();
    const { context, calls } = makeContext("test-key", async () => ({
      status: "rate-limited",
      httpStatus: 429,
    }), { reportRateLimit });

    expect(await strikerApiSource.fetch(MATCH, context)).toBeNull();
    expect(reportRateLimit).toHaveBeenCalledWith("StrikerAPI HTTP 429");
    expect(calls).toHaveLength(1);
  });
});
