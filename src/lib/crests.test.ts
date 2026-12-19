import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  attachFixtureCrests,
  normaliseTeamName,
  resetCrestCaches,
  resolveCrest,
  resolveCrests,
} from "./crests";
import type { FixtureLite } from "./espn";

/**
 * Crest resolution order and provider behavior. Supported leagues should resolve
 * a whole roster in one response; exact-name searches stay bounded for the
 * remaining teams, and no badge URL is invented from a team name.
 */

const realFetch = globalThis.fetch;
const savedKey = process.env.API_FOOTBALL_KEY;
const savedRapidApiKey = process.env.RAPIDAPI_KEY;
const savedFootballApiKey = process.env.FOOTBALL_API_KEY;
const savedTsdbBase = process.env.THESPORTSDB_BASE;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("normaliseTeamName", () => {
  it("strips accents so Atlético and Atletico match", () => {
    expect(normaliseTeamName("Atlético Madrid")).toBe(normaliseTeamName("Atletico Madrid"));
  });

  it("strips club-type tokens", () => {
    expect(normaliseTeamName("FC Internazionale Milano")).toContain("internazionale");
    expect(normaliseTeamName("FC Internazionale Milano")).not.toMatch(/\bfc\b/);
  });

  it("treats ampersands as 'and'", () => {
    expect(normaliseTeamName("Brighton & Hove Albion")).toContain("and hove");
  });

  it("collapses punctuation and whitespace", () => {
    expect(normaliseTeamName("  Paris   Saint-Germain  ")).toBe("paris saint germain");
  });

  it("strips founding years, which every provider appends inconsistently", () => {
    expect(normaliseTeamName("Bologna 1909")).toBe("bologna");
    expect(normaliseTeamName("Parma 1913")).toBe("parma");
    expect(normaliseTeamName("Schalke 04")).toBe("schalke");
    expect(normaliseTeamName("Stade Rennais FC 1901")).toBe("stade rennais");
  });

  it("strips a leading ordinal", () => {
    expect(normaliseTeamName("1. FSV Mainz 05")).toBe("fsv mainz");
    expect(normaliseTeamName("1. FC Union Berlin")).toBe("union berlin");
  });

  it("strips the Italian trailing 'Calcio'", () => {
    expect(normaliseTeamName("US Sassuolo Calcio")).toBe("sassuolo");
    expect(normaliseTeamName("Cagliari Calcio")).toBe("cagliari");
  });

  it("normalises German umlauts used by openfootball", () => {
    expect(normaliseTeamName("Bayern München")).toBe("bayern munich");
    expect(normaliseTeamName("1. FC Köln")).toBe("cologne");
  });
});

