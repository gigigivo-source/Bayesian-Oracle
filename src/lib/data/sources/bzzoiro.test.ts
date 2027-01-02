import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions } from "../http";
import { bzzoiroSource, resetBzzoiroSourceStateForTests } from "./bzzoiro";
import type { MatchStatsQuery } from "../types";
import { diagnosticSuppressedWrites, runDiagnosticReadOnly } from "../../diagnosticReadOnly";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:match-42",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-12-10T17:30:00Z",
  state: "post",
};

afterEach(() => {
  resetBzzoiroSourceStateForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function context(options: { key?: string; eventNames?: [string, string]; stats?: unknown } = {}) {
  const [homeName, awayName] = options.eventNames ?? ["Arsenal FC", "Chelsea"];
  const stats = options.stats === undefined
    ? {
        home: { xg: { actual: 1.25, estimated: false } },
        away: { xg: { actual: 0.75, estimated: false } },
      }
    : options.stats;
  const http = vi.fn(async (url: string, init?: HttpRequestOptions) => {
    void init;
    if (url.includes("/events/?")) {
      return {
        status: "ok" as const,
        httpStatus: 200,
        data: {
          results: [{
            id: 77,
            event_date: "2026-12-10T17:30:00Z",
            home_team: { name: homeName },
            away_team: { name: awayName },
          }],
        },
      };
    }
    return {
      status: "ok" as const,
      httpStatus: 200,
      data: { stats },
    };
  });
  return {
    http,
    env: (name: string) => name === "BZOOIRO_KEY" ? options.key ?? "test-token" : "",
    timeoutMs: 30_000,
    now: () => Date.parse("2026-12-12T00:00:00Z"),
    log: vi.fn(),
    reportMeasurementBasis: vi.fn(),
  };
}

describe("Bzzoiro canonical xG handler", () => {
  it("is key-gated and separates completed and future pre-match fixtures", async () => {
    const noKey = context({ key: "" });
    expect(bzzoiroSource.available(MATCH, noKey)).toBe(false);
    await expect(bzzoiroSource.fetch(MATCH, noKey)).resolves.toBeNull();
    expect(noKey.http).not.toHaveBeenCalled();

    const preMatch = context();
    expect(bzzoiroSource.available({ ...MATCH, state: "pre" }, {
      ...preMatch,
      now: () => Date.parse("2026-12-09T00:00:00Z"),
    })).toBe(true);
    expect(bzzoiroSource.available({ ...MATCH, state: "pre" }, preMatch)).toBe(false);
  });

  it("resolves a source-native event, attributes match xG/xGA, and records the basis", async () => {
    const ctx = context();
    expect(bzzoiroSource.available(MATCH, ctx)).toBe(true);

    const payload = await bzzoiroSource.fetch(MATCH, ctx);

    expect(payload).toEqual({
      home: { xg: 1.25, xga: 0.75 },
      away: { xg: 0.75, xga: 1.25 },
    });
    expect(ctx.http).toHaveBeenCalledTimes(2);
    expect(ctx.http.mock.calls[0][0]).toContain("/events/?date_from=");
    expect(ctx.http.mock.calls[1][0]).toBe("https://sports.bzzoiro.com/api/v2/events/77/stats/");
    expect(ctx.http.mock.calls[0][1]?.headers).toEqual({ Authorization: "Token test-token" });
    expect(ctx.reportMeasurementBasis).toHaveBeenCalledWith("match_observation");
  });

  it("accepts numeric event-level estimated xG as a match observation when actual is absent", async () => {
    const ctx = context({
      stats: {
        home: { xg: { actual: null, estimated: 1.1 } },
        away: { xg: { actual: null, estimated: "0.8" } },
      },
    });

    await expect(bzzoiroSource.fetch(MATCH, ctx)).resolves.toEqual({
      home: { xg: 1.1, xga: 0.8 },
      away: { xg: 0.8, xga: 1.1 },
    });
    expect(ctx.reportMeasurementBasis).toHaveBeenCalledWith("match_observation");
  });

  it("does not treat boolean estimated markers as xG values", async () => {
    const ctx = context({
      stats: {
        home: { xg: { actual: null, estimated: true } },
        away: { xg: { actual: null, estimated: false } },
      },
    });

    await expect(bzzoiroSource.fetch(MATCH, ctx)).resolves.toBeNull();
    expect(ctx.reportMeasurementBasis).not.toHaveBeenCalled();
  });

  it("does not attach xG when the provider event does not match both teams", async () => {
    const ctx = context({ eventNames: ["Arsenal", "Brighton"] });

    await expect(bzzoiroSource.fetch(MATCH, ctx)).resolves.toBeNull();
    expect(ctx.http).toHaveBeenCalledTimes(2);
  });

  it("bypasses cached provider responses without changing the cache during diagnostics", async () => {
    const initial = context();
    await expect(bzzoiroSource.fetch(MATCH, initial)).resolves.toEqual({
      home: { xg: 1.25, xga: 0.75 },
      away: { xg: 0.75, xga: 1.25 },
    });

    const fresh = context({
      stats: {
        home: { xg: { actual: 2.5 } },
        away: { xg: { actual: 1.5 } },
      },
    });
    await runDiagnosticReadOnly("live", async () => {
      await expect(bzzoiroSource.fetch(MATCH, fresh)).resolves.toEqual({
        home: { xg: 2.5, xga: 1.5 },
        away: { xg: 1.5, xga: 2.5 },
      });
      expect(fresh.http).toHaveBeenCalledTimes(2);
      expect(diagnosticSuppressedWrites().map((write) => write.operation)).toEqual(
        expect.arrayContaining(["Bzzoiro.eventCache.set", "Bzzoiro.xgCache.set"]),
      );
    });

    const cached = context({
      stats: {
        home: { xg: { actual: 9 } },
        away: { xg: { actual: 9 } },
      },
    });
    await expect(bzzoiroSource.fetch(MATCH, cached)).resolves.toEqual({
      home: { xg: 1.25, xga: 0.75 },
      away: { xg: 0.75, xga: 1.25 },
    });
    expect(cached.http).not.toHaveBeenCalled();
  });

  it("builds pre-match rolling xG only from dated events before kickoff", async () => {
    const preMatch: MatchStatsQuery = {
      ...MATCH,
      date: "2026-12-20T17:30:00Z",
      state: "pre",
    };
    const statsById: Record<string, { home: number; away: number }> = {
      "101": { home: 1, away: 0.5 },
      "102": { home: 0.4, away: 0.8 },
      "201": { home: 0.6, away: 1.2 },
      "202": { home: 0.7, away: 0.3 },
      // These would change the averages if the causal date filter failed.
      "103": { home: 9, away: 9 },
      "203": { home: 9, away: 9 },
      "104": { home: 9, away: 9 },
      "204": { home: 9, away: 9 },
      "105": { home: 9, away: 9 },
      "106": { home: 9, away: 9 },
    };
    const targetEvent = {
      id: 77,
      event_date: preMatch.date.slice(0, 10),
      status: "scheduled",
      home_team: { name: "Arsenal FC" },
      away_team: { name: "Chelsea" },
    };
    const unlabelledTarget = {
      ...targetEvent,
      id: 78,
      status: undefined,
    };
    const http = vi.fn(async (url: string, init?: HttpRequestOptions) => {
      void init;
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2/events/" && parsed.searchParams.has("date_from")) {
        return { status: "ok" as const, httpStatus: 200, data: { results: [targetEvent, unlabelledTarget] } };
      }
      if (parsed.pathname === "/api/v2/events/77/") {
        return {
          status: "ok" as const,
          httpStatus: 200,
          data: {
            ...targetEvent,
            home_team_id: 1,
            away_team_id: 2,
          },
        };
      }
      if (parsed.pathname === "/api/v2/events/" && parsed.searchParams.has("team_id")) {
        const teamId = parsed.searchParams.get("team_id");
        const rows = teamId === "1" ? [
          { id: 101, event_date: "2026-12-01", status: "finished", home_team_id: 1, away_team_id: 9 },
          { id: 102, event_date: "2026-12-10T17:30:00Z", status: "finished", home_team_id: 9, away_team_id: 1 },
          { id: 104, event_date: "2026-12-15T17:30:00Z", status: "finished", home_team_id: 1, away_team_id: 9 },
          { id: 105, event_date: "2026-12-11T17:30:00Z", home_team_id: 1, away_team_id: 9 },
          { id: 106, event_date: "2026-12-12", status: "finished", home_team_id: 1, away_team_id: 9 },
          { id: 103, event_date: preMatch.date, status: "finished", home_team_id: 1, away_team_id: 9 },
        ] : [
          { id: 201, event_date: "2026-12-02T17:30:00Z", status: "finished", home_team_id: 9, away_team_id: 2 },
          { id: 202, event_date: "2026-12-11T17:30:00Z", status: "finished", home_team_id: 2, away_team_id: 9 },
          { id: 204, event_date: "2026-12-15T17:30:00Z", status: "finished", home_team_id: 9, away_team_id: 2 },
          { id: 203, event_date: preMatch.date, status: "finished", home_team_id: 9, away_team_id: 2 },
        ];
        return { status: "ok" as const, httpStatus: 200, data: { results: rows } };
      }
      const match = parsed.pathname.match(/\/events\/(\d+)\/stats\/$/);
      const values = match ? statsById[match[1]!] : undefined;
      if (!values) return { status: "not-found" as const, httpStatus: 404, data: null };
      return {
        status: "ok" as const,
        httpStatus: 200,
        data: { stats: { home: { xg: { actual: values.home } }, away: { xg: { actual: values.away } } } },
      };
    });
    const samples = vi.fn();
    const ctx = {
      ...context(),
      http,
      timeoutMs: 30_000,
      now: () => Date.parse("2026-12-12T00:00:00Z"),
      reportFieldSampleSizes: samples,
    };

    expect(bzzoiroSource.available(preMatch, ctx)).toBe(true);
    await expect(bzzoiroSource.fetch(preMatch, ctx)).resolves.toEqual({
      home: { xg: 0.9, xga: 0.45 },
      away: { xg: 0.95, xga: 0.45 },
    });
    expect(ctx.reportMeasurementBasis).toHaveBeenCalledWith("rolling_average");
    expect(samples).toHaveBeenCalledWith({
      home: { xg: 2, xga: 2 },
      away: { xg: 2, xga: 2 },
    });
    expect(http.mock.calls.some(([url]) => String(url).includes("/events/77/stats/"))).toBe(false);
    expect(http.mock.calls.every(([, init]) => (init?.timeoutMs ?? 0) <= 30_000)).toBe(true);
    expect(http.mock.calls.some(([url]) =>
      ["/events/103/stats/", "/events/203/stats/", "/events/104/stats/", "/events/204/stats/", "/events/105/stats/", "/events/106/stats/"]
        .some((path) => String(url).includes(path)),
    )).toBe(false);
  });
});
