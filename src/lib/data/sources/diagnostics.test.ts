// Source-level tests for the fixture-id resolution, 403 diagnostics, league
// gates and the aggregator's end-of-walk summary + diagnostics trace.
//
// The global `fetch` is stubbed per test; sources go through the real
// fail-soft HTTP layer, so status classification (403 / 404 / rate-limit)
// behaves exactly as in production.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout } from "../http";
import type { HttpResult } from "../http";
import { StatsAggregator } from "../aggregator";
import type { SourceContext, SourceHandler } from "./context";
import type { MatchStatsQuery } from "../types";

import {
  apiFootballSource,
  checkApiFootballKey,
  clearFixtureIdCache,
  footballSeason,
  LEAGUE_IDS,
} from "./apiFootball";
import { statsbombSource } from "./statsbomb";
import {
  findFbrefMatchId,
  fbrefSource,
  resetFbrefRateLimiter,
} from "./fbref";
import {
  leagueCovered,
  worldcup2026Source,
} from "./worldcup2026";
import {
  findUnderstatMatchId,
  normaliseUnderstatPreMatchHistory,
  UNDERSTAT_LEAGUE_SLUGS,
  understatSeasonFor,
  understatSource,
} from "./understat";
import {
  thesportsdbSource,
  resetTheSportsDbNotice,
  resetTheSportsDbRateLimitForTests,
} from "./thesportsdb";
import { HIGHLIGHTLY_CAPABILITIES, highlightlySource } from "./highlightly";
import { datafcSource } from "./datafc";
import { githubDatasetsSource } from "./githubDatasets";
import { SPORTSCORE_CAPABILITIES, sportscoreSource } from "./sportscore";
import { OPENFOOT_CAPABILITIES, openfootSource } from "./openfoot";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00Z",
};

// ─── stub helpers ─────────────────────────────────────────────────────────────

interface Route {
  match: RegExp;
  status?: number;
  body: unknown;
}

function stubFetch(routes: Route[]): { calls: string[]; headers: Record<string, Record<string, string>> } {
  const calls: string[] = [];
  const headers: Record<string, Record<string, string>> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      calls.push(u);
      headers[u] = (init?.headers ?? {}) as Record<string, string>;
      for (const r of routes) {
        if (r.match.test(u)) {
          const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
          return new Response(body, {
            status: r.status ?? 200,
            headers: { "content-type": typeof r.body === "string" ? "text/html" : "application/json" },
          });
        }
      }
      return new Response(JSON.stringify({ error: "no route" }), { status: 500 });
    }),
  );
  return { calls, headers };
}

function makeCtx(env: Record<string, string> = {}, lines: string[] = [], reportRateLimit?: (reason?: string) => void): SourceContext {
  return {
    http: (u, o) => fetchWithTimeout(u, o),
    env: (n) => (env[n] ?? "").trim(),
    timeoutMs: 4000,
    now: () => Date.now(),
    log: (m) => lines.push(m),
    ...(reportRateLimit ? { reportRateLimit } : {}),
  };
}

const ENV_KEYS = [
  "API_FOOTBALL_KEY",
  "FOOTBALL_API_KEY",
  "OPENFOOT_API_KEY",
  "DATAFCC_ENDPOINT",
  "THESPORTSDB_KEY",
  "HIGHLIGHTLY_KEY",
] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  clearFixtureIdCache();
  resetFbrefRateLimiter();
  resetTheSportsDbNotice();
  resetTheSportsDbRateLimitForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// ─── API-Football: fixture id resolution (Problems 1 + 2) ────────────────────

describe("API-Football fixture resolution", () => {
  const fixturesList = {
    errors: [],
    results: 1,
    response: [
      {
        fixture: { id: 9988877, date: "2026-08-21T19:00:00Z" },
        teams: { home: { name: "Arsenal" }, away: { name: "Chelsea" } },
        goals: { home: 1, away: 2 },
      },
    ],
  };
  const statsBody = {
    errors: [],
    results: 2,
    response: [
      {
        team: { name: "Arsenal" },
        statistics: [
          { type: "Total Shots", value: "14" },
          { type: "Expected Goals (xG)", value: "1.4" },
          { type: "Expected Goals Against (xGA)", value: "2.5" },
          { type: "Ball Possession %", value: "55%" },
        ],
      },
      {
        team: { name: "Chelsea" },
        statistics: [
          { type: "Total Shots", value: "9" },
          { type: "Expected Goals (xG)", value: "0.9" },
          { type: "Expected Goals Against (xGA)", value: "0.4" },
          { type: "Ball Possession %", value: "45%" },
        ],
      },
    ],
  };

  it("queries /fixtures by date + league + season and resolves the real fixture id", async () => {
    process.env.API_FOOTBALL_KEY = "test-key";
    const { calls } = stubFetch([
      { match: /\/fixtures\?date=2026-08-21&league=39&season=2026/, body: fixturesList },
      { match: /\/fixtures\/statistics\?fixture=9988877/, body: statsBody },
    ]);
    const lines: string[] = [];
    const payload = await apiFootballSource.fetch(
      MATCH,
      makeCtx({ API_FOOTBALL_KEY: "test-key" }, lines),
    );

    expect(payload).not.toBeNull();
    expect(payload!.home.shots).toBe(14);
    expect(payload!.home.xg).toBe(1.4);
    expect(payload!.home.xga).toBe(2.5);
    expect(payload!.away.xga).toBe(0.4);
    expect(payload!.home.possession).toBe(55);
    expect(payload!.away.goals).toBe(2);
    expect(payload!.home.goals).toBe(1);
    expect(payload!.home.cleanSheet).toBe(false);

    // League id map: eng.1 → 39; season from an August date is the same year.
    expect(calls[0]).toContain("date=2026-08-21");
    expect(calls[0]).toContain("league=39");
    expect(calls[0]).toContain("season=2026");
    expect(calls[1]).toContain("fixture=9988877");
    expect(lines.some((l) => l.includes("[API-Football] Resolved fixture 9988877 for Arsenal vs Chelsea"))).toBe(true);
  });

  it("caches the resolved fixture id — a repeated query never re-looks-up", async () => {
    process.env.API_FOOTBALL_KEY = "test-key";
    const { calls } = stubFetch([
      { match: /\/fixtures\?date=2026-08-21/, body: fixturesList },
      { match: /\/fixtures\/statistics\?fixture=9988877/, body: statsBody },
    ]);
    const ctx = makeCtx({ API_FOOTBALL_KEY: "test-key" });
    await apiFootballSource.fetch(MATCH, ctx);
    await apiFootballSource.fetch(MATCH, ctx);

    const fixtureLookups = calls.filter((u) => /\/fixtures\?/.test(u));
    const statsCalls = calls.filter((u) => /\/fixtures\/statistics/.test(u));
    expect(fixtureLookups).toHaveLength(1); // second fetch hit the cache
    expect(statsCalls).toHaveLength(2);
  });

  it("computes the football season from the match date", () => {
    expect(footballSeason("2026-08-21")).toBe(2026); // Aug → new season starts
    expect(footballSeason("2026-03-05")).toBe(2025); // March → previous year
    expect(footballSeason("2027-01-10")).toBe(2026);
  });

  it("logs the exact 403 body, classifies it and arms the rate-limit backoff", async () => {
    process.env.API_FOOTBALL_KEY = "test-key";
    const body403 = {
      errors: [{ code: 1004, info: "Your daily requests limit has been reached" }],
      results: 0,
      response: [],
    };
    stubFetch([
      { match: /\/fixtures\?/, status: 403, body: body403 },
    ]);
    const lines: string[] = [];
    const rateLimitCalls: string[] = [];
    const ctx = makeCtx(
      { API_FOOTBALL_KEY: "test-key" },
      lines,
      (reason) => rateLimitCalls.push(reason ?? ""),
    );

    const payload = await apiFootballSource.fetch(MATCH, ctx);
    expect(payload).toBeNull();

    // Exact body printed (once — repeated 403s across fallback URLs are deduped).
    const bodyLines = lines.filter((l) => l.includes("response body:"));
    expect(bodyLines).toHaveLength(1);
    expect(bodyLines[0]).toContain("Your daily requests limit has been reached");
    expect(lines.some((l) => l.includes("403 classification: RATE LIMIT"))).toBe(true);
    expect(rateLimitCalls.length).toBeGreaterThan(0);

    // Negative result is cached — the retry does not hit the network again.
    const { calls: secondCalls } = stubFetch([
      { match: /\/fixtures\?/, status: 403, body: body403 },
    ]);
    await apiFootballSource.fetch(MATCH, makeCtx({ API_FOOTBALL_KEY: "test-key" }));
    expect(secondCalls).toHaveLength(0);
  });
});

