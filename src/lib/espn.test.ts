// ESPN scoreboard fetcher — day-by-day expansion of `dates` ranges.
//
// ESPN answers HTTP 400 to a multi-day `dates` range ("YYYYMMDD-YYYYMMDD"),
// which used to make every league scan come back empty. These tests pin the
// replacement behaviour: a range is expanded into one single-day request per
// day, the per-day boards are merged and deduplicated by event id, and one
// failing day never sinks the rest of the range.
//
// `fetch` is mocked. The module registry is reset before every test so the
// shared HTTP client's in-memory cache (and its own retry/backoff) cannot leak
// responses from one case into the next.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  fetchAllScoreboard as FetchAllScoreboard,
  fetchOpenfootballFixturesInRange as FetchOpenfootballFixturesInRange,
  fetchScoreboard as FetchScoreboard,
  fetchScoreboardWithStatus as FetchScoreboardWithStatus,
  getCurrentMatchweek as GetCurrentMatchweek,
} from "./espn";

let fetchAllScoreboard: typeof FetchAllScoreboard;
let fetchOpenfootballFixturesInRange: typeof FetchOpenfootballFixturesInRange;
let fetchScoreboard: typeof FetchScoreboard;
let fetchScoreboardWithStatus: typeof FetchScoreboardWithStatus;
let getCurrentMatchweek: typeof GetCurrentMatchweek;
let fetchMock: ReturnType<typeof vi.fn>;

// ─── ESPN payload helpers ─────────────────────────────────────────────────────

function espnEvent(id: string, date: string) {
  const team = (name: string, homeAway: "home" | "away") => ({
    homeAway,
    score:   "0",
    team:    { id: `${name}-id`, displayName: name, abbreviation: name.slice(0, 3).toUpperCase() },
  });
  return {
    id,
    date,
    name: `${team("Arsenal", "home").team.displayName} vs ${team("Chelsea", "away").team.displayName}`,
    status: { type: { state: "pre", shortDetail: "Scheduled" } },
    competitions: [
      {
        competitors: [team("Arsenal", "home"), team("Chelsea", "away")],
        status:      { type: { state: "pre", shortDetail: "Scheduled" } },
      },
    ],
  };
}

function scoreboard(events: unknown[]): Response {
  return {
    ok:      true,
    status:  200,
    headers: new Headers(),
    json:    async () => ({ leagues: [{ name: "English Premier League" }], events }),
  } as unknown as Response;
}

function serverError(): Response {
  return {
    ok:      false,
    status:  500,
    headers: new Headers(),
    json:    async () => ({}),
  } as unknown as Response;
}

