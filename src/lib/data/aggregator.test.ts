// Integration tests for the StatsAggregator (Part 7.2).
//
// 1. Fallback chain: a SportScore source that times out must not crash the
//    walk — the aggregator falls through to API-Football.
// 2. Merge semantics: higher-priority sources win per field; a complete
//    API-Football payload breaks early.
// 3. Fail-soft: when every source returns nothing, fetch() returns null.

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StatsAggregator } from "./aggregator";
import { REGISTERED_SOURCES, SOURCE_CAPABILITIES } from "./sources";
import { STRIKER_API_KEY_ENV_ALIASES } from "./sources/strikerApi";
import type { SourceHandler } from "./sources/context";
import type { MatchStatsQuery } from "./types";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:12345",
  homeTeam: "Manchester United",
  awayTeam: "Arsenal",
  date: "2026-08-21",
};

/** A SportScore handler that simulates a network timeout (throws). */
const timeoutSportScore: SourceHandler = {
  name: "SportScore",
  capabilities: ["goals", "shots", "corners"],
  available: () => true,
  fetch: async () => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError"; // what fetch throws on AbortController timeout
    throw err;
  },
};

const healthyApiFootball: SourceHandler = {
  name: "API-Football",
  capabilities: ["goals", "xg", "shots", "shotsOnTarget", "corners", "fouls", "possession", "saves"],
  available: () => true,
  fetch: async () => ({
    home: { goals: 2, xg: 1.8, shots: 14, shotsOnTarget: 6, corners: 7, fouls: 10, possession: 55, saves: 3 },
    away: { goals: 1, xg: 0.9, shots: 9, shotsOnTarget: 3, corners: 4, fouls: 12, possession: 45, saves: 5 },
  }),
};

const neverReturns: SourceHandler = {
  name: "StatsBomb",
  capabilities: [],
  available: () => true,
  fetch: async () => null,
};

