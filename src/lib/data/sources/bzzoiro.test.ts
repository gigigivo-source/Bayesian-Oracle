import { describe, expect, it, vi } from "vitest";
import type { HttpResult } from "../http";
import type { SourceContext } from "./context";
import type { MatchStatsQuery } from "../types";
import { bzzoiroSource } from "./bzzoiro";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00Z",
  state: "post",
};

function contextFor(
  responseFor: (url: string) => HttpResult,
  options: { key?: string; logs?: string[] } = {},
) {
  const calls: Array<{ url: string; options?: Parameters<SourceContext["http"]>[1] }> = [];
  const context: SourceContext = {
    http: async (url, requestOptions) => {
      calls.push({ url, options: requestOptions });
      return responseFor(url);
    },
    env: (name) => {
      if (name === "BZOOIRO_KEY") return options.key ?? "";
      if (name === "BZOOIRO_BASE") return "https://bzzoiro.test/api/v2";
      return "";
    },
    timeoutMs: 3_000,
    now: () => Date.parse("2026-08-21T20:15:00Z"),
    log: (message) => options.logs?.push(message),
  };
  return { context, calls };
}

const ok = (data: unknown): HttpResult => ({ status: "ok", httpStatus: 200, data });

describe("Bzzoiro canonical xG adapter", () => {
  it("fails closed without a key or for a pre-match fixture", async () => {
    const { context, calls } = contextFor(() => ok({}), { key: "" });
    expect(bzzoiroSource.available(MATCH, context)).toBe(false);
    await expect(bzzoiroSource.fetch(MATCH, context)).resolves.toBeNull();
    expect(bzzoiroSource.available({ ...MATCH, state: "pre" }, context)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("resolves a completed event by date and ordered team identity, then returns provider-reported xG only", async () => {
    const { context, calls } = contextFor((url) => {
      if (url.includes("/events/?")) {
        return ok({
          count: 1,
          next: null,
          results: [{
            id: 223510,
            home_team: { name: "Arsenal" },
            away_team: { name: "Chelsea" },
            event_date: "2026-08-21T19:00:00Z",
          }],
        });
      }
      if (url.endsWith("/events/223510/stats/")) {
        return ok({
          stats: {
            home: { xg: { actual: "1.42", estimated: false } },
            away: { xg: { actual: null, estimated: "0.87" } },
          },
        });
      }
      return { status: "not-found", httpStatus: 404 };
    }, { key: "test-key" });

    expect(bzzoiroSource.available(MATCH, context)).toBe(true);
    const payload = await bzzoiroSource.fetch(MATCH, context);

    expect(payload).toEqual({ home: { xg: 1.42 }, away: { xg: 0.87 } });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("/events/?date_from=2026-08-19&date_to=2026-08-23");
    expect(calls[1].url).toContain("/events/223510/stats/");
    expect(calls.every(({ options: requestOptions }) =>
      requestOptions?.headers?.Authorization === "Token test-key",
    )).toBe(true);
    expect(payload).not.toHaveProperty("home.goals");
  });

  it("rejects equally-close duplicate event matches rather than choosing arbitrarily", async () => {
    const logs: string[] = [];
    const { context, calls } = contextFor((url) => url.includes("/events/?")
      ? ok({ results: [
          { id: 10, home_team: "Arsenal", away_team: "Chelsea", event_date: "2026-08-21T18:00:00Z" },
          { id: 11, home_team: "Arsenal", away_team: "Chelsea", event_date: "2026-08-21T20:00:00Z" },
        ] })
      : ok({ stats: { home: { xg: { actual: 1 } }, away: { xg: { actual: 1 } } } }),
    { key: "test-key", logs });

    await expect(bzzoiroSource.fetch(MATCH, context)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    expect(logs.some((line) => line.includes("ambiguous event resolution"))).toBe(true);
  });
});
