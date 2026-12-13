import { describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResult } from "../http";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import { resolveStrikerApiGame, strikerApiSource } from "./strikerApi";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "post",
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
    expect(resolveStrikerApiGame({ data: GAMES.data.games }, MATCH)).toEqual({ id: "provider-42" });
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