describe("StatsAggregator fallback chain", () => {
  it("falls back to API-Football when SportScore times out", async () => {
    const agg = new StatsAggregator({
      handlers: {
        "SportScore": timeoutSportScore,
        "API-Football": healthyApiFootball,
        "StatsBomb": neverReturns,
      },
    });

    const stats = await agg.fetch(MATCH);
    expect(stats).not.toBeNull();
    expect(stats!.home.goals).toBe(2);
    expect(stats!.away.corners).toBe(4);
    expect(stats!.home.xg).toBe(1.8);
    // API-Football contributed the only fields → it is the primary source.
    expect(stats!.metadata.source).toBe("API-Football");
    expect(stats!.metadata.leagueSlug).toBe("eng.1");
    expect(stats!.metadata.matchDate).toBe("2026-08-21");
  });

  it("continues through more than five applicable sources to fill a still-null xG field", async () => {
    const sourceNames: SourceHandler["name"][] = [
      "SportScore", "API-Football", "StatsBomb",
      "datafc", "worldcup2026", "Understat", "Highlightly",
    ];
    const calls: string[] = [];
    const handlers = Object.fromEntries(sourceNames.map((name) => [name, {
      name,
      capabilities: ["xg"],
      available: () => true,
      fetch: async () => {
        calls.push(name);
        return name === "Highlightly" ? { home: { xg: 1.6 }, away: { xg: 0.9 } } : null;
      },
    }])) as Partial<Record<SourceHandler["name"], SourceHandler>>;
    const agg = new StatsAggregator({ handlers, log: () => {} });

    const trace = await agg.fetchWithTrace(MATCH, { priority: sourceNames, force: true });

    expect(calls).toEqual(sourceNames);
    expect(trace.attempts.map((attempt) => attempt.source)).toEqual(sourceNames);
    expect(trace.stats?.home.xg).toBe(1.6);
    expect(trace.stats?.away.xg).toBe(0.9);
    expect(trace.fieldSources.home.xg).toBe("Highlightly");
    expect(trace.fieldSources.away.xg).toBe("Highlightly");
  });

  it("walks registered StatsBomb, Understat, and PitchAPI when xG/shots remain unresolved", async () => {
    const strongSources: SourceHandler["name"][] = ["StatsBomb", "Understat", "PitchAPI"];
    const calls: string[] = [];
    const log: string[] = [];
    const handlers = Object.fromEntries(strongSources.map((name) => [name, {
      name,
      capabilities: SOURCE_CAPABILITIES[name] ?? [],
      available: (match: MatchStatsQuery) => match.state === "post",
      fetch: async (_match: MatchStatsQuery, ctx: Parameters<SourceHandler["fetch"]>[1]) => {
        calls.push(name);
        if (name === "StatsBomb") {
          ctx.log("StatsBomb left xG/shots null");
          return { home: { goals: 1 }, away: { goals: 0 } };
        }
        if (name === "Understat") {
          ctx.log("Understat xG fallback queried while xG was unresolved");
          return { home: { xg: 1.6 }, away: { xg: 0.9 } };
        }
        ctx.log("PitchAPI shots fallback queried while shots were unresolved");
        return { home: { shots: 14 }, away: { shots: 9 } };
      },
    }])) as Partial<Record<SourceHandler["name"], SourceHandler>>;
    const agg = new StatsAggregator({ handlers, log: (message) => log.push(message) });
    const priority = agg.prioritySnapshot();

    expect(REGISTERED_SOURCES).toEqual(expect.arrayContaining(strongSources));
    expect(priority.indexOf("StatsBomb")).toBeLessThan(priority.indexOf("Understat"));
    expect(priority.indexOf("Understat")).toBeLessThan(priority.indexOf("PitchAPI"));
    for (const source of strongSources) {
      expect(SOURCE_CAPABILITIES[source]).toContain("xg");
      expect(SOURCE_CAPABILITIES[source]).toContain("shots");
    }

    const trace = await agg.fetchWithTrace({ ...MATCH, state: "post" }, { force: true });
    const sourceAttempts = trace.attempts
      .filter((attempt) => strongSources.includes(attempt.source as SourceHandler["name"]))
      .map((attempt) => attempt.source);

    expect(calls).toEqual(strongSources);
    expect(sourceAttempts).toEqual(strongSources);
    expect(trace.stats?.home.xg).toBe(1.6);
    expect(trace.stats?.away.xg).toBe(0.9);
    expect(trace.stats?.home.shots).toBe(14);
    expect(trace.stats?.away.shots).toBe(9);
    expect(trace.fieldSources.home.xg).toBe("Understat");
    expect(trace.fieldSources.home.shots).toBe("PitchAPI");
    expect(log).toContain("[stats:Understat] Understat xG fallback queried while xG was unresolved");
    expect(log).toContain("[stats:PitchAPI] PitchAPI shots fallback queried while shots were unresolved");
  });

  it("returns null when no source contributes anything", async () => {
    const agg = new StatsAggregator({ handlers: { "SportScore": neverReturns, "StatsBomb": neverReturns } });
    const stats = await agg.fetch(MATCH);
    expect(stats).toBeNull();
  });

  it("caches the result and returns it on the next call", async () => {
    let calls = 0;
    const countingSource: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals"],
      available: () => true,
      fetch: async () => {
        calls++;
        return { home: { goals: 3 }, away: { goals: 0 } };
      },
    };
    const agg = new StatsAggregator({ handlers: { "API-Football": countingSource } });
    const first = await agg.fetchWithTrace(MATCH);
    const second = await agg.fetchWithTrace(MATCH);

    expect(calls).toBe(1);
    expect(first.stats?.away.goals).toBe(0); // reported zero is not treated as missing
    expect(second.stats?.away.goals).toBe(0); // the cache retains that observed zero
    expect(first.stats?.home.corners).toBeNull(); // absent fields stay null
    expect(second.stats?.home.corners).toBeNull();
    expect(second.attempts).toEqual([]); // no new attempts are fabricated on a cache hit

    const peeked = agg.peekWithTrace(MATCH);
    expect(peeked?.stats?.away.goals).toBe(0);
    expect(peeked?.attempts).toEqual([]);
    expect(peeked?.fieldSources.home.goals).toBe("API-Football");
  });

  it("retains home/away field contributors across cache hits", async () => {
    let homeCalls = 0;
    let awayCalls = 0;
    const homeCorners: SourceHandler = {
      name: "SportScore",
      capabilities: ["corners"],
      available: () => true,
      fetch: async () => {
        homeCalls++;
        return { home: { corners: 8 }, away: {} };
      },
    };
    const awayCorners: SourceHandler = {
      name: "API-Football",
      capabilities: ["corners"],
      available: () => true,
      fetch: async () => {
        awayCalls++;
        return { home: {}, away: { corners: 0 } };
      },
    };
    const agg = new StatsAggregator({
      handlers: { SportScore: homeCorners, "API-Football": awayCorners },
    });

    const fresh = await agg.fetchWithTrace(MATCH);
    const cached = await agg.fetchWithTrace(MATCH);

    expect(fresh.fieldSources).toEqual({
      home: { corners: "SportScore" },
      away: { corners: "API-Football" },
    });
    expect(fresh.stats?.metadata.sources).toEqual(["SportScore", "API-Football"]);
    expect(fresh.stats?.away.corners).toBe(0);
    expect(cached.fieldSources).toEqual(fresh.fieldSources);
    expect(cached.stats?.metadata.sources).toEqual(fresh.stats?.metadata.sources);
    expect(cached.attempts).toEqual([]);
    expect(homeCalls).toBe(1);
    expect(awayCalls).toBe(1);

    // The caller receives a defensive copy of cached field provenance.
    cached.fieldSources.home.corners = "mutated by caller";
    const cachedAgain = await agg.fetchWithTrace(MATCH);
    expect(cachedAgain.fieldSources.home.corners).toBe("SportScore");
  });

  it("queries a lower-priority source when a higher-priority payload leaves a field null", async () => {
    let fallbackCalled = false;
    const primary: SourceHandler = {
      name: "SportScore",
      capabilities: ["corners"],
      available: () => true,
      fetch: async () => ({ home: { corners: null }, away: {} }),
    };
    const fallback: SourceHandler = {
      name: "API-Football",
      capabilities: ["corners"],
      available: () => true,
      fetch: async () => {
        fallbackCalled = true;
        return { home: { corners: 7 }, away: { corners: 4 } };
      },
    };
    const agg = new StatsAggregator({ handlers: { SportScore: primary, "API-Football": fallback } });

    const trace = await agg.fetchWithTrace(MATCH);

    expect(fallbackCalled).toBe(true);
    expect(trace.stats?.home.corners).toBe(7);
    expect(trace.stats?.away.corners).toBe(4);
    expect(trace.fieldSources.home.corners).toBe("API-Football");
  });

  it("re-walks eligible sources for fields missing from a partial cache", async () => {
    let calls = 0;
    const source: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals", "corners"],
      available: () => true,
      fetch: async () => {
        calls++;
        return calls === 1
          ? { home: { goals: 1 }, away: { goals: 0 } }
          : { home: { corners: 5 }, away: { corners: 3 } };
      },
    };
    const agg = new StatsAggregator({ handlers: { "API-Football": source } });

    const first = await agg.fetchWithTrace(MATCH);
    const second = await agg.fetchWithTrace(MATCH);

    expect(first.stats?.home.corners).toBeNull();
    expect(second.stats?.home.goals).toBe(1);
    expect(second.stats?.away.goals).toBe(0);
    expect(second.stats?.home.corners).toBe(5);
    expect(second.stats?.away.corners).toBe(3);
    expect(second.attempts.some((attempt) => attempt.source === "API-Football" && attempt.fields > 0)).toBe(true);
    expect(calls).toBe(2);
  });

  it("keeps walking when per-match fields are full but historical averages are missing", async () => {
    const completeMatchStats: Record<string, number> = {
      goals: 1, xg: 1, xga: 0.9, xgPerShot: 0.1, shots: 10, shotsOnTarget: 4, shotsOffTarget: 5,
      blockedShots: 1, corners: 6, goalKicks: 8, throwIns: 20, freeKicks: 12, penalties: 0,
      yellowCards: 2, redCards: 0, fouls: 10, offsides: 2, possession: 50, passes: 400,
      passAccuracy: 80, saves: 3, goalsConceded: 1, dribbling: 8, aerialBattlesWon: 12,
      interceptions: 9, tackles: 14, clearances: 20,
    };
    let historicalSourceCalled = false;
    const completeApiFootball: SourceHandler = {
      name: "API-Football",
      capabilities: Object.keys(completeMatchStats) as SourceHandler["capabilities"],
      available: () => true,
      fetch: async () => ({
        home: { ...completeMatchStats, cleanSheet: false },
        away: { ...completeMatchStats, cleanSheet: false },
      }),
    };
    const historicalSource: SourceHandler = {
      name: "GitHubDatasets",
      capabilities: ["goals", "avgCornersPerGame"],
      available: () => true,
      fetch: async () => {
        historicalSourceCalled = true;
        return { home: { avgCornersPerGame: 4.5 }, away: { avgCornersPerGame: 3.5 } };
      },
    };
    const agg = new StatsAggregator({
      handlers: { "API-Football": completeApiFootball, "GitHubDatasets": historicalSource },
    });

    const stats = await agg.fetch(MATCH);

    expect(historicalSourceCalled).toBe(true);
    expect(stats?.home.avgCornersPerGame).toBe(4.5);
    expect(stats?.away.avgCornersPerGame).toBe(3.5);
  });

  it("stops early only after every canonical field is filled", async () => {
    const complete: Record<string, number> = {
      goals: 1, xg: 1, xga: 0.9, xgPerShot: 0.1, shots: 10, shotsOnTarget: 4, shotsOffTarget: 5,
      blockedShots: 1, corners: 6, goalKicks: 8, throwIns: 20, freeKicks: 12, penalties: 0,
      yellowCards: 2, redCards: 0, fouls: 10, offsides: 2, possession: 50, passes: 400,
      passAccuracy: 80, saves: 3, goalsConceded: 1, dribbling: 8, aerialBattlesWon: 12,
      interceptions: 9, tackles: 14, clearances: 20, avgCornersPerGame: 4, avgCardsPerGame: 2,
    };
    let lowerPriorityCalled = false;
    const completeApiFootball: SourceHandler = {
      name: "API-Football",
      capabilities: Object.keys(complete) as SourceHandler["capabilities"],
      available: () => true,
      fetch: async () => ({
        home: { ...complete, cleanSheet: false },
        away: { ...complete, cleanSheet: false },
      }),
    };
    const lowerPriority: SourceHandler = {
      name: "StatsBomb",
      capabilities: ["goals"],
      available: () => true,
      fetch: async () => { lowerPriorityCalled = true; return { home: { goals: 9 }, away: { goals: 9 } }; },
    };
    const agg = new StatsAggregator({
      handlers: { "API-Football": completeApiFootball, "StatsBomb": lowerPriority },
    });

    await agg.fetch(MATCH);

    expect(lowerPriorityCalled).toBe(false);
  });

  it("first-wins by priority: a higher-priority source cannot be overwritten", async () => {
    const high: SourceHandler = {
      name: "SportScore",
      capabilities: ["corners"],
      available: () => true,
      fetch: async () => ({ home: { corners: 12 }, away: { corners: 11 } }),
    };
    const low: SourceHandler = {
      name: "PitchAPI",
      capabilities: ["corners", "goals"],
      available: () => true,
      fetch: async () => ({ home: { corners: 1, goals: 2 }, away: { corners: 1, goals: 1 } }),
    };
    const agg = new StatsAggregator({ handlers: { "SportScore": high, "PitchAPI": low } });
    const stats = await agg.fetch(MATCH);
    // Corners come from the higher-priority SportScore; goals are filled by PitchAPI.
    expect(stats!.home.corners).toBe(12);
    expect(stats!.away.corners).toBe(11);
    expect(stats!.home.goals).toBe(2);
    expect(stats!.metadata.source).toBe("SportScore"); // equal contribution counts; priority breaks the tie
  });
});