// ─── API-Football: key health check (Problem 1) ──────────────────────────────

describe("checkApiFootballKey", () => {
  it("reports no-key cleanly without any network call", async () => {
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;
    const { calls } = stubFetch([]);
    const lines: string[] = [];
    const report = await checkApiFootballKey({ log: (m) => lines.push(m) });
    expect(report.configured).toBe(false);
    expect(report.valid).toBeNull();
    expect(calls).toHaveLength(0);
    expect(lines.some((l) => l.includes("NO KEY CONFIGURED"))).toBe(true);
  });

  it("verifies a valid key against /status", async () => {
    process.env.API_FOOTBALL_KEY = "test-key";
    stubFetch([
      { match: /\/status$/, body: { errors: [], results: 202, response: [] } },
    ]);
    const lines: string[] = [];
    const report = await checkApiFootballKey({ log: (m) => lines.push(m) });
    expect(report.valid).toBe(true);
    expect(report.resultsCount).toBe(202);
    expect(lines.some((l) => l.includes("key check: OK"))).toBe(true);
  });

  it("logs the exact body when the key is rejected", async () => {
    process.env.API_FOOTBALL_KEY = "expired-key";
    stubFetch([
      {
        match: /\/status$/,
        status: 403,
        body: { errors: [{ code: 1003, info: "Invalid API key. Please log in to your account in order to obtain your API key." }], results: 0, response: [] },
      },
    ]);
    const lines: string[] = [];
    const report = await checkApiFootballKey({ log: (m) => lines.push(m) });
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.includes("Invalid API key"))).toBe(true);
    expect(lines.some((l) => l.includes("key check: REJECTED"))).toBe(true);
  });
});

// ─── OpenFootAPI: native fixture IDs, shot attribution and state gate ────────