describe("missing provider data", () => {
  beforeEach(() => {
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.RAPIDAPI_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  it("does not invent team-name CDN URLs when no crest source is available", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const out = await resolveCrests(
      ["Arsenal FC", "Chelsea", "Real Madrid"].map((name) => ({ name, leagueSlug: "eng.1" })),
      { allowTheSportsDb: false },
    );

    expect([...out.values()].every((result) => result.url === null)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("attachFixtureCrests", () => {
  beforeEach(() => {
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.RAPIDAPI_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  it("leaves logos empty rather than fabricating image URLs when all crest sources are disabled", async () => {
    const fixture: FixtureLite = {
      id: "openfootball:eng.1:arsenal-chelsea",
      leagueSlug: "eng.1",
      leagueName: "Premier League",
      date: "2026-12-20T15:00:00.000Z",
      state: "pre",
      statusDetail: "Scheduled",
      venue: null,
      neutralSite: false,
      home: {
        id: "arsenal", name: "Arsenal FC", shortName: "Arsenal", abbrev: "ARS",
        logo: null, color: null, score: null, homeAway: "home",
      },
      away: {
        id: "chelsea", name: "Chelsea", shortName: "Chelsea", abbrev: "CHE",
        logo: null, color: null, score: null, homeAway: "away",
      },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const [enriched] = await attachFixtureCrests([fixture], {
      allowTheSportsDb: false,
      budgetMs: 100,
      maxLookups: 0,
    });

    expect(enriched.home.logo).toBeNull();
    expect(enriched.away.logo).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("attaches both fixture badges from one exact TheSportsDB league roster", async () => {
    const fixture: FixtureLite = {
      id: "openfootball:eng.1:arsenal-chelsea",
      leagueSlug: "eng.1",
      leagueName: "Premier League",
      date: "2026-12-20T15:00:00.000Z",
      state: "pre",
      statusDetail: "Scheduled",
      venue: null,
      neutralSite: false,
      home: {
        id: "arsenal", name: "Arsenal FC", shortName: "Arsenal", abbrev: "ARS",
        logo: null, color: null, score: null, homeAway: "home",
      },
      away: {
        id: "chelsea", name: "Chelsea", shortName: "Chelsea", abbrev: "CHE",
        logo: null, color: null, score: null, homeAway: "away",
      },
    };
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/lookup_all_teams.php?id=4328");
      return json({ teams: [
        { strTeam: "Arsenal", strTeamBadge: "https://r2.thesportsdb.com/badges/arsenal.png" },
        { strTeam: "Chelsea FC", strTeamBadge: "https://r2.thesportsdb.com/badges/chelsea.png" },
      ] });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const [enriched] = await attachFixtureCrests([fixture], {
      budgetMs: 100,
      maxLookups: 0,
    });

    expect(enriched.home.logo).toBe("https://r2.thesportsdb.com/badges/arsenal.png");
    expect(enriched.away.logo).toBe("https://r2.thesportsdb.com/badges/chelsea.png");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("returns completed badge lookups when the aggregate wait budget expires", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const name = new URL(String(input)).searchParams.get("t") ?? "";
      const response = json({ teams: [{ strTeam: name, strBadge: `https://r2.thesportsdb.com/${name}.png` }] });
      if (name === "Chelsea") {
        return await new Promise<Response>((resolve) => setTimeout(() => resolve(response), 2_000));
      }
      return response;
    }) as unknown as typeof fetch;
    const fixture: FixtureLite = {
      id: "budget-fixture",
      leagueSlug: "custom.1",
      leagueName: "Premier League",
      date: "2026-12-20T15:00:00.000Z",
      state: "pre",
      statusDetail: "Scheduled",
      venue: null,
      neutralSite: false,
      home: {
        id: "home", name: "Arsenal", shortName: "Arsenal", abbrev: "ARS",
        logo: null, color: null, score: null, homeAway: "home",
      },
      away: {
        id: "away", name: "Chelsea", shortName: "Chelsea", abbrev: "CHE",
        logo: null, color: null, score: null, homeAway: "away",
      },
    };

    try {
      const pending = attachFixtureCrests([fixture], { budgetMs: 1_000, maxLookups: 2 });
      await vi.advanceTimersByTimeAsync(1_000);
      const [enriched] = await pending;

      expect(enriched.home.logo).toBe("https://r2.thesportsdb.com/Arsenal.png");
      expect(enriched.away.logo).toBeNull();
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns provider results under both spelling aliases for one club", async () => {
    const url = "https://r2.thesportsdb.com/badges/arsenal.png";
    globalThis.fetch = vi.fn(async () => json({
      teams: [{ strTeam: "Arsenal", strBadge: url }],
    })) as unknown as typeof fetch;

    const results = await resolveCrests([
      { name: "Arsenal FC", leagueSlug: "eng.1" },
      { name: "Arsenal", leagueSlug: "eng.1" },
    ], { maxLookups: 1 });

    expect(results.get("Arsenal FC")?.url).toBe(url);
    expect(results.get("Arsenal")?.url).toBe(url);
  });
});

describe("resolveCrest", () => {
  beforeEach(() => {
    vi.resetModules();
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.RAPIDAPI_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.API_FOOTBALL_KEY;
    else process.env.API_FOOTBALL_KEY = savedKey;
    if (savedRapidApiKey === undefined) delete process.env.RAPIDAPI_KEY;
    else process.env.RAPIDAPI_KEY = savedRapidApiKey;
    if (savedFootballApiKey === undefined) delete process.env.FOOTBALL_API_KEY;
    else process.env.FOOTBALL_API_KEY = savedFootballApiKey;
    if (savedTsdbBase === undefined) delete process.env.THESPORTSDB_BASE;
    else process.env.THESPORTSDB_BASE = savedTsdbBase;
  });

  it("uses the exact badge URL returned by TheSportsDB instead of constructing one", async () => {
    globalThis.fetch = vi.fn(async () => json({
      teams: [{ strTeam: "Arsenal", strBadge: "https://r2.thesportsdb.com/badges/arsenal.png" }],
    })) as unknown as typeof fetch;

    const result = await resolveCrest("Arsenal FC", "eng.1");

    expect(result).toEqual({
      source: "thesportsdb",
      url: "https://r2.thesportsdb.com/badges/arsenal.png",
    });
  });

  it("matches a provider team name through legal-suffix normalization", async () => {
    globalThis.fetch = vi.fn(async () => json({
      teams: [{ strTeam: "Manchester United", strBadge: "https://r2.thesportsdb.com/badges/man-utd.png" }],
    })) as unknown as typeof fetch;

    const result = await resolveCrest("Manchester United FC", "eng.1");

    expect(result.url).toBe("https://r2.thesportsdb.com/badges/man-utd.png");
    expect(result.source).toBe("thesportsdb");
  });

  it("uses the league map (one request per league) before TheSportsDB", async () => {
    process.env.API_FOOTBALL_KEY = "k";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/teams?league=39")) {
        return json({ response: [{ team: { name: "Some Unlisted Town", logo: "https://media.api-sports.io/teams/x.png" } }] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const result = await resolveCrest("Some Unlisted Town", "eng.1");
    expect(result.source).toBe("api-football");
    expect(result.url).toBe("https://media.api-sports.io/teams/x.png");
  });

  it("returns source 'none' rather than throwing when every source fails", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await resolveCrest("Completely Unknown FC", "eng.1");
    expect(result).toEqual({ url: null, source: "none" });
  });

  it("does not call TheSportsDB when allowTheSportsDb is false", async () => {
    const spy = vi.fn(async () => json({ teams: [] }));
    globalThis.fetch = spy as unknown as typeof fetch;

    const result = await resolveCrest("Completely Unknown FC", "eng.1", { allowTheSportsDb: false });
    expect(result).toEqual({ url: null, source: "none" });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("resolveCrests", () => {
  beforeEach(() => {
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.RAPIDAPI_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.API_FOOTBALL_KEY;
    else process.env.API_FOOTBALL_KEY = savedKey;
    if (savedRapidApiKey === undefined) delete process.env.RAPIDAPI_KEY;
    else process.env.RAPIDAPI_KEY = savedRapidApiKey;
    if (savedFootballApiKey === undefined) delete process.env.FOOTBALL_API_KEY;
    else process.env.FOOTBALL_API_KEY = savedFootballApiKey;
    if (savedTsdbBase === undefined) delete process.env.THESPORTSDB_BASE;
    else process.env.THESPORTSDB_BASE = savedTsdbBase;
  });

  it("deduplicates normalized team names before provider lookups", async () => {
    vi.useFakeTimers();
    const teams = Array.from({ length: 200 }, (_, i) => ({
      name: ["Arsenal FC", "Chelsea FC", "Liverpool FC", "Everton FC"][i % 4],
      leagueSlug: "custom.1",
    }));
    const spy = vi.fn(async (input: RequestInfo | URL) => {
      const name = new URL(String(input)).searchParams.get("t") ?? "";
      return json({ teams: [{ strTeam: name, strBadge: `https://r2.thesportsdb.com/badges/${encodeURIComponent(name)}.png` }] });
    });
    globalThis.fetch = spy as unknown as typeof fetch;

    try {
      const pending = resolveCrests(teams, { maxLookups: 4 });
      await vi.advanceTimersByTimeAsync(60_000);
      const out = await pending;

      expect(out.size).toBe(4);
      const requestedNames = spy.mock.calls.map(([input]) =>
        new URL(String(input)).searchParams.get("t"),
      );
      expect(requestedNames.length).toBeLessThanOrEqual(4);
      expect(new Set(requestedNames).size).toBe(requestedNames.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads one real TheSportsDB roster for each of the Europe top-five leagues", async () => {
    process.env.THESPORTSDB_BASE = "https://top-five-rosters.test";
    const teams = [
      { name: "Arsenal FC", leagueSlug: "eng.1", id: "4328" },
      { name: "Real Betis Balompié", leagueSlug: "esp.1", id: "4335" },
      { name: "Bayern München", leagueSlug: "ger.1", id: "4331" },
      { name: "AC Milan", leagueSlug: "ita.1", id: "4332" },
      { name: "Paris Saint-Germain", leagueSlug: "fra.1", id: "4334" },
    ];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const id = new URL(String(input)).searchParams.get("id");
      const team = teams.find((row) => row.id === id);
      return json({ teams: team ? [{
        strTeam: team.name,
        strTeamBadge: `https://r2.thesportsdb.com/badges/${id}.png`,
      }] : [] });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const results = await resolveCrests(
      teams.map(({ name, leagueSlug }) => ({ name, leagueSlug })),
      { maxLookups: 0 },
    );

    expect(fetchSpy).toHaveBeenCalledTimes(5);
    for (const team of teams) {
      expect(results.get(team.name)).toEqual({
        source: "thesportsdb",
        url: `https://r2.thesportsdb.com/badges/${team.id}.png`,
      });
    }
  });

  it("caps how many TheSportsDB lookups a single call will make", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls++;
      const teamName = new URL(String(input)).searchParams.get("t") ?? "";
      return json({ teams: [{ strTeam: teamName, strBadge: `https://r2.thesportsdb.com/${calls}.png` }] });
    }) as unknown as typeof fetch;

    const teams = Array.from({ length: 20 }, (_, i) => ({
      name: `Obscure Town ${i}`,
      leagueSlug: "custom.1",
    }));
    const out = await resolveCrests(teams, { maxLookups: 3 });

    expect(calls).toBe(3); // the per-call cap, not 20
    expect(out.size).toBe(20); // every team still gets an answer
    expect([...out.values()].filter((r) => r.url).length).toBe(3);
  });

  it("never throws for an empty team list", async () => {
    const out = await resolveCrests([]);
    expect(out.size).toBe(0);
  });

  it("caches negatives so a crestless team is not looked up twice", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      return json({ teams: [] });
    }) as unknown as typeof fetch;

    await resolveCrests([{ name: "No Crest United", leagueSlug: "eng.1" }], { maxLookups: 1 });
    const first = calls;
    await resolveCrests([{ name: "No Crest United", leagueSlug: "eng.1" }], { maxLookups: 1 });

    expect(calls).toBe(first); // second call served from the negative cache
  });
});