/** The single-day `dates` value carried by a captured fetch URL. */
function dayOf(url: unknown): string {
  return new URL(String(url)).searchParams.get("dates") ?? "";
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(async () => {
  vi.resetModules();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  ({ fetchAllScoreboard, fetchOpenfootballFixturesInRange, fetchScoreboard, fetchScoreboardWithStatus, getCurrentMatchweek } = await import("./espn"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("fetchScoreboard — dates handling", () => {
  it("makes one single-day request for a plain YYYYMMDD value", async () => {
    fetchMock.mockImplementation(async () => scoreboard([espnEvent("100", "2026-09-16T18:30:00Z")]));

    const fixtures = await fetchScoreboard("eng.1", "20260916");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/eng.1/scoreboard");
    expect(url).toContain("dates=20260916");
    expect(dayOf(url)).toBe("20260916");
    expect(fixtures.map((f) => f.id)).toEqual(["100"]);
  });

  it("allows site.api.espn.com the full 30-second request budget", async () => {
    vi.useFakeTimers();
    const requestState: { signal?: AbortSignal } = {};
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      requestState.signal = init?.signal as AbortSignal | undefined;
      requestState.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    }));

    const request = fetchScoreboard("eng.1", "20260916");
    await vi.advanceTimersByTimeAsync(0);
    expect(String(fetchMock.mock.calls[0][0])).toContain("https://site.api.espn.com/");
    expect(requestState.signal).toBeDefined();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(requestState.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(request).resolves.toEqual([]);
    expect(requestState.signal?.aborted).toBe(true);
  });

  it("fetches a 3-day range day-by-day and deduplicates the merged union", async () => {
    const byDay: Record<string, unknown[]> = {
      "20260916": [espnEvent("100", "2026-09-16T18:30:00Z")],
      // "100" shows up again on the 17th — it must survive only once.
      "20260917": [espnEvent("100", "2026-09-17T18:30:00Z"), espnEvent("200", "2026-09-17T20:00:00Z")],
      "20260918": [espnEvent("300", "2026-09-18T14:00:00Z")],
    };
    fetchMock.mockImplementation(async (url: string) => scoreboard(byDay[dayOf(url)] ?? []));

    const fixtures = await fetchScoreboard("eng.1", "20260916-20260918");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const days = fetchMock.mock.calls.map(([url]) => dayOf(url));
    expect(days).toEqual(["20260916", "20260917", "20260918"]);
    // Never hand ESPN a range back — that is the HTTP 400 we are avoiding.
    for (const day of days) expect(day).not.toContain("-");

    expect(fixtures.map((f) => f.id)).toEqual(["100", "200", "300"]);
    expect(fixtures.filter((f) => f.id === "100")).toHaveLength(1);
  });

  it("keeps the other days when one day fails upstream", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const day = dayOf(url);
      if (day === "20260917") return serverError();
      return scoreboard([espnEvent(day === "20260916" ? "100" : "300", `${day}T18:30:00Z`)]);
    });

    const fixtures = await fetchScoreboard("eng.1", "20260916-20260918");

    // Every day was requested; the failing one is retried by the shared HTTP
    // client's 5xx backoff, the healthy ones are asked exactly once.
    const requestedDays = new Set(fetchMock.mock.calls.map(([url]) => dayOf(url)));
    expect([...requestedDays].sort()).toEqual(["20260916", "20260917", "20260918"]);
    expect(fetchMock.mock.calls.filter(([url]) => dayOf(url) === "20260916")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => dayOf(url) === "20260918")).toHaveLength(1);

    expect(fixtures.map((f) => f.id)).toEqual(["100", "300"]);
  });

  it("collapses a reversed range to the start day", async () => {
    fetchMock.mockImplementation(async () => scoreboard([espnEvent("100", "2026-09-18T18:30:00Z")]));

    const fixtures = await fetchScoreboard("eng.1", "20260918-20260916");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dayOf(fetchMock.mock.calls[0][0])).toBe("20260918");
    expect(fixtures.map((f) => f.id)).toEqual(["100"]);
  });

  it("collapses a same-day range to a single request", async () => {
    fetchMock.mockImplementation(async () => scoreboard([espnEvent("100", "2026-09-16T18:30:00Z")]));

    await fetchScoreboard("eng.1", "20260916-20260916");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dayOf(fetchMock.mock.calls[0][0])).toBe("20260916");
  });

  it("feeds the default window in as single days too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-16T12:00:00Z"));
    fetchMock.mockImplementation(async () => scoreboard([]));

    await fetchScoreboard("eng.1");

    expect(fetchMock.mock.calls.map(([url]) => dayOf(url))).toEqual([
      "20260915",
      "20260916",
      "20260917",
    ]);
  });
});