describe("OpenFootAPI", () => {
  it("resolves its native fixture ID and attributes shot-map rows to the fixture sides", async () => {
    const { calls, headers } = stubFetch([
      {
        match: /openfootapi\.com\/v1\/matches\?date=2026-08-21$/,
        body: { data: [{
          id: "match_fmb_eng_20260821_ars_che",
          kickoffAt: "2026-08-21T19:00:00.000Z",
          homeTeam: { id: "of-home", name: "Arsenal" },
          awayTeam: { id: "of-away", name: "Chelsea" },
        }] },
      },
      {
        match: /\/matches\/match_fmb_eng_20260821_ars_che\/xg$/,
        body: { data: {
          homeXG: 1.5,
          awayXG: 0.8,
          shots: [
            { teamId: "of-home", result: "Goal" },
            { teamId: "of-home", result: "BlockedShot" },
            { teamId: "of-away", result: "SavedShot" },
            { teamId: "of-away", result: "ShotOnPost" },
          ],
        } },
      },
    ]);

    const payload = await openfootSource.fetch(
      { ...MATCH, state: "post", eventId: "401879288" },
      makeCtx({ OPENFOOT_API_KEY: "key" }),
    );

    expect(calls).toEqual([
      "https://openfootapi.com/v1/matches?date=2026-08-21",
      "https://openfootapi.com/v1/matches/match_fmb_eng_20260821_ars_che/xg",
    ]);
    expect(headers[calls[0]]).toMatchObject({ Authorization: "Bearer key", Accept: "application/json" });
    expect(payload?.home).toMatchObject({ xg: 1.5, shots: 2, shotsOnTarget: 1, xgPerShot: 0.75 });
    expect(payload?.away).toMatchObject({ xg: 0.8, shots: 2, shotsOnTarget: 1, xgPerShot: 0.4 });
    expect(OPENFOOT_CAPABILITIES).toContain("xgPerShot");
  });

  it("rejects ambiguous fixture matches and never sends an ESPN ID to the xG endpoint", async () => {
    const { calls } = stubFetch([
      {
        match: /openfootapi\.com\/v1\/matches\?date=/,
        body: { data: [
          { id: "native-1", homeTeam: { name: "Arsenal" }, awayTeam: { name: "Chelsea" } },
          { id: "native-2", homeTeam: { name: "Arsenal" }, awayTeam: { name: "Chelsea" } },
        ] },
      },
    ]);

    const payload = await openfootSource.fetch(
      { ...MATCH, state: "post" },
      makeCtx({ OPENFOOT_API_KEY: "key" }),
    );

    expect(payload).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("/matches/401879288/xg");
  });

  it("skips xG lookup for an upcoming fixture before contacting the provider", async () => {
    const { calls } = stubFetch([]);
    const ctx = makeCtx({ OPENFOOT_API_KEY: "key" });
    const query = { ...MATCH, state: "pre" as const };

    expect(openfootSource.available(query, ctx)).toBe(false);
    await expect(openfootSource.fetch(query, ctx)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("optional source environment gates", () => {
  it("fails softly and makes no request when required configuration is absent", async () => {
    const { calls } = stubFetch([]);
    const ctx = makeCtx({});
    const keyedSources = [apiFootballSource, openfootSource, datafcSource, highlightlySource];

    for (const source of keyedSources) {
      expect(source.available(MATCH, ctx), `${source.name} should be unavailable without its env value`).toBe(false);
      await expect(source.fetch(MATCH, ctx), `${source.name} should return null without its env value`).resolves.toBeNull();
    }

    expect(calls).toEqual([]);
  });
});

// ─── SportScore: declared capability aliases ────────────────────────────────

describe("SportScore", () => {
  it("maps the provider's normalized 'Aerials Won' label to aerial duels", async () => {
    stubFetch([
      {
        match: /\/api\/widget\/matches\/\?sport=football/,
        body: { matches: [{ home: "Arsenal", away: "Chelsea", slug: "arsenal-chelsea" }] },
      },
      {
        match: /\/api\/widget\/match\/\?sport=football/,
        body: { match: {
          home: { "Aerials Won": 8, Interceptions: 11, xG: 1.5, Shots: 10 },
          away: { "Aerials Won": 5, Interceptions: 7, xG: 0.8, Shots: 5 },
        } },
      },
    ]);

    const payload = await sportscoreSource.fetch(MATCH, makeCtx());

    expect(payload?.home.aerialBattlesWon).toBe(8);
    expect(payload?.away.aerialBattlesWon).toBe(5);
    expect(payload?.home.interceptions).toBe(11);
    expect(payload?.away.interceptions).toBe(7);
    expect(payload?.home.xgPerShot).toBe(0.15);
    expect(payload?.away.xgPerShot).toBe(0.16);
    expect(SPORTSCORE_CAPABILITIES).toContain("xgPerShot");
  });

  it("falls back to the direct event ID after a slug miss and verifies both team names", async () => {
    const { calls } = stubFetch([
      {
        match: /\/api\/widget\/matches\/\?sport=football/,
        body: { matches: [] },
      },
      {
        match: /\/api\/v1\/matches\/401879288$/,
        body: { match: {
          home: { name: "Manchester City", Shots: 14 },
          away: { name: "Chelsea", Shots: 9 },
        } },
      },
    ]);

    const payload = await sportscoreSource.fetch(MATCH, makeCtx());

    expect(payload).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/api/widget/matches/");
    expect(calls[1]).toContain("sportscore.io/api/v1/matches/401879288");
  });

  it("accepts direct-ID stats only when the response echoes the requested fixture", async () => {
    const { calls } = stubFetch([
      {
        match: /\/api\/widget\/matches\/\?sport=football/,
        body: { matches: [] },
      },
      {
        match: /\/api\/v1\/matches\/401879288$/,
        body: { match: {
          home: { name: "Arsenal", xG: 1.4, Shots: 14 },
          away: { name: "Chelsea", xG: 0.8, Shots: 10 },
        } },
      },
    ]);

    const payload = await sportscoreSource.fetch(MATCH, makeCtx());

    expect(payload?.home.shots).toBe(14);
    expect(payload?.away.shots).toBe(10);
    expect(payload?.home.xgPerShot).toBe(0.1);
    expect(payload?.away.xgPerShot).toBe(0.08);
    expect(calls).toHaveLength(2);
  });
});

// ─── TheSportsDB: free test key default (Problem 5) ──────────────────────────

describe("TheSportsDB", () => {
  it("always available and falls back to the free test key 3 with a log", async () => {
    delete process.env.THESPORTSDB_KEY;
    const { calls } = stubFetch([
      {
        match: /\/api\/v1\/json\/3\/lookupevent\.php\?id=123456/,
        body: {
          events: [
            {
              idEvent: "123456",
              strHomeTeam: "Arsenal",
              strAwayTeam: "Chelsea",
              intHomeScore: "1",
              intAwayScore: "2",
              intHomeShots: "14",
            },
          ],
        },
      },
    ]);
    const lines: string[] = [];
    const available = thesportsdbSource.available(MATCH, makeCtx({}, lines));
    expect(available).toBe(true);

    const payload = await thesportsdbSource.fetch(
      { ...MATCH, eventId: "tsdb:123456" },
      makeCtx({}, lines),
    );
    expect(payload).not.toBeNull();
    expect(payload!.away.goals).toBe(2);
    expect(payload!.home.shots).toBe(14);
    expect(calls[0]).toContain("/api/v1/json/3/lookupevent.php");
    expect(lines.some((l) => l.includes("[TheSportsDB] Using free test key (rate-limited)."))).toBe(true);
  });

  it("enforces the 30-request rolling window on the shared source handler", async () => {
    delete process.env.THESPORTSDB_KEY;
    const { calls } = stubFetch([{
      match: /lookupevent[.]php[?]id=/,
      status: 404,
      body: { events: [] },
    }]);
    const reportRateLimit = vi.fn();

    for (let request = 0; request < 31; request += 1) {
      await thesportsdbSource.fetch(
        { ...MATCH, eventId: `tsdb:${123_000 + request}`, state: "post" },
        makeCtx({}, [], reportRateLimit),
      );
    }

    expect(calls).toHaveLength(30);
    expect(reportRateLimit).toHaveBeenCalledTimes(1);
    expect(calls.every((url) => url.includes("/api/v1/json/3/lookupevent.php"))).toBe(true);

    const aggregator = new StatsAggregator({
      handlers: { TheSportsDB: thesportsdbSource },
      log: () => {},
    });
    const trace = await aggregator.fetchWithTrace(
      { ...MATCH, eventId: "tsdb:123999", state: "post" },
      { force: true },
    );
    expect(trace.attempts.find((attempt) => attempt.source === "TheSportsDB")?.reason)
      .toBe("rate-limited");
  });

  it("falls back to searchteams + eventslast last-5 averages when the event has no scores yet (pre-match)", async () => {
    delete process.env.THESPORTSDB_KEY;
    stubFetch([
      {
        match: /\/api\/v1\/json\/3\/lookupevent\.php\?id=999/,
        body: {
          events: [
            {
              idEvent: "999",
              strHomeTeam: "Arsenal",
              strAwayTeam: "Chelsea",
              intHomeScore: null,
              intAwayScore: null,
            },
          ],
        },
      },
      {
        match: /searchteams\.php\?t=Arsenal/,
        body: { teams: [{ idTeam: "133604", strTeam: "Arsenal" }] },
      },
      {
        match: /searchteams\.php\?t=Chelsea/,
        body: { teams: [{ idTeam: "133610", strTeam: "Chelsea" }] },
      },
      {
        match: /eventslast\.php\?id=133604/,
        body: {
          results: [
            { strHomeTeam: "Arsenal", strAwayTeam: "Fulham", intHomeScore: "2", intAwayScore: "0" },
            { strHomeTeam: "Liverpool", strAwayTeam: "Arsenal", intHomeScore: "1", intAwayScore: "1" },
          ],
        },
      },
      {
        match: /eventslast\.php\?id=133610/,
        body: {
          results: [
            { strHomeTeam: "Chelsea", strAwayTeam: "Spurs", intHomeScore: "1", intAwayScore: "1" },
          ],
        },
      },
    ]);
    const lines: string[] = [];
    const payload = await thesportsdbSource.fetch(
      { ...MATCH, eventId: "tsdb:999", state: "pre" },
      makeCtx({}, lines),
    );
    expect(payload).not.toBeNull();
    // Arsenal: scored (2+1)/2 = 1.5, conceded (0+1)/2 = 0.5.
    expect(payload!.home.goals).toBeCloseTo(1.5, 2);
    expect(payload!.home.goalsConceded).toBeCloseTo(0.5, 2);
    // Chelsea: 1 scored / 1 conceded across its single usable result.
    expect(payload!.away.goals).toBeCloseTo(1, 2);
    expect(payload!.away.goalsConceded).toBeCloseTo(1, 2);
    expect(lines.some((l) => l.includes("eventslast last-5"))).toBe(true);
  });

  it("merges TheSportsDB pre-match averages through the aggregator with field attribution", async () => {
    delete process.env.THESPORTSDB_KEY;
    const { calls } = stubFetch([
      {
        match: /\/api\/v1\/json\/3\/lookupevent\.php\?id=999/,
        body: { events: [{
          idEvent: "999", strHomeTeam: "Arsenal", strAwayTeam: "Chelsea",
          intHomeScore: null, intAwayScore: null,
        }] },
      },
      { match: /searchteams\.php\?t=Arsenal/, body: { teams: [{ idTeam: "133604", strTeam: "Arsenal" }] } },
      { match: /searchteams\.php\?t=Chelsea/, body: { teams: [{ idTeam: "133610", strTeam: "Chelsea" }] } },
      {
        match: /eventslast\.php\?id=133604/,
        body: { results: [
          { strHomeTeam: "Arsenal", strAwayTeam: "Fulham", intHomeScore: "2", intAwayScore: "0" },
          { strHomeTeam: "Liverpool", strAwayTeam: "Arsenal", intHomeScore: "1", intAwayScore: "1" },
        ] },
      },
      {
        match: /eventslast\.php\?id=133610/,
        body: { results: [
          { strHomeTeam: "Chelsea", strAwayTeam: "Spurs", intHomeScore: "1", intAwayScore: "1" },
        ] },
      },
    ]);
    const agg = new StatsAggregator({ handlers: { TheSportsDB: thesportsdbSource }, log: () => {} });

    const trace = await agg.fetchWithTrace({ ...MATCH, eventId: "tsdb:999", state: "pre" });

    expect(trace.stats?.home.goals).toBeCloseTo(1.5, 2);
    expect(trace.stats?.away.goals).toBeCloseTo(1, 2);
    expect(trace.fieldSources.home.goals).toBe("TheSportsDB");
    expect(trace.fieldSources.away.goalsConceded).toBe("TheSportsDB");
    expect(trace.attempts.find((attempt) => attempt.source === "TheSportsDB")?.fields).toBeGreaterThan(0);
    expect(calls.some((url) => url.includes("eventslast.php?id=133604"))).toBe(true);
  });

  it.each(["in", "post"] as const)(
    "does not substitute last-5 averages for a %s match with no event stats",
    async (state) => {
      delete process.env.THESPORTSDB_KEY;
      const { calls } = stubFetch([
        {
          match: /\/api\/v1\/json\/3\/lookupevent\.php\?id=999/,
          body: { events: [{
            idEvent: "999", strHomeTeam: "Arsenal", strAwayTeam: "Chelsea",
            intHomeScore: null, intAwayScore: null,
          }] },
        },
      ]);
      const agg = new StatsAggregator({ handlers: { TheSportsDB: thesportsdbSource }, log: () => {} });

      const trace = await agg.fetchWithTrace({ ...MATCH, eventId: "tsdb:999", state });

      expect(trace.stats).toBeNull();
      expect(trace.attempts.find((attempt) => attempt.source === "TheSportsDB")?.fields).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls.some((url) => url.includes("eventslast.php"))).toBe(false);
    },
  );
});

// ─── worldcup2026: covered-league gate (Problem 7) ───────────────────────────

describe("worldcup2026 gate", () => {
  it("skips uncovered leagues with a clear log, before any request", async () => {
    const { calls } = stubFetch([]);
    const lines: string[] = [];
    const available = worldcup2026Source.available(MATCH, makeCtx({}, lines));
    expect(available).toBe(false);
    expect(calls).toHaveLength(0);
    expect(lines.some((l) => l.includes("[worldcup2026] League not covered — skipping."))).toBe(true);
  });

  it("allows the World Cup slugs through", () => {
    expect(leagueCovered("fifa.world")).toBe(true);
    expect(leagueCovered("fifa.worldcup")).toBe(true);
    expect(leagueCovered("eng.1")).toBe(false);
  });
});

// ─── StatsBomb: graceful skip for missing matches (Problem 3) ────────────────

describe("StatsBomb", () => {
  it("skips with a clear log when the match is not in the open data", async () => {
    // competitions.json with only a historical 2017/18 Premier League season:
    // no candidate season covers 2026 → nothing to fetch, clean skip.
    stubFetch([
      {
        match: /competitions\.json$/,
        body: [
          { competition_id: 2, season_id: 31, season_name: "2017/2018", competition_name: "Barclays Premier League" },
        ],
      },
    ]);
    const lines: string[] = [];
    const payload = await statsbombSource.fetch(MATCH, makeCtx({}, lines));
    expect(payload).toBeNull();
    expect(lines.some((l) => l.includes("[StatsBomb] Match 401879288 not in StatsBomb open data — skipping."))).toBe(true);
  });
});

// ─── FBref: id resolution + headers + 403 handling (Problem 4) ───────────────

describe("FBref", () => {
  const scheduleHtml = `
    <table>
      <tr>
        <td class="fw-bold">Aug 21</td>
        <td><span class="table_team table_home"><a href="/en/squads/123/Arsenal">Arsenal</a></span></td>
        <td class="score">1</td>
        <td><span class="table_team table_away"><a href="/en/squads/456/Chelsea">Chelsea</a></span></td>
        <td><a href="/en/matches/abc12345/2026-08-21/Arsenal-vs-Chelsea">match report</a></td>
      </tr>
      <tr>
        <td class="fw-bold">Aug 22</td>
        <td><span class="table_team table_home"><a href="/en/squads/789/Liverpool">Liverpool</a></span></td>
        <td class="score">2</td>
        <td><span class="table_team table_away"><a href="/en/squads/321/Spurs">Tottenham</a></span></td>
        <td><a href="/en/matches/ffff0000/2026-08-22/Liverpool-vs-Tottenham">match report</a></td>
      </tr>
    </table>`;
  const matchHtml = `
    <table class="stats">
      <tr><th>Possession %</th><td>55</td><td>45</td></tr>
      <tr><th>Expected Goals (xG)</th><td>1.5</td><td>0.8</td></tr>
      <tr><th>Shots on target</th><td>7</td><td>4</td></tr>
    </table>`;

  it("finds the FBref hex id on the schedule page (fixture URL pattern)", () => {
    const id = findFbrefMatchId(scheduleHtml, MATCH);
    expect(id).toBe("abc12345");
    // The reversed pair must not match the row.
    expect(findFbrefMatchId(scheduleHtml, { ...MATCH, homeTeam: "Chelsea", awayTeam: "Arsenal" })).toBeNull();
  });

  it("resolves via the schedule, sends browser headers + Referer, and parses the match page", async () => {
    const { calls, headers } = stubFetch([
      { match: /\/comps\/9\/schedule\/2026\/Premier-League-Schedule-and-Results/, body: scheduleHtml },
      { match: /\/en\/matches\/abc12345\//, body: matchHtml },
      { match: /\/en\/comps\/9\//, body: "<table></table>" },
    ]);
    const lines: string[] = [];
    const payload = await fbrefSource.fetch(MATCH, makeCtx({}, lines));
    expect(payload).not.toBeNull();
    expect(payload!.home.possession).toBe(55);
    expect(payload!.home.xg).toBe(1.5);
    expect(payload!.home.xga).toBe(0.8);
    expect(payload!.away.xga).toBe(1.5);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("/comps/9/schedule/2026/Premier-League-Schedule-and-Results");
    expect(calls[1]).toContain("/en/matches/abc12345/");
    expect(calls[2]).toContain("/comps/9/");
    for (const url of calls) {
      expect(headers[url]["User-Agent"]).toContain("Mozilla/5.0");
      expect(headers[url].Referer).toBe("https://fbref.com/");
    }
    expect(lines.some((l) => l.includes("[FBref] Resolved match id abc12345"))).toBe(true);
  });

  it("serializes concurrent requests with at least one second between starts", async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      let releaseFirst!: (result: HttpResult) => void;
      const ctx: SourceContext = {
        ...makeCtx(),
        http: async () => {
          starts.push(Date.now());
          if (starts.length === 1) {
            return new Promise<HttpResult>((resolve) => { releaseFirst = resolve; });
          }
          return { status: "ok", data: "<table></table>", httpStatus: 200 };
        },
      };

      const first = fbrefSource.fetch({ ...MATCH, state: "pre" }, ctx);
      const second = fbrefSource.fetch({ ...MATCH, state: "pre" }, ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(starts).toHaveLength(1);

      releaseFirst({ status: "ok", data: "<table></table>", httpStatus: 200 });
      await vi.advanceTimersByTimeAsync(0);
      expect(starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);

      expect(starts).toHaveLength(2);
      expect(starts[1] - starts[0]).toBe(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs clearly and moves on when FBref 403s the schedule lookup", async () => {
    stubFetch([
      { match: /\/comps\/9\/schedule\//, status: 403, body: "Access denied" },
    ]);
    const lines: string[] = [];
    const payload = await fbrefSource.fetch(MATCH, makeCtx({}, lines));
    expect(payload).toBeNull();
    expect(lines.some((l) => l.includes("[FBref] HTTP 403") && l.includes("blocked"))).toBe(true);
  });

  it("respects the fbref: namespaced id and skips resolution", async () => {
    const { calls } = stubFetch([
      { match: /\/en\/matches\/ffff0000\//, body: matchHtml },
      { match: /\/en\/comps\/9\//, body: "<table></table>" },
    ]);
    await fbrefSource.fetch({ ...MATCH, eventId: "fbref:ffff0000" }, makeCtx({}));
    expect(calls.some((u) => u.includes("/schedule/"))).toBe(false);
  });

  it("uses only season-to-date squad averages for an upcoming fixture", async () => {
    const leagueHtml = `
      <table><tbody>
        <tr><th data-stat="team"><a>Arsenal</a></th><td data-stat="games">10</td><td data-stat="ck">50</td><td data-stat="cards_yellow">20</td><td data-stat="cards_red">0</td></tr>
        <tr><th data-stat="team"><a>Chelsea</a></th><td data-stat="games">10</td><td data-stat="ck">40</td><td data-stat="cards_yellow">10</td><td data-stat="cards_red">2</td></tr>
      </tbody></table>`;
    const { calls } = stubFetch([
      { match: /\/en\/comps\/9\/$/, body: leagueHtml },
    ]);
    const payload = await fbrefSource.fetch({ ...MATCH, state: "pre" }, makeCtx({}));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/\/en\/comps\/9\/$/);
    expect(payload?.home.avgCornersPerGame).toBe(5);
    expect(payload?.home.avgCardsPerGame).toBe(2);
    expect(payload?.away.avgCornersPerGame).toBe(4);
    expect(payload?.away.avgCardsPerGame).toBe(1.2);
    expect(payload?.home.xg).toBeUndefined();
  });
});

// ─── Understat: schedule-based id resolution (Problem 9) ─────────────────────

describe("Understat", () => {
  const scheduleHtml = `
    <table>
      <tr><td>21.08.26</td><td><a href="/match/1234567">Arsenal</a> - <a href="/match/1234567">Chelsea</a></td><td>1 - 2</td></tr>
      <tr><td>22.08.26</td><td><a href="/match/7654321">Man City</a> - <a href="/match/7654321">Wolves</a></td><td>3 - 0</td></tr>
    </table>`;
  const matchHtml = `
    <script>
    var teamsData = JSON.parse('{"h":{"title":"Arsenal"},"a":{"title":"Chelsea"}}');
    var shotsData = JSON.parse('[{"xG":0.4,"h_a":"h","result":"Goal"},{"xG":0.1,"h_a":"a","result":"No result"},{"xG":0.2,"h_a":"a","result":"No result"}]');
    </script>`;
  const germanPreMatch: MatchStatsQuery = {
    leagueSlug: "ger.1",
    eventId: "401884711",
    homeTeam: "Borussia Dortmund",
    awayTeam: "Schalke 04",
    date: "2026-12-12T14:30:00Z",
    state: "pre",
  };
  // Deterministic provider-shaped fixture for point-in-time behavior; it is not live-provider proof.
  const germanLeagueHtml = () => {
    const datesData = [
      { id: "1", isResult: true, datetime: "2026-08-15T17:30:00+02:00", h: { title: "Borussia Dortmund" }, a: { title: "Mainz 05" }, goals: { h: "2", a: "1" }, xG: { h: "1.6", a: "0.8" } },
      { id: "2", isResult: true, datetime: "2026-09-20 17:30:00", h: { title: "Bayern Munich" }, a: { title: "Borussia Dortmund" }, goals: { h: "2", a: "1" }, xG: { h: "2.0", a: "1.2" } },
      { id: "3", isResult: true, datetime: "2026-08-22 15:30:00", h: { title: "Eintracht Frankfurt" }, a: { title: "FC Schalke 04" }, goals: { h: "0", a: "1" }, xG: { h: "0.7", a: "1.1" } },
      { id: "4", isResult: true, datetime: "2026-10-02 19:30:00", h: { title: "Schalke 04" }, a: { title: "Hamburg" }, goals: { h: "2", a: "0" }, xG: { h: "1.4", a: "0.5" } },
      // Unplayed same-day, exact-kickoff, and future rows must not leak into a pre-match rate.
      { id: "5", isResult: false, datetime: "2026-12-12 13:00:00", h: { title: "Borussia Dortmund" }, a: { title: "Schalke 04" }, goals: { h: null, a: null }, xG: { h: "8.0", a: "8.0" } },
      { id: "6", isResult: true, datetime: "2026-12-12 14:30:00", h: { title: "Borussia Dortmund" }, a: { title: "Schalke 04" }, goals: { h: "8", a: "8" }, xG: { h: "99.0", a: "99.0" } },
      { id: "7", isResult: true, datetime: "2026-12-13 15:30:00", h: { title: "Borussia Dortmund" }, a: { title: "Schalke 04" }, goals: { h: "8", a: "8" }, xG: { h: "9.0", a: "9.0" } },
    ];
    return `<script>var datesData = JSON.parse('${JSON.stringify(datesData)}');</script>`;
  };

  it("resolves the match id from the season schedule by date + teams", () => {
    expect(findUnderstatMatchId(scheduleHtml, MATCH)).toBe("1234567");
    // Different date → no row matches.
    expect(findUnderstatMatchId(scheduleHtml, { ...MATCH, date: "2026-08-22T15:00:00Z" })).toBeNull();
  });

  it("bridges Understat short names (Man City → Manchester City)", () => {
    expect(
      findUnderstatMatchId(scheduleHtml, {
        ...MATCH,
        date: "2026-08-22T15:00:00Z",
        homeTeam: "Manchester City",
        awayTeam: "Wolverhampton",
      }),
    ).toBe("7654321");
  });

  it("matches Understat's league-local fixture day across a UTC date boundary", () => {
    const localDaySchedule = `<table><tr><td>22.08.26</td><td><a href="/match/2233445">Arsenal</a> - <a href="/match/2233445">Chelsea</a></td><td>0 - 0</td></tr></table>`;
    expect(findUnderstatMatchId(localDaySchedule, {
      ...MATCH,
      date: "2026-08-21T23:30:00-03:00",
    })).toBe("2233445");
  });

  it("fetches xG for the resolved match", async () => {
    const { calls } = stubFetch([
      { match: /\/league\/EPL\/2026/, body: scheduleHtml },
      { match: /\/match\/1234567/, body: matchHtml },
    ]);
    const lines: string[] = [];
    const payload = await understatSource.fetch(MATCH, makeCtx({}, lines));
    expect(payload).not.toBeNull();
    expect(payload!.home.goals).toBe(1);
    expect(payload!.home.xg).toBeCloseTo(0.4, 2);
    expect(payload!.away.shots).toBe(2);
    expect(calls[0]).toContain("/league/EPL/2026");
    expect(calls[1]).toContain("/match/1234567");
    expect(lines.some((l) => l.includes("[Understat] Resolved match id 1234567"))).toBe(true);
  });

  it("logs clearly when the match is not on the schedule", async () => {
    stubFetch([
      { match: /\/league\/EPL\/2026/, body: "<table><tr><td>1.1.26</td><td><a href=\"/match/1\">A</a> - <a href=\"/match/1\">B</a></td></tr></table>" },
    ]);
    const lines: string[] = [];
    const payload = await understatSource.fetch(MATCH, makeCtx({}, lines));
    expect(payload).toBeNull();
    expect(lines.some((l) => l.includes("[Understat] Match not found on schedule for 2026-08-21 Arsenal vs Chelsea"))).toBe(true);
  });

  it("uses completed season-to-date Bundesliga xG/goals for upcoming fixtures only", () => {
    expect(understatSource.available(germanPreMatch, makeCtx())).toBe(true);
    const html = germanLeagueHtml();
    const payload = normaliseUnderstatPreMatchHistory(html, germanPreMatch);
    const offsetPayload = normaliseUnderstatPreMatchHistory(html, {
      ...germanPreMatch,
      date: "2026-12-12T16:30:00+02:00",
    });

    expect(payload).toEqual({
      home: { goals: 1.5, xg: 1.4, xga: 1.4 },
      away: { goals: 1.5, xg: 1.25, xga: 0.6 },
    });
    expect(offsetPayload).toEqual(payload);
    expect(payload?.home.shots).toBeUndefined();
    expect(payload?.away.xgPerShot).toBeUndefined();
  });

  it("uses the official top-five league slugs and loads xG/xGA from the upcoming fixture's season history", async () => {
    const history = [
      { isResult: true, datetime: "2026-08-01 15:00:00", h: { title: "Arsenal" }, a: { title: "Liverpool" }, goals: { h: "2", a: "1" }, xG: { h: "1.5", a: "0.7" } },
      { isResult: true, datetime: "2026-08-10 15:00:00", h: { title: "Liverpool" }, a: { title: "Chelsea" }, goals: { h: "1", a: "3" }, xG: { h: "1.2", a: "1.8" } },
      { isResult: false, datetime: "2026-08-21 19:00:00", h: { title: "Arsenal" }, a: { title: "Chelsea" }, goals: { h: null, a: null }, xG: { h: "9.0", a: "9.0" } },
    ];
    const html = `<script>var datesData = JSON.parse('${JSON.stringify(history)}');</script>`;

    expect(UNDERSTAT_LEAGUE_SLUGS).toEqual({
      "eng.1": "EPL",
      "esp.1": "La_liga",
      "ger.1": "Bundesliga",
      "ita.1": "Serie_A",
      "fra.1": "Ligue_1",
    });
    expect(understatSeasonFor("2026-07-31T23:00:00Z")).toBe(2025);
    expect(understatSeasonFor("2026-08-01T00:00:00Z")).toBe(2026);

    for (const [leagueSlug, providerSlug] of Object.entries(UNDERSTAT_LEAGUE_SLUGS)) {
      const { calls } = stubFetch([
        { match: new RegExp(`/league/${providerSlug}/2026$`), body: html },
      ]);
      const payload = await understatSource.fetch({ ...MATCH, leagueSlug, state: "pre" }, makeCtx());

      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(`/league/${providerSlug}/2026`);
      expect(payload).toEqual({
        home: { goals: 2, xg: 1.5, xga: 0.7 },
        away: { goals: 3, xg: 1.8, xga: 1.2 },
      });
    }
  });

  it("uses the previous Understat season page for July fixtures", async () => {
    const history = [
      { isResult: true, datetime: "2026-05-15 15:00:00", h: { title: "Arsenal" }, a: { title: "Chelsea" }, goals: { h: "1", a: "0" }, xG: { h: "1.1", a: "0.5" } },
    ];
    const html = `<script>var datesData = JSON.parse('${JSON.stringify(history)}');</script>`;
    const { calls } = stubFetch([
      { match: /\/league\/EPL\/2025$/, body: html },
    ]);

    const payload = await understatSource.fetch({
      ...MATCH,
      date: "2026-07-31T19:00:00Z",
      state: "pre",
    }, makeCtx());

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/league/EPL/2025");
    expect(payload).toEqual({
      home: { goals: 1, xg: 1.1, xga: 0.5 },
      away: { goals: 0, xg: 0.5, xga: 1.1 },
    });
  });

  it("continues from an FBref WAF 403 to Understat and attributes pre-match xG", async () => {
    const html = germanLeagueHtml();
    const { calls } = stubFetch([
      { match: /fbref\.com\/en\/comps\/20\//, status: 403, body: "Forbidden by WAF" },
      { match: /understat\.com\/league\/Bundesliga\/2026/, body: html },
    ]);
    const lines: string[] = [];
    const aggregator = new StatsAggregator({
      handlers: { FBref: fbrefSource, Understat: understatSource },
      sourceTimeoutMs: 4_000,
      log: (line) => lines.push(line),
    });

    const trace = await aggregator.fetchWithTrace(germanPreMatch, {
      priority: ["FBref", "Understat"],
      force: true,
    });

    expect(calls.some((url) => url.includes("/comps/20/"))).toBe(true);
    expect(calls.some((url) => url.includes("/league/Bundesliga/2026"))).toBe(true);
    expect(calls.some((url) => url.includes("/match/"))).toBe(false);
    expect(trace.cacheKey).toBe("stats:ger.1:401884711:pre");
    expect(trace.stats?.home.goals).toBe(1.5);
    expect(trace.stats?.home.xg).toBe(1.4);
    expect(trace.stats?.away.xg).toBe(1.25);
    expect(trace.stats?.home.xga).toBe(1.4);
    expect(trace.stats?.away.xga).toBe(0.6);
    expect(trace.stats?.home.shots).toBeNull();
    expect(trace.stats?.home.xgPerShot).toBeNull();
    expect(trace.stats?.metadata.source).toBe("Understat");
    expect(trace.fieldSources).toMatchObject({
      home: { xg: "Understat", xga: "Understat" },
      away: { xg: "Understat", xga: "Understat" },
    });
    expect(trace.attempts.find((attempt) => attempt.source === "FBref")?.reason).toBe("http-error");
    expect(trace.attempts.find((attempt) => attempt.source === "Understat")?.reason).toBe("merged");
    expect(lines.some((line) => line.includes("FBref WAF blocked"))).toBe(true);
    expect(lines.some((line) => line.includes("Used only completed Bundesliga matches before kickoff"))).toBe(true);
    expect(lines.some((line) => line.includes("NO DATA (null)"))).toBe(false);
  });

  it("still rejects non-Big-5 leagues at the gate", () => {
    const lines: string[] = [];
    expect(understatSource.available({ ...MATCH, leagueSlug: "ned.1" }, makeCtx({}, lines))).toBe(false);
  });
});

// ─── Highlightly: native match lookup, RapidAPI key header and stat rows ────
describe("Highlightly", () => {
  it("logs the correct allowlist hint and skips when the documented host is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const lines: string[] = [];
    const payload = await highlightlySource.fetch(
      { ...MATCH, eventId: "401879288", state: "post" },
      makeCtx({ HIGHLIGHTLY_KEY: "k" }, lines),
    );
    expect(payload).toBeNull();
    expect(lines.some((l) => l.includes("[Highlightly] Host unreachable — check network allowlist for soccer.highlightly.net."))).toBe(true);
  });

  it("resolves a native match ID and maps the documented team/statistics response", async () => {
    const { calls, headers } = stubFetch([
      {
        match: /soccer\.highlightly\.net\/matches\?/,
        body: { data: [{
          id: 28473,
          date: "2026-08-21T19:00:00.000Z",
          homeTeam: { id: 35, name: "Arsenal" },
          awayTeam: { id: 49, name: "Chelsea" },
        }] },
      },
      {
        match: /soccer\.highlightly\.net\/statistics\/28473$/,
        body: [
          { team: { id: 35, name: "Arsenal" }, statistics: [
            { value: 1.5, displayName: "Expected Goals" },
            { value: 10, displayName: "Total Shots" },
            { value: 4, displayName: "Shots on target" },
            { value: "55%", displayName: "Ball possession" },
          ] },
          { team: { id: 49, name: "Chelsea" }, statistics: [
            { value: 0.8, displayName: "Expected Goals" },
            { value: 5, displayName: "Total Shots" },
            { value: 2, displayName: "Shots on target" },
            { value: "45%", displayName: "Ball possession" },
          ] },
        ],
      },
    ]);

    const payload = await highlightlySource.fetch(
      { ...MATCH, eventId: "401879288", state: "post" },
      makeCtx({ HIGHLIGHTLY_KEY: "k" }),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("https://soccer.highlightly.net/matches?");
    expect(calls[0]).toContain("homeTeamName=Arsenal");
    expect(calls[0]).toContain("awayTeamName=Chelsea");
    expect(calls[1]).toBe("https://soccer.highlightly.net/statistics/28473");
    expect(calls.join(" ")).not.toContain("statistics/401879288");
    expect(headers[calls[0]]).toMatchObject({ "x-rapidapi-key": "k" });
    expect(headers[calls[1]]).toMatchObject({ "x-rapidapi-key": "k" });
    expect(payload?.home.xgPerShot).toBe(0.15);
    expect(payload?.away.xgPerShot).toBe(0.16);
    expect(payload?.home).toMatchObject({ shots: 10, shotsOnTarget: 4, possession: 55 });
    expect(payload?.away).toMatchObject({ shots: 5, shotsOnTarget: 2, possession: 45 });
    expect(HIGHLIGHTLY_CAPABILITIES).toContain("shots");
    expect(HIGHLIGHTLY_CAPABILITIES).toContain("xgPerShot");
  });

  it("skips statistics requests for pre-match fixtures", async () => {
    const { calls } = stubFetch([]);
    const ctx = makeCtx({ HIGHLIGHTLY_KEY: "k" });
    const query = { ...MATCH, state: "pre" as const };

    expect(highlightlySource.available(query, ctx)).toBe(false);
    await expect(highlightlySource.fetch(query, ctx)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });
});

// ─── GitHubDatasets: not-found log (Problem 8) ───────────────────────────────

describe("GitHubDatasets", () => {
  it("fetches the verified season-specific Contents API file for a supported historical match", async () => {
    const body = JSON.stringify([{
      league: "england_premier-league-2024-2025",
      home: "manchester-united",
      away: "fulham",
      GH: 1,
      GA: 0,
      date: "2024-08-16",
      incident: { incidents: [] },
    }]);
    const { calls, headers } = stubFetch([
      { match: /api\.github\.com\/repos\/schochastics\/football-data\/contents\/data\/goals_time2\/england_premier-league-2024-2025\.json/, body },
    ]);
    const payload = await githubDatasetsSource.fetch({
      ...MATCH,
      homeTeam: "Manchester United",
      awayTeam: "Fulham",
      date: "2024-08-16T15:00:00Z",
      state: "post",
    }, makeCtx());

    expect(payload?.home.goals).toBe(1);
    expect(payload?.away.goals).toBe(0);
    expect(payload?.home.cleanSheet).toBe(true);
    expect(calls).toHaveLength(1);
    expect(headers[calls[0]!].Accept).toBe("application/vnd.github.raw");
  });

  it("searches by date + teams and logs clearly when the match is absent", async () => {
    const csv = "league,season,date,home,away,HG,AG\nPremier League,2024/2025,2025-08-16,Arsenal,Chelsea,1,0\n";
    stubFetch([
      { match: /matches\.csv$/, body: csv },
    ]);
    const lines: string[] = [];
    const payload = await githubDatasetsSource.fetch(
      MATCH,
      makeCtx({ GITHUB_DATASET_URLS: "https://example.test/matches.csv" }, lines),
    );
    expect(payload).toBeNull();
    expect(lines.some((l) => l.includes("[GitHubDatasets] Match not found for 2026-08-21 Arsenal vs Chelsea."))).toBe(true);
  });
});

// ─── Aggregator: end-of-walk summary + diagnostics (Problem 10) ──────────────

describe("aggregator summary + diagnostics", () => {
  it("logs a per-source failure summary and exposes diagnostics.perSourceFailures", async () => {
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;

    const emptySource: SourceHandler = {
      name: "SportScore",
      capabilities: ["goals"],
      available: () => true,
      fetch: async () => null,
    };
    const keyedSource: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals"],
      available: (_m, ctx) => ctx.env("API_FOOTBALL_KEY").length > 0,
      fetch: async () => ({ home: { goals: 1 }, away: { goals: 1 } }),
    };
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: { SportScore: emptySource, "API-Football": keyedSource },
      log: (m) => lines.push(m),
    });

    const result = await agg.fetchWithTrace(MATCH);
    expect(result.stats).toBeNull();

    // The walk covers the full 34-slot priority list; unregistered slots are
    // named as failures too (here "no handler"), so every source is accounted
    // for in the final summary line.
    const summary = lines.find((l) => l.startsWith("[aggregator]") && l.includes("sources tried"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("eng.1:401879288");
    expect(summary).toContain("34 sources tried");
    expect(summary).toContain("SportScore (id unresolved)");
    expect(summary).toContain("API-Football (no key)");
    // No baseline is synthesised any more: the summary names the null result.
    expect(summary).toContain("→ NO DATA (null)");

    const diag = agg.diagnostics();
    expect(diag.lastOutcome).toBe("synthetic");
    const bySource = Object.fromEntries(diag.perSourceFailures.map((f) => [f.source, f]));
    expect(bySource["SportScore"].reason).toBe("no-requests");
    expect(bySource["SportScore"].short).toBe("id unresolved");
    expect(bySource["API-Football"].reason).toBe("key-missing");
    expect(bySource["API-Football"].short).toBe("no key");
    // Every priority slot appears exactly once.
    expect(diag.perSourceFailures).toHaveLength(34);
  });

  it("names HTTP 403 failures with their status code in the summary + trace", async () => {
    stubFetch([
      { match: /example\.invalid/, status: 403, body: { error: "denied" } },
    ]);
    const fetching: SourceHandler = {
      name: "FBref",
      capabilities: ["xg"],
      available: () => true,
      fetch: async (_m, ctx) => {
        await ctx.http("https://example.invalid/match");
        return null;
      },
    };
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: { FBref: fetching },
      log: (m) => lines.push(m),
    });
    await agg.fetchWithTrace(MATCH);

    const summary = lines.find((l) => l.startsWith("[aggregator]") && l.includes("sources tried"))!;
    expect(summary).toContain("FBref (403)");

    const diag = agg.diagnostics();
    const fbrefFailure = diag.perSourceFailures.find((f) => f.source === "FBref")!;
    expect(fbrefFailure.httpStatus).toBe(403);
    expect(fbrefFailure.reason).toBe("http-error");
    // A 403 response proves the host answered — reachability is recorded.
    expect(diag.sources.find((s) => s.source === "FBref")?.lastReachableAt).toBeTruthy();
  });

  it("arms a cooldown when a source reports a rate limit (403-style quota)", async () => {
    const rateLimitedSource: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals"],
      available: () => true,
      fetch: async (_m, ctx) => {
        ctx.reportRateLimit?.("API-Football 403 quota");
        return { home: { goals: 2 }, away: { goals: 0 } };
      },
    };
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: { "API-Football": rateLimitedSource },
      rateLimitCooldownMs: 60_000,
      log: (m) => lines.push(m),
    });

    const first = await agg.fetch(MATCH);
    expect(first).not.toBeNull();
    expect(lines.some((l) => l.includes("rate limit detected") && l.includes("cooldown armed"))).toBe(true);

    // Next match: the source is in cooldown, not refetched.
    const second = await agg.fetchWithTrace({ ...MATCH, eventId: "other-1" });
    const afAttempt = second.attempts.find((a) => a.source === "API-Football")!;
    expect(afAttempt.reason).toBe("cooldown");
    expect(afAttempt.http).toEqual([]);
  });

  it("logs a cache-hit summary without re-walking the sources", async () => {
    const counting: SourceHandler = {
      name: "SportScore",
      capabilities: ["goals"],
      available: () => true,
      fetch: async () => ({ home: { goals: 3 }, away: { goals: 1 } }),
    };
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: { SportScore: counting },
      log: (m) => lines.push(m),
    });
    await agg.fetch(MATCH);
    await agg.fetch(MATCH);

    const hitLines = lines.filter((l) => l.includes("cache hit"));
    expect(hitLines).toHaveLength(1);
    expect(hitLines[0]).toContain("no sources tried");
    expect(agg.diagnostics().lastOutcome).toBe("real-data");
    expect(agg.diagnostics().lastPrimarySource).toBe("SportScore");
  });
});