// ─── Failure attribution ─────────────────────────────────────────────────────
//
// "no data" and "egress blocked" both surface downstream as a synthetic
// baseline. These tests pin the trace's ability to tell them apart: every
// attempt must carry a machine-readable `reason` and a human `detail` naming
// the actual cause (blocked host, timeout, 404, missing key, wrong league).

/** Build a stub `fetch` that resolves to the given HTTP status + JSON body. */
function stubFetch(impl: (url: string) => Response | Promise<Response>): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => impl(String(input))));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A handler that reaches the network once, then normalises nothing. */
const fetchingSource = (name: SourceHandler["name"]): SourceHandler => ({
  name,
  capabilities: ["goals", "corners"],
  available: () => true,
  fetch: async (_m, ctx) => {
    await ctx.http("https://example.invalid/api/match/1");
    return null; // reached the wire, got nothing usable
  },
});

describe("StatsAggregator failure attribution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("attributes a blocked host to network-error, not a generic empty payload", async () => {
    stubFetch(() => Promise.reject(new Error("fetch failed")));
    const agg = new StatsAggregator({ handlers: { SportScore: fetchingSource("SportScore") } });

    const { attempts } = await agg.fetchWithTrace(MATCH);
    const attempt = attempts.find((a) => a.source === "SportScore")!;

    expect(attempt.reason).toBe("network-error");
    expect(attempt.detail).toMatch(/egress blocked/);
    expect(attempt.http).toHaveLength(1);
    expect(attempt.http![0].status).toBe("network-error");
    expect(attempt.http![0].url).toBe("https://example.invalid/api/match/1");
  });

  it("attributes a hung host to timeout", async () => {
    stubFetch(() => {
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    });
    const agg = new StatsAggregator({ handlers: { SportScore: fetchingSource("SportScore") } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "SportScore")!;
    expect(attempt.reason).toBe("timeout");
    expect(attempt.detail).toMatch(/^timeout/);
  });

  it("attributes a 404 to an HTTP error, distinct from an unreachable host", async () => {
    stubFetch(() => json(404, { error: "not found" }));
    const agg = new StatsAggregator({ handlers: { SportScore: fetchingSource("SportScore") } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "SportScore")!;
    expect(attempt.reason).toBe("http-error");
    expect(attempt.detail).toMatch(/404/);
    expect(attempt.http![0].httpStatus).toBe(404);
  });

  it("marks a source that responded fine but normalised nothing as empty-payload", async () => {
    stubFetch(() => json(200, { statistics: [] }));
    const agg = new StatsAggregator({ handlers: { SportScore: fetchingSource("SportScore") } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "SportScore")!;
    expect(attempt.reason).toBe("empty-payload");
    expect(attempt.detail).toMatch(/normaliser found no usable fields/);
  });

  it("marks a handler that bails before the network as no-requests", async () => {
    const agg = new StatsAggregator({ handlers: { Understat: neverReturns } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "Understat")!;
    expect(attempt.reason).toBe("no-requests");
    expect(attempt.http).toEqual([]);
  });

  it("names the unset env var when a keyed source is gated off", async () => {
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;

    const keyed: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals"],
      available: (_m, ctx) =>
        ctx.env("API_FOOTBALL_KEY").length > 0 || ctx.env("FOOTBALL_API_KEY").length > 0,
      fetch: async () => ({ home: { goals: 1 }, away: { goals: 1 } }),
    };
    const agg = new StatsAggregator({ handlers: { "API-Football": keyed } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "API-Football")!;
    expect(attempt.status).toBe("unavailable");
    expect(attempt.reason).toBe("key-missing");
    expect(attempt.detail).toMatch(/API_FOOTBALL_KEY/);
  });

  it("reports a league-scoped source as not-applicable rather than key-missing", async () => {
    const germanOnly: SourceHandler = {
      name: "OpenLigaDB",
      capabilities: ["corners"],
      available: (m) => /^ger\./.test(m.leagueSlug),
      fetch: async () => ({ home: { corners: 5 }, away: { corners: 4 } }),
    };
    const agg = new StatsAggregator({ handlers: { OpenLigaDB: germanOnly } });

    const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "OpenLigaDB")!;
    expect(attempt.reason).toBe("not-applicable");
    expect(attempt.detail).toMatch(/not applicable to eng\.1/);
  });

  it("treats STRIKER_API_KEY as configured when the StrikerAPI match gate rejects the fixture", async () => {
    const originalStrikerApiKey = process.env.STRIKER_API_KEY;
    process.env.STRIKER_API_KEY = "configured-test-key";

    try {
      const gated: SourceHandler = {
        name: "StrikerAPI",
        capabilities: ["xg"],
        available: () => false,
        fetch: async () => null,
      };
      const agg = new StatsAggregator({ handlers: { StrikerAPI: gated }, log: () => {} });
      const attempt = (await agg.fetchWithTrace(MATCH)).attempts.find((a) => a.source === "StrikerAPI")!;

      expect(attempt.reason).toBe("not-applicable");
      expect(attempt.detail).toContain("not applicable to eng.1");
    } finally {
      if (originalStrikerApiKey === undefined) delete process.env.STRIKER_API_KEY;
      else process.env.STRIKER_API_KEY = originalStrikerApiKey;
    }
  });

  it("logs one line per source attempt plus the walk header", async () => {
    stubFetch(() => json(200, { statistics: [] }));
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;

    const keyed: SourceHandler = {
      name: "API-Football",
      capabilities: ["goals"],
      available: (_m, ctx) => ctx.env("API_FOOTBALL_KEY").length > 0,
      fetch: async () => ({ home: { goals: 1 }, away: { goals: 1 } }),
    };
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: {
        SportScore: fetchingSource("SportScore"),
        "API-Football": keyed,
        StatsBomb: fetchingSource("StatsBomb"),
      },
      log: (m) => lines.push(m),
    });

    await agg.fetchWithTrace(MATCH);

    expect(lines.some((l) => l.includes("— walk ") && l.includes("SportScore → API-Football"))).toBe(true);
    expect(lines.some((l) => l.includes(" SportScore → FAIL"))).toBe(true);
    expect(lines.some((l) => l.includes(" API-Football → SKIP key missing"))).toBe(true);
    // The no-data path returns null and says so — it never labels a fabricated
    // baseline as the result.
    expect(lines.some((l) => l.includes("NO DATA"))).toBe(true);
  });

  it("reports the dominant cause as blocked egress when nothing can reach its host", async () => {
    stubFetch(() => Promise.reject(new Error("fetch failed")));
    const lines: string[] = [];
    const agg = new StatsAggregator({
      handlers: { SportScore: fetchingSource("SportScore") },
      log: (m) => lines.push(m),
    });

    await agg.fetchWithTrace(MATCH);

    expect(lines.some((l) => l.includes("could not reach their host"))).toBe(true);
  });
});