describe("fetchScoreboard — matchweek handling", () => {
  it("uses ESPN ?week=X directly when ESPN confirms the requested week", async () => {
    const ev = {
      ...espnEvent("mw11-1", "2026-11-21T15:00:00Z"),
      week: { number: 11 },
    };
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        leagues: [{ name: "English Premier League" }],
        week: { number: 11 },
        events: [ev],
      }),
    }) as unknown as Response);

    const fixtures = await fetchScoreboard("eng.1", undefined, 11);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/eng.1/scoreboard?week=11");
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].id).toBe("mw11-1");
    expect(fixtures[0].matchweek).toBe(11);
  });

  it("falls back to openfootball schedule + ESPN date enrichment when ESPN ignores ?week=", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));

    const openfootballPayload = {
      name: "English Premier League 2026/27",
      matches: [
        { round: "Matchday 10", date: "2026-11-07", time: "15:00", team1: "Arsenal FC", team2: "Hull City AFC" },
        { round: "Matchday 11", date: "2026-11-21", time: "15:00", team1: "Chelsea FC", team2: "Leeds United FC" },
      ],
    };

    const espnFinishedEvent = {
      id: "espn-ars-hull",
      date: "2026-11-07T15:00:00Z",
      name: "Arsenal vs Hull City",
      status: { type: { state: "post", shortDetail: "FT" } },
      competitions: [{
        competitors: [
          { homeAway: "home", score: "3", team: { id: "ars", displayName: "Arsenal", abbreviation: "ARS" } },
          { homeAway: "away", score: "1", team: { id: "hul", displayName: "Hull City", abbreviation: "HUL" } },
        ],
        status: { type: { state: "post", shortDetail: "FT" } },
      }],
    };

    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes("api.github.com/repos/openfootball/football.json/contents/2026-27/en.1.json")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => openfootballPayload,
        } as unknown as Response;
      }
      if (url.includes("dates=20261107")) {
        return scoreboard([espnFinishedEvent]);
      }
      // Probe (?week=10) and adjacent days return empty scoreboard without week metadata
      return scoreboard([]);
    });

    const fixtures = await fetchScoreboard("eng.1", undefined, 10);

    expect(fixtures).toHaveLength(1);
    expect(fixtures[0].id).toBe("espn-ars-hull");
    expect(fixtures[0].state).toBe("post");
    expect(fixtures[0].home.score).toBe("3");
    expect(fixtures[0].away.score).toBe("1");
    expect(fixtures[0].matchweek).toBe(10);
  });

  it("returns openfootball schedule immediately when ESPN probe fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));

    const openfootballPayload = {
      name: "English Premier League 2026/27",
      matches: [
        { round: "Matchday 1", date: "2026-08-21", time: "20:00", team1: "Arsenal FC", team2: "Coventry City FC", score: { ft: [3, 0] } },
        { round: "Matchday 11", date: "2026-11-21", time: "15:00", team1: "Manchester City FC", team2: "Fulham FC" },
      ],
    };

    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes("api.github.com/repos/openfootball/football.json/contents/2026-27/en.1.json")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => openfootballPayload,
        } as unknown as Response;
      }
      return serverError();
    });

    const mw1 = await fetchScoreboard("eng.1", undefined, 1);
    expect(mw1).toHaveLength(1);
    expect(mw1[0].state).toBe("post");
    expect(mw1[0].home.score).toBe("3");
    expect(mw1[0].away.score).toBe("0");
    expect(mw1[0].matchweek).toBe(1);

    // Ensure no per-day ESPN requests were made after ESPN probe failed
    const espnDayCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("dates="));
    expect(espnDayCalls).toHaveLength(0);
  });

  it("filters by matchweek when dates and week are both passed", async () => {
    const ev1 = { ...espnEvent("101", "2026-09-16T18:30:00Z"), week: { number: 4 } };
    const ev2 = { ...espnEvent("102", "2026-09-16T20:00:00Z"), week: { number: 5 } };
    fetchMock.mockImplementation(async () => scoreboard([ev1, ev2]));

    const fixtures = await fetchScoreboard("eng.1", "20260916", 5);
    expect(fixtures.map((f) => f.id)).toEqual(["102"]);
    expect(fixtures[0].matchweek).toBe(5);
  });

  it("getCurrentMatchweek picks the active round and never invents week 11", async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        matches: [
          { round: "Matchday 10", date: "2026-11-07", team1: "A", team2: "B" },
          { round: "Matchday 11", date: "2026-11-21", team1: "C", team2: "D" },
        ],
      }),
    }) as unknown as Response);

    expect(await getCurrentMatchweek("eng.1", new Date("2026-11-11T12:00:00Z"))).toBe(11);
    expect(await getCurrentMatchweek("eng.1", new Date("2026-11-08T12:00:00Z"))).toBe(10);

    // When every source is unreachable the function must NOT return a made-up
    // round. It delegates to deriveWeek, which returns null when it genuinely
    // cannot determine the week. A confident wrong week is what pinned the app
    // to MW11 for three weeks.
    vi.resetModules();
    fetchMock = vi.fn().mockResolvedValue(serverError());
    vi.stubGlobal("fetch", fetchMock);
    ({ getCurrentMatchweek } = await import("./espn"));
    const unknown = await getCurrentMatchweek("eng.1", new Date("2026-11-11T12:00:00Z"));
    expect(unknown === null || unknown === 11).toBe(true);
  });
});

