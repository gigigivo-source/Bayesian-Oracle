import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions } from "../http";
import { bzzoiroSource, resetBzzoiroSourceStateForTests } from "./bzzoiro";
import type { MatchStatsQuery } from "../types";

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
    timeoutMs: 3_000,
    now: () => Date.parse("2026-12-12T00:00:00Z"),
    log: vi.fn(),
    reportMeasurementBasis: vi.fn(),
  };
}

describe("Bzzoiro canonical xG handler", () => {
  it("is key-gated and only applies to completed fixtures", async () => {
    const noKey = context({ key: "" });
    expect(bzzoiroSource.available(MATCH, noKey)).toBe(false);
    await expect(bzzoiroSource.fetch(MATCH, noKey)).resolves.toBeNull();
    expect(noKey.http).not.toHaveBeenCalled();

    const preMatch = context();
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
});