// ─── Priority + readiness ────────────────────────────────────────────────────

describe("StatsAggregator priority and readiness", () => {
  it("walks sources in the documented priority order", () => {
    const priority = new StatsAggregator().prioritySnapshot();

    expect(priority[0]).toBe("SportScore");
    expect(priority[1]).toBe("API-Football");
    expect(priority[2]).toBe("Bzzoiro");
    expect(priority[3]).toBe("ESPN");
    expect(priority[4]).toBe("StatsBomb");
    expect(priority[5]).toBe("datafc");
    // Understat (Big-5 xG) is consulted before the German-only OpenLigaDB.
    expect(priority.indexOf("Understat")).toBeLessThan(priority.indexOf("OpenLigaDB"));
    // Historical data and score-only Football-Data.org stay at the chain's tail.
    expect(priority[priority.length - 2]).toBe("GitHubDatasets");
    expect(priority[priority.length - 1]).toBe("Football-Data.org");
    // Every registered source appears exactly once.
    expect(new Set(priority).size).toBe(priority.length);
  });

  it("exposes per-source env readiness without touching the network", () => {
    const originalStrikerApiKeys = new Map(
      STRIKER_API_KEY_ENV_ALIASES.map((name) => [name, process.env[name]]),
    );
    const originalPitchApiKey = process.env.PITCH_API_KEY;
    for (const name of STRIKER_API_KEY_ENV_ALIASES) delete process.env[name];
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;
    delete process.env.RAPIDAPI_KEY;
    delete process.env.BZOOIRO_KEY;
    process.env.STRIKER_API_KEY = "configured-test-key";
    process.env.PITCH_API_KEY = "configured-pitch-test-key";
    process.env.HIGHLIGHTLY_KEY = "test-key";

    const readiness = new StatsAggregator().sourceReadiness(MATCH);
    const byName = Object.fromEntries(readiness.map((r) => [r.source, r]));

    expect(byName["SportScore"].keyPresent).toBeNull(); // unkeyed source
    expect(byName["API-Football"].keyPresent).toBe(false);
    expect(byName["API-Football"].requiresEnv).toEqual(["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"]);
    expect(byName["Highlightly"].keyPresent).toBe(true);
    expect(byName["StrikerAPI"].keyPresent).toBe(true);
    expect(byName["StrikerAPI"].requiresEnv).toEqual([...STRIKER_API_KEY_ENV_ALIASES]);
    expect(byName["PitchAPI"].keyPresent).toBe(true);
    expect(byName["PitchAPI"].requiresEnv).toEqual(["PITCH_API_KEY"]);
    expect(readiness.map((r) => r.priority)).toEqual(readiness.map((_, i) => i + 1));

    delete process.env.HIGHLIGHTLY_KEY;
    for (const [name, value] of originalStrikerApiKeys) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (originalPitchApiKey === undefined) delete process.env.PITCH_API_KEY;
    else process.env.PITCH_API_KEY = originalPitchApiKey;
  });

  it("checks whether an xG-capable handler is available without fetching it", () => {
    const fetch = vi.fn(async () => null);
    const source: SourceHandler = {
      name: "API-Football",
      capabilities: ["xg"],
      available: (match) => match.leagueSlug === "eng.1",
      fetch,
    };
    const agg = new StatsAggregator({ handlers: { "API-Football": source } });

    expect(agg.hasAvailableSourceForField("xg", MATCH)).toBe(true);
    expect(agg.hasAvailableSourceForField("corners", MATCH)).toBe(false);
    expect(agg.hasAvailableSourceForField("xg", { ...MATCH, leagueSlug: "zzz.1" })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("registers the fourteen-source chain and gates historical/scope-specific handlers", () => {
    expect(REGISTERED_SOURCES).toEqual([
      "SportScore", "API-Football", "Bzzoiro", "ESPN", "StatsBomb", "datafc",
      "worldcup2026", "Understat", "OpenLigaDB", "Highlightly", "StrikerAPI", "PitchAPI",
      "GitHubDatasets", "Football-Data.org",
    ]);
    expect(SOURCE_CAPABILITIES?.Understat).toContain("shots");
    expect(SOURCE_CAPABILITIES?.OpenLigaDB).toEqual(["goals", "goalsConceded", "cleanSheet"]);

    const readiness = (match: MatchStatsQuery) =>
      Object.fromEntries(new StatsAggregator().sourceReadiness(match).map((r) => [r.source, r]));
    const englishPre = readiness({ ...MATCH, leagueSlug: "eng.1", state: "pre" });
    const englishPost = readiness({ ...MATCH, leagueSlug: "eng.1", state: "post" });
    const germanPre = readiness({ ...MATCH, leagueSlug: "ger.1", state: "pre" });
    const germanPost = readiness({ ...MATCH, leagueSlug: "ger.1", state: "post" });
    const worldCupPost = readiness({ ...MATCH, leagueSlug: "fifa.world", state: "post" });
    const historicalPost = readiness({ ...MATCH, date: "2024-09-01", state: "post" });

    expect(englishPre["StatsBomb"].registered).toBe(true);
    expect(englishPre["StatsBomb"].applicable).toBe(false);
    expect(englishPost["StatsBomb"].applicable).toBe(true);
    expect(englishPre["Understat"].applicable).toBe(true);
    expect(englishPost["Understat"].applicable).toBe(true);
    expect(germanPre["Understat"].applicable).toBe(true);
    expect(germanPost["Understat"].applicable).toBe(true);
    expect(germanPost["OpenLigaDB"].applicable).toBe(true);
    expect(englishPost["OpenLigaDB"].applicable).toBe(false);
    expect(worldCupPost.worldcup2026.registered).toBe(true);
    expect(worldCupPost.worldcup2026.applicable).toBe(true);
    expect(englishPost.worldcup2026.applicable).toBe(false);

    // These two retained normalizers are not in the canonical match-stat registry.
    expect(englishPre.FBref).toBeUndefined();
    expect(englishPre.TheSportsDB).toBeUndefined();
    // GitHubDatasets is active in the 14-source registry, but this 2026 fixture
    // is outside the published historical seasons and is skipped without I/O.
    expect(englishPre.GitHubDatasets.registered).toBe(true);
    expect(englishPre.GitHubDatasets.applicable).toBe(false);
    expect(englishPost.GitHubDatasets.registered).toBe(true);
    expect(englishPost.GitHubDatasets.applicable).toBe(false);
    expect(historicalPost.GitHubDatasets.applicable).toBe(true);
  });
});

// ─── Parallel walk + 3000 ms ceiling ─────────────────────────────────────────
//
// The serial chain cost up to (sources × timeout) per fixture. The walk is now
// priority-batched and fetches each level concurrently, and the per-source
// budget is the constitution's 3000 ms ceiling.

describe("StatsAggregator parallel walk", () => {
  it("fetches sources at the same priority level concurrently", async () => {
    // Understat → fouls, PitchAPI → corners: disjoint fields share one wave.
    const slow = (name: SourceHandler["name"]): SourceHandler => ({
      name,
      capabilities: [name === "Understat" ? "fouls" : "corners"],
      available: () => true,
      fetch: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return name === "Understat"
          ? { home: { fouls: 11 }, away: { fouls: 12 } }
          : { home: { corners: 6 }, away: {} };
      },
    });

    const agg = new StatsAggregator({ handlers: { Understat: slow("Understat"), PitchAPI: slow("PitchAPI") } });
    const started = Date.now();
    const result = await agg.fetchWithTrace(MATCH);
    const elapsed = Date.now() - started;

    // Disjoint capabilities ⇒ one level ⇒ concurrent. Serial would be ≥ 120 ms.
    expect(elapsed).toBeLessThan(115);
    expect(result.stats).not.toBeNull();
    expect(result.stats!.away.fouls).toBe(12);
    expect(result.stats!.home.corners).toBe(6);
  });

  it("keeps overlapping sources in ordered levels so priority still wins", async () => {
    const order: string[] = [];
    // Both claim corners ⇒ they must NOT run concurrently: the higher-priority
    // value has to be merged first for first-wins to hold.
    const both = (name: SourceHandler["name"], corners: number): SourceHandler => ({
      name,
      capabilities: ["corners", "fouls"],
      available: () => true,
      fetch: async () => {
        order.push(name);
        return { home: { corners }, away: {} };
      },
    });
    const agg = new StatsAggregator({
      handlers: { SportScore: both("SportScore", 12), Understat: both("Understat", 3) },
    });
    const stats = await agg.fetch(MATCH);
    expect(stats!.home.corners).toBe(12);
    expect(order).toEqual(["SportScore", "Understat"]);
  });

  it("defaults the per-source budget to the 3000 ms constitution ceiling", async () => {
    const src = readFileSync(join(process.cwd(), "src/lib/data/aggregator.ts"), "utf8");
    expect(src).toMatch(/STATS_SOURCE_TIMEOUT_MS\)\s*\|\|\s*3_000/);
    expect(src).not.toMatch(/12_000/);
  });
});