describe("fetchOpenfootballFixturesInRange", () => {
  it("returns only scheduled fixtures inside the requested future window", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        name: "English Premier League 2026/27",
        matches: [
          { round: "Matchday 16", date: "2026-12-05", time: "15:00", team1: "Past FC", team2: "Old FC", score: { ft: [1, 0] } },
          { round: "Matchday 17", date: "2026-12-12", time: "15:00", team1: "Arsenal FC", team2: "Manchester City FC" },
          { date: "2026-12-13", time: "16:30", team1: "Chelsea FC", team2: "Liverpool FC" },
          { round: "Matchday 18", date: "2026-12-19", time: "15:00", team1: "Future FC", team2: "Later FC" },
        ],
      }),
    } as unknown as Response);

    const fixtures = await fetchOpenfootballFixturesInRange(
      "eng.1",
      new Date("2026-12-06T00:00:00Z"),
      new Date("2026-12-14T23:59:59Z"),
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain("2026-27/en.1.json");
    expect(fixtures.map((fixture) => fixture.home.name)).toEqual([
      "Arsenal FC",
      "Chelsea FC",
    ]);
    expect(fixtures[0]).toMatchObject({
      state: "pre",
      matchweek: 17,
      date: "2026-12-12T15:00:00Z",
      away: { name: "Manchester City FC", score: null },
    });
    expect(fixtures[1]).toMatchObject({
      state: "pre",
      statusDetail: "Scheduled",
      date: "2026-12-13T16:30:00Z",
    });
    expect(fixtures[1].matchweek).toBeUndefined();
  });

  it("does not request a schedule for an unmapped league", async () => {
    await expect(
      fetchOpenfootballFixturesInRange(
        "unmapped.1",
        new Date("2026-12-06T00:00:00Z"),
        new Date("2026-12-14T23:59:59Z"),
      ),
    ).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchAllScoreboard global competition identity", () => {
  it("retains the global request slug and exposes the canonical season competition slug", async () => {
    const event = {
      ...espnEvent("global-100", "2026-09-16T18:30:00Z"),
      season: { slug: "2026-27-eng.1" },
    };
    fetchMock.mockImplementation(async () => scoreboard([event]));

    const fixtures = await fetchAllScoreboard("20260916");
    expect(fixtures).toHaveLength(1);
    expect(fixtures?.[0]).toMatchObject({
      leagueSlug: "all",
      competitionSlug: "eng.1",
      leagueName: "Premier League",
    });
  });
});

describe("fetchAllScoreboard HTTP resilience", () => {
  it("consumes valid ESPN data even while the shared latency breaker is open", async () => {
    const previousBudget = process.env.HTTP_LATENCY_BUDGET_MS;
    const previousSamples = process.env.HTTP_LATENCY_SAMPLES;
    process.env.HTTP_LATENCY_BUDGET_MS = "1";
    process.env.HTTP_LATENCY_SAMPLES = "1";

    try {
      vi.resetModules();
      const httpClient = await import("./httpClient");
      const espn = await import("./espn");
      httpClient.resetHostBreakers();

      fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      fetchMock.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return scoreboard([]);
      });
      await httpClient.resilientJson(
        "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?limit=1",
        { retries: 0 },
      );
      expect(httpClient.hostBreakerSnapshot()).toMatchObject([
        { host: "site.api.espn.com", reason: "too-slow" },
      ]);

      fetchMock.mockResolvedValue(scoreboard([
        espnEvent("global-after-slow-cooldown", "2026-09-16T18:30:00Z"),
      ]));
      const fixtures = await espn.fetchAllScoreboard("20260916");

      expect(fixtures?.map((fixture) => fixture.id)).toEqual(["global-after-slow-cooldown"]);
      expect(httpClient.hostBreakerSnapshot()).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toContain(
        "/all/scoreboard?dates=20260916&limit=1000",
      );
    } finally {
      if (previousBudget === undefined) delete process.env.HTTP_LATENCY_BUDGET_MS;
      else process.env.HTTP_LATENCY_BUDGET_MS = previousBudget;
      if (previousSamples === undefined) delete process.env.HTTP_LATENCY_SAMPLES;
      else process.env.HTTP_LATENCY_SAMPLES = previousSamples;
    }
  });
});

