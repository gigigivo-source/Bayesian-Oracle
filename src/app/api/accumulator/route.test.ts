import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression guard for the accumulator's fixture source.
 *
 * The bug this pins: /api/accumulator fanned out to ESPN itself, got nothing
 * when ESPN was unreachable, and answered "Not enough upcoming matches" while
 * /api/fixtures served 84 upcoming fixtures from openfootball at the same
 * moment. Two screens, two answers, same question.
 *
 * The route now asks the shared feed first and only falls back to its own ESPN
 * sweep if the feed cannot help. These tests lock that order in.
 */

const realFetch = globalThis.fetch;

function fixture(id: string, state: "pre" | "in" | "post" = "pre") {
  return {
    id,
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: new Date(Date.now() + 86_400_000).toISOString(),
    state,
    statusDetail: "Scheduled",
    venue: null,
    neutralSite: false,
    home: { id: "h", name: "Arsenal FC", shortName: "Arsenal", abbrev: "ARS", logo: null, color: null, score: null, homeAway: "home" },
    away: { id: "a", name: "Chelsea FC", shortName: "Chelsea", abbrev: "CHE", logo: null, color: null, score: null, homeAway: "away" },
    odds: null,
  };
}

describe("accumulator fixture sourcing", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("asks /api/fixtures before doing its own ESPN sweep", async () => {
    const seen: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);

      if (url.includes("/api/fixtures")) {
        return new Response(JSON.stringify({ upcoming: [fixture("1"), fixture("2")] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // Any direct ESPN call would be the old behaviour — fail it.
      throw new Error(`unexpected direct call: ${url}`);
    }) as unknown as typeof fetch;

    const { GET } = await import("@/app/api/accumulator/route");
    const res = await GET(new Request("http://localhost:3000/api/accumulator"));
    const body = (await res.json()) as { message?: string };

    const feedCall = seen.find((u) => u.includes("/api/fixtures"));
    expect(feedCall).toBeDefined();
    expect(feedCall).toContain("days=14");
    expect(feedCall).toContain("stats=0");
    // With the feed answering, it must not run its own SCOREBOARD sweep.
    // (A per-match summary lookup is expected and fails soft on its own.)
    expect(seen.some((u) => u.includes("/scoreboard"))).toBe(false);
    expect(body.message).not.toBe("Not enough upcoming matches");
  }, 15_000);

  it("falls back to its own sweep when the feed is unavailable", async () => {
    let reachedEspnScoreboard = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/fixtures")) throw new Error("feed down");
      if (url.includes("/scoreboard")) {
        reachedEspnScoreboard = true;
        throw new Error("espn down too");
      }
      throw new Error(`unexpected: ${url}`);
    }) as unknown as typeof fetch;

    const { GET } = await import("@/app/api/accumulator/route");
    const res = await GET(new Request("http://localhost:3000/api/accumulator"));
    const body = (await res.json()) as { accumulators: unknown[] };

    expect(reachedEspnScoreboard).toBe(true);
    // Both sources dead → an honest empty slate, not a crash.
    expect(body.accumulators).toEqual([]);
  });

  it("ignores fixtures that are not pre-match", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/fixtures")) {
        return new Response(
          JSON.stringify({ upcoming: [fixture("1", "in"), fixture("2", "post")] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("should not reach ESPN");
    }) as unknown as typeof fetch;

    const { GET } = await import("@/app/api/accumulator/route");
    const res = await GET(new Request("http://localhost:3000/api/accumulator"));
    const body = (await res.json()) as { accumulators: unknown[]; message?: string };

    expect(body.accumulators).toEqual([]);
    expect(body.message).toBe("Not enough upcoming matches");
  });

  it("does not cache an empty slate", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/fixtures")) {
        calls++;
        return new Response(JSON.stringify({ upcoming: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("no espn");
    }) as unknown as typeof fetch;

    const { GET } = await import("@/app/api/accumulator/route");
    await GET(new Request("http://localhost:3000/api/accumulator"));
    await GET(new Request("http://localhost:3000/api/accumulator"));

    // A cached empty slate would freeze a transient feed hiccup for 15 minutes.
    expect(calls).toBe(2);
  });
});