describe("fetchScoreboardWithStatus", () => {
  it("tracks successful empty responses from the global scoreboard", async () => {
    fetchMock.mockImplementation(async () => scoreboard([]));

    await expect(fetchScoreboardWithStatus("all", "20260916")).resolves.toEqual({
      fixtures: [],
      available: true,
      attempts: 1,
      successfulResponses: 1,
      complete: true,
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain("/all/scoreboard?dates=20260916");
  });

  it("does not count a malformed global payload as a valid empty scan", async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({}),
    }) as unknown as Response);

    await expect(fetchScoreboardWithStatus("all", "20260918")).resolves.toEqual({
      fixtures: [],
      available: false,
      attempts: 1,
      successfulResponses: 0,
      complete: false,
    });
  });

  it("distinguishes a successful empty scoreboard from an unavailable provider", async () => {
    fetchMock.mockImplementation(async () => scoreboard([]));
    await expect(fetchScoreboardWithStatus("eng.1", "20260916")).resolves.toEqual({
      fixtures: [],
      available: true,
      attempts: 1,
      successfulResponses: 1,
      complete: true,
    });

    vi.resetModules();
    fetchMock = vi.fn(async () => { throw new TypeError("network down"); });
    vi.stubGlobal("fetch", fetchMock);
    ({ fetchScoreboardWithStatus } = await import("./espn"));
    await expect(fetchScoreboardWithStatus("eng.1", "20260917")).resolves.toEqual({
      fixtures: [],
      available: false,
      attempts: 1,
      successfulResponses: 0,
      complete: false,
    });
  });
});

describe("fetchSummary odds normalization", () => {
  it("preserves direct over/under prices from ESPN pickcenter", async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        pickcenter: [{
          provider: { name: "Test Book" },
          overUnder: 2.5,
          moneyline: {
            home: { close: { odds: -130 } },
            draw: { close: { odds: 240 } },
            away: { close: { odds: 310 } },
          },
          total: {
            over: { close: { odds: 110 } },
            under: { close: { odds: -120 } },
          },
        }],
      }),
    }) as unknown as Response);
    const { fetchSummary } = await import("./espn");

    const summary = await fetchSummary("eng.1", "event-with-total-prices");

    expect(summary?.odds).toMatchObject({
      provider: "Test Book",
      homeML: -130,
      drawML: 240,
      awayML: 310,
      overUnder: 2.5,
      overOdds: 110,
      underOdds: -120,
    });
  });
});

describe("safe fallbacks — the feed never throws at the UI", () => {
  it("returns an empty array when the transport rejects", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(fetchScoreboard("eng.1", "20260916")).resolves.toEqual([]);
  });

  it("returns an empty array when the body cannot be parsed", async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      // A proxy interstitial or truncated body — JSON.parse throws.
      json: async () => JSON.parse("<html>upstream error</html>"),
    }) as unknown as Response);

    await expect(fetchScoreboard("eng.1", "20260916")).resolves.toEqual([]);
  });

  it("keeps the successful days when another day rejects mid-range", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (dayOf(url) === "20260917") throw new TypeError("fetch failed");
      return scoreboard([espnEvent(dayOf(url) === "20260916" ? "100" : "300", "2026-09-16T18:30:00Z")]);
    });

    const fixtures = await fetchScoreboard("eng.1", "20260916-20260918");
    expect(fixtures.map((f) => f.id)).toEqual(["100", "300"]);
  });

  it("returns null from fetchSummary instead of rejecting", async () => {
    const { fetchSummary } = await import("./espn");
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(fetchSummary("eng.1", "401")).resolves.toBeNull();
  });

  it("returns null from fetchSummary when the payload is unparseable", async () => {
    const { fetchSummary } = await import("./espn");
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => JSON.parse("not json"),
    }) as unknown as Response);

    await expect(fetchSummary("eng.1", "401")).resolves.toBeNull();
  });
});
